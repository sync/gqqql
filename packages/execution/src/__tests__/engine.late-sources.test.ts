// @ref LLP 0009#discarded-resolver-values
import { setImmediate as turn } from 'node:timers/promises';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { expect, it, vi } from 'vitest';
import { responseErrorCause } from '@gqqql/errors';
import { hasResponseErrorCause } from '@gqqql/errors/internal';
import {
  execute,
  executeIncrementally,
  fieldFailure,
  subscribe,
  type IncrementalPayload,
} from '../index';

const schema = withIncrementalDirectives(
  buildTestSchema(`
    type Query { a: Int list: [Int] other: [Int] lists: [[Int]] box: Box required: Int! rows: [Box!] }
    type Box { list: [Int] required: Int! }
    type Subscription { tick(n: Int! = 1): Int }
  `),
);

function source(cleanup: () => unknown = () => undefined) {
  const close = vi.fn(async () => {
    await cleanup();
    return { done: true as const, value: undefined };
  });
  const open = vi.fn(() => ({ next: () => new Promise<never>(() => {}), return: close }));
  return { close, open, iterable: { [Symbol.asyncIterator]: open } };
}

it.each(['resolvers', 'plainResolvers', 'batchResolvers', 'rejected batch entry', 'deferred'])(
  'closes a list source that opens after an abort through %s',
  async mode => {
    const late = source();
    const opening = deferredPromise<any>();
    const controller = new AbortController();
    const result = executeIncrementally({
      schema,
      document: parse(mode === 'deferred' ? '{ a ... @defer { list } }' : '{ list }'),
      signal: controller.signal,
      ...(mode === 'batchResolvers'
        ? { batchResolvers: { 'Query.list': () => opening.promise } }
        : mode === 'rejected batch entry'
          ? { batchResolvers: { 'Query.list': () => [opening.promise] } }
          : mode === 'plainResolvers'
            ? { plainResolvers: { 'Query.list': () => opening.promise } }
            : { resolvers: { 'Query.list': () => opening.promise } }),
    });
    const stream = mode === 'deferred' ? ((await result) as AsyncIterator<unknown>) : undefined;
    await stream?.next();
    const pull = stream?.next();
    await turn();
    controller.abort();
    await pull;
    opening.resolve(mode === 'batchResolvers' ? [late.iterable] : late.iterable);
    await result;
    await turn();
    expect(late.open).toHaveBeenCalledOnce();
    expect(late.close).toHaveBeenCalledOnce();
  },
);

it('closes the late sources of rows and nested lists', async () => {
  const late = [source(), source(), source()];
  const opening = deferredPromise<void>();
  const controller = new AbortController();
  const result = execute({
    schema,
    document: parse('{ rows { list } lists }'),
    signal: controller.signal,
    root: { rows: [0, 1] },
    resolvers: {
      'Box.list': index => opening.promise.then(() => late[index as number].iterable as never),
      'Query.lists': () => opening.promise.then(() => [late[2].iterable] as never),
    },
  });
  controller.abort();
  opening.resolve();
  await result;
  await turn();
  for (const { close } of late) expect(close).toHaveBeenCalledOnce();
});

it('closes a list source that opens after its parent was nulled', async () => {
  const late = source();
  const opening = deferredPromise<never>();
  const result = await execute({
    schema,
    document: parse('{ box { list required } }'),
    root: { box: {} },
    resolvers: { 'Box.list': () => opening.promise, 'Box.required': () => null as never },
  });
  expect(result).toMatchObject({ data: { box: null } });
  opening.resolve(late.iterable as never);
  await turn();
  expect(late.close).toHaveBeenCalledOnce();
});

it('leaves a late value alone when its field is not a list', async () => {
  const late = source();
  const opening = deferredPromise<unknown>();
  const controller = new AbortController();
  const result = execute({
    schema,
    document: parse('{ box { list } }'),
    signal: controller.signal,
    resolvers: { 'Query.box': () => opening.promise },
  });
  controller.abort();
  opening.resolve(late.iterable);
  await result;
  await turn();
  expect(late.open).not.toHaveBeenCalled();
});

