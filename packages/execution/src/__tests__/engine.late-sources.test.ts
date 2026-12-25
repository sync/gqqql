// @ref LLP 0009#discarded-resolver-values
import { setImmediate as turn } from 'node:timers/promises';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { expect, it, vi } from 'vitest';
import { execute, executeIncrementally } from '../index';

const schema = withIncrementalDirectives(
  buildTestSchema(`
    type Query { a: Int list: [Int] lists: [[Int]] box: Box rows: [Box!] }
    type Box { list: [Int] required: Int! }
  `),
);

function source() {
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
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
