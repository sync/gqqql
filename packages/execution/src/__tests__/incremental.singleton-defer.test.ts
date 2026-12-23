import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { expect, it, vi } from 'vitest';
import { executeIncrementally } from '../index';

const schema = withIncrementalDirectives(
  buildTestSchema('type Query { a: Int b: Int c: Int required: Int! items: [Int] }'),
);

it('releases each completed defer reservation before the next stage reserves a child', async () => {
  const result = await executeIncrementally(
    {
      schema,
      document: parse('{ ... @defer { a ... @defer { b ... @defer { c } } } }'),
      root: { a: 1, b: Promise.resolve(2), c: 3 },
    },
    { maxPending: 2 },
  );
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  const reads = await Promise.all([result.next(), result.next(), result.next(), result.next()]);
  expect(reads.map(read => read.value)).toEqual([
    { data: {}, pending: [{ id: '0', path: [] }], hasNext: true },
    {
      incremental: [{ id: '0', data: { a: 1 } }],
      completed: [{ id: '0' }],
      pending: [{ id: '1', path: [] }],
      hasNext: true,
    },
    {
      incremental: [{ id: '1', data: { b: 2 } }],
      completed: [{ id: '1' }],
      pending: [{ id: '2', path: [] }],
      hasNext: true,
    },
    { incremental: [{ id: '2', data: { c: 3 } }], completed: [{ id: '2' }], hasNext: false },
  ]);
});

it('starts a stream beside a promoted defer and keeps it when the defer fails', async () => {
  const required = deferredPromise<number | null>();
  let pulls = 0;
  const next = vi.fn(() =>
    pulls++ ? { done: true, value: undefined } : { done: false, value: 1 },
  );
  const close = vi.fn(() => ({ done: true, value: undefined }));
  const result = await executeIncrementally({
    schema,
    document: parse('{ ... @defer { a ... @defer { required } items @stream(initialCount: 0) } }'),
    root: {
      a: 1,
      required: required.promise,
      items: { [Symbol.iterator]: () => ({ next, return: close }) },
    },
  });
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  await result.next();
  expect((await result.next()).value).toMatchObject({
    pending: [
      { id: '1', path: [] },
      { id: '2', path: ['items'] },
    ],
    completed: [{ id: '0' }],
  });
  expect((await result.next()).value).toEqual({
    incremental: [{ id: '2', subPath: [0], items: [1] }],
    completed: [{ id: '2' }],
    hasNext: true,
  });
  required.resolve(null);
  expect((await result.next()).value).toMatchObject({
    completed: [{ id: '1', errors: [{ path: ['required'] }] }],
    hasNext: false,
  });
  expect(next).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
});

it('discards the unannounced stream of a cancelled in-flight defer', async () => {
  const opened = deferredPromise<void>();
  const field = deferredPromise<number>();
  const close = vi.fn(() => ({ done: true, value: undefined }));
  const result = await executeIncrementally({
    schema,
    document: parse('{ ... @defer { a items @stream(initialCount: 0) } }'),
    root: {
      a: field.promise,
      items: {
        [Symbol.iterator]() {
          opened.resolve();
          return { next: () => ({ done: false, value: 1 }), return: close };
        },
      },
    },
  });
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  await result.next();
  const read = result.next();
  const queued = result.next();
  await opened.promise;
  await result.return!();
  field.resolve(1);
  expect(await read).toEqual({ done: true, value: undefined });
  expect(await queued).toEqual({ done: true, value: undefined });
  expect(await result.next()).toEqual({ done: true, value: undefined });
  expect(close).toHaveBeenCalledTimes(1);
});