async function streamed(
  sources: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AsyncIterableIterator<IncrementalPayload>> {
  const result = await executeIncrementally({
    schema,
    document: parse('{ list @stream other @stream }'),
    signal,
    root: { list: [], other: [], ...sources },
  });
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  await result.next();
  return result;
}

it('waits in return() for the cleanup of every list source', async () => {
  const cleanup = deferredPromise<void>();
  const slow = source(() => cleanup.promise);
  const result = await streamed({ list: slow.iterable, other: source().iterable });
  let closed = false;
  const closing = result.return!().then(step => ((closed = true), step));
  await turn();
  expect(slow.close).toHaveBeenCalledOnce();
  expect(closed).toBe(false);
  cleanup.resolve();
  expect(await closing).toEqual({ done: true, value: undefined });
});

it.each([false, true])(
  'reports a failed cleanup from return(), after an abort: %s',
  async abort => {
    const failure = new Error('cleanup');
    const failing = source(() => Promise.reject(failure));
    const controller = new AbortController();
    const closed = source();
    const result = await streamed(
      { list: failing.iterable, other: closed.iterable },
      controller.signal,
    );
    if (abort) controller.abort();
    await expect(result.return!()).rejects.toBe(failure);
    expect(closed.close).toHaveBeenCalledOnce();
    expect(await result.next()).toEqual({ done: true, value: undefined });
  },
);

it('observes a failed cleanup that nobody asks about', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    const controller = new AbortController();
    const failing = source(() => Promise.reject(new Error('cleanup')));
    await streamed({ list: failing.iterable }, controller.signal);
    controller.abort();
    await turn();
    expect(failing.close).toHaveBeenCalledOnce();
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});

// @ref LLP 0009#subscription-source-failures
it('settles subscribe() on an abort and closes the source that opens later', async () => {
  const late = source();
  const opening = deferredPromise<never>();
  const controller = new AbortController();
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const result = subscribe({
    schema,
    document: parse('subscription { tick }'),
    signal: controller.signal,
    subscribeResolvers: { 'Subscription.tick': () => opening.promise },
  });
  controller.abort();
  expect(await result).toEqual({ errors: [{ message: 'Subscription was aborted.' }] });
  opening.resolve(late.iterable as never);
  await turn();
  expect(late.close).toHaveBeenCalledOnce();
});

it('reports a subscription cleanup that failed after an abort', async () => {
  const failure = new Error('cleanup');
  const failing = source(() => Promise.reject(failure));
  const controller = new AbortController();
  const result = await subscribe({
    schema,
    document: parse('subscription { tick }'),
    signal: controller.signal,
    fallbackSubscribeResolver: () => failing.iterable,
  });
  if (!('next' in result)) throw new Error('Expected a stream');
  void result.next();
  await turn();
  controller.abort();
  await expect(result.return!()).rejects.toBe(failure);
  await expect(result.throw!(new Error('mine'))).rejects.toThrow('mine');
  expect(failing.close).toHaveBeenCalledOnce();
});

it('says which field a subscription failed to open at', async () => {
  const open = (document: string, variables?: Record<string, unknown>) =>
    subscribe({
      schema,
      document: parse(document),
      variables,
      fallbackSubscribeResolver: () => {
        throw new Error('no source');
      },
    });
  expect(await open('subscription { mine: tick }')).toEqual({
    errors: [{ message: 'no source', path: ['mine'] }],
  });
  expect(await open('subscription ($n: Int = 1) { mine: tick(n: $n) }', { n: null })).toMatchObject(
    { errors: [{ path: ['mine'], extensions: { inputPath: ['n'] } }] },
  );
  const [variable] = ((await open('subscription ($n: Int!) { tick(n: $n) }')) as any).errors;
  expect(variable).not.toHaveProperty('path');
});

it('tells a thrown undefined from an error without a cause', async () => {
  const { errors } = await execute({
    schema,
    document: parse('{ a list other }'),
    resolvers: {
      'Query.a': () => {
        throw undefined;
      },
      'Query.list': () => Promise.reject(),
      'Query.other': () => fieldFailure(undefined) as never,
    },
  });
  expect(errors).toHaveLength(3);
  for (const error of errors!) {
    expect(responseErrorCause(error)).toBeUndefined();
    expect(hasResponseErrorCause(error)).toBe(true);
  }
});
