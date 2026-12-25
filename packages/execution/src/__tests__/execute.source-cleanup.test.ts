// @ref LLP 0009#subscription-source-failures
import { setImmediate as turn } from 'node:timers/promises';
import { parse } from '@gqqql/query-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { subscribe } from '../index';
import { sourceCleanup } from '../internal';

const schema = buildTestSchema('type Query { a: Int } type Subscription { tick: Int }');
const document = parse('subscription { tick }');
const aborted = { errors: [{ message: 'Subscription was aborted.' }] };
const failure = new Error('cleanup');
const unhandled = vi.fn();

beforeEach(() => {
  unhandled.mockClear();
  process.on('unhandledRejection', unhandled);
});
afterEach(async () => {
  await turn();
  process.off('unhandledRejection', unhandled);
  expect(unhandled).not.toHaveBeenCalled();
});

function sourceOf(close: () => unknown) {
  return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: close }) };
}

async function abortWhileOpening(
  mode: string,
  source: unknown,
  hook?: (cleanup: Promise<void>) => void,
) {
  const controller = new AbortController();
  const opening = deferredPromise<unknown>();
  const result = subscribe({
    schema,
    document,
    signal: controller.signal,
    fallbackSubscribeResolver: () => {
      if (mode === 'later') return opening.promise as never;
      controller.abort();
      if (source instanceof Error) throw source;
      return source as never;
    },
    ...{ [sourceCleanup]: hook },
  });
  controller.abort();
  expect(await result).toEqual(aborted);
  if (mode === 'later') {
    expect(hook ? vi.mocked(hook) : vi.fn()).not.toHaveBeenCalled();
    if (source instanceof Error) opening.reject(source);
    else opening.resolve(source);
  }
  await turn();
}

describe.each(['during the resolver', 'later'])('a source that opens %s after an abort', mode => {
  it.each([
    ['rejects', () => Promise.reject(failure)],
    [
      'throws',
      () => {
        throw failure;
      },
    ],
  ])('hands over the original error of a close that %s', async (_, fail) => {
    const close = vi.fn(fail);
    const hook = vi.fn();
    await abortWhileOpening(mode, sourceOf(close), hook);
    expect(close).toHaveBeenCalledOnce();
    expect(hook).toHaveBeenCalledOnce();
    await expect(hook.mock.calls[0][0]).rejects.toBe(failure);
  });

  it('hands over the error of a source that cannot be iterated', async () => {
    const hook = vi.fn();
    const source = {
      [Symbol.asyncIterator]() {
        throw failure;
      },
    };
    await abortWhileOpening(mode, source, hook);
    await expect(hook.mock.calls[0][0]).rejects.toBe(failure);
  });

  it('lets the host wait for a close that succeeds', async () => {
    const closing = deferredPromise<void>();
    const settled = vi.fn();
    await abortWhileOpening(
      mode,
      sourceOf(() => closing.promise),
      vi.fn(cleanup => void cleanup.then(settled)),
    );
    expect(settled).not.toHaveBeenCalled();
    closing.resolve();
    await turn();
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('keeps the result and the close when the hook throws or is missing', async () => {
    const throwing = vi.fn(() => {
      throw new Error('hook');
    });
    for (const hook of [throwing, undefined]) {
      const close = vi.fn(() => Promise.reject(failure));
      await abortWhileOpening(mode, sourceOf(close), hook);
      expect(close).toHaveBeenCalledOnce();
    }
    expect(throwing).toHaveBeenCalledOnce();
  });

  it('stays silent when no source opened', async () => {
    const hook = vi.fn();
    await abortWhileOpening(mode, new Error('no source'), hook);
    await abortWhileOpening(mode, 1, hook);
    expect(hook).not.toHaveBeenCalled();
  });
});

it('stays silent when subscribe() fails for another reason or returns a stream', async () => {
  const hook = vi.fn();
  const open = (resolve: () => unknown) =>
    subscribe({
      schema,
      document,
      signal: new AbortController().signal,
      fallbackSubscribeResolver: resolve as never,
      ...{ [sourceCleanup]: hook },
    });
  const refuse = () => {
    throw new Error('no source');
  };
  for (const resolve of [refuse, async () => refuse(), () => 1, async () => 1]) {
    expect(await open(resolve)).toMatchObject({ errors: [{ path: ['tick'] }] });
  }
  const stream = await open(() => sourceOf(() => Promise.reject(failure)));
  if (!('next' in stream)) throw new Error('Expected a stream');
  await expect(stream.return!()).rejects.toBe(failure);
  expect(hook).not.toHaveBeenCalled();
});
