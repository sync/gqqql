import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives, withoutIncrementalDirectives } from '@gqqql/schema/internal';
import { validate } from '@gqqql/validation';
import { expect, it, vi } from 'vitest';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import {
  createLoader,
  execute,
  executeIncrementally,
  type IncrementalExecutionResult,
} from '../index';
import { deadlineExceeded, operationDeadline, subscribeWithEventSchema } from '../internal';
import { findOperationRecipe } from '../operation-recipe';
import type { IncrementalPayload } from '../response';

const eventSchema = withIncrementalDirectives(
  buildTestSchema(`
    type Query { numbers: [Int], strict: [Int!], items: [Item] }
    type Subscription { event: Item }
    type Item { id: Int, more: [Int!]! }
  `),
);
const standardSchema = withoutIncrementalDirectives(eventSchema);

async function collectPayloads(result: IncrementalExecutionResult): Promise<IncrementalPayload[]> {
  if (!('next' in result)) throw new Error('Expected incremental payloads');
  const frames: IncrementalPayload[] = [];
  for await (const frame of result) frames.push(frame);
  return frames;
}

it.each([
  ['subscription { event { more } }', undefined],
  ['subscription { event { more @stream(if: false) } }', undefined],
  ['subscription ($on: Boolean! = false) { event { more @stream(if: $on) } }', undefined],
  ['subscription ($on: Boolean! = false) { event { more @stream(if: $on) } }', { on: false }],
  ['subscription ($on: Boolean! = false) { event { more @stream(if: $on) } }', { on: true }],
  ['subscription { event { more @stream(if: true) } }', undefined],
])(
  'completes subscription event lists under stripped request schema for %s (%j)',
  async (source, variables) => {
    const document = parse(source);
    if (!source.includes('if: true')) {
      expect(validate(eventSchema, document)).toEqual([]);
    }
    const stream = await subscribeWithEventSchema(
      {
        schema: standardSchema,
        document,
        variables,
        validate: !source.includes('if: true'),
        subscribeResolvers: {
          'Subscription.event': async function* () {
            yield { event: { more: [1, 2] } };
          },
        },
      },
      eventSchema,
    );
    if (!('next' in stream)) throw new Error('Expected subscription stream');
    try {
      expect(await stream.next()).toEqual({
        done: false,
        value: { data: { event: { more: [1, 2] } } },
      });
      expect(await stream.next()).toEqual({ done: true, value: undefined });
    } finally {
      await stream.return?.();
    }
  },
);

it('coerces @stream arguments against the active event schema on subscription lists', async () => {
  const nullVarDoc = parse('subscription ($on: Boolean) { event { more @stream(if: $on) } }');
  expect(validate(eventSchema, nullVarDoc)).toEqual([]);
  const nullStream = await subscribeWithEventSchema(
    {
      schema: standardSchema,
      document: nullVarDoc,
      variables: { on: null },
      subscribeResolvers: {
        'Subscription.event': async function* () {
          yield { event: { more: [1, 2] } };
        },
      },
    },
    eventSchema,
  );
  if (!('next' in nullStream)) throw new Error('Expected subscription stream');
  try {
    expect(await nullStream.next()).toMatchObject({
      done: false,
      value: {
        data: { event: null },
        errors: [
          {
            message: 'Expected a non-null input value.',
            path: ['event', 'more'],
            extensions: { coordinate: 'Item.more' },
          },
        ],
      },
    });
  } finally {
    await nullStream.return?.();
  }

  const negDoc = parse(
    'subscription ($on: Boolean!) { event { more @stream(if: $on, initialCount: -1) } }',
  );
  expect(validate(eventSchema, negDoc)).toEqual([]);
  for (const on of [false, true]) {
    const negStream = await subscribeWithEventSchema(
      {
        schema: standardSchema,
        document: negDoc,
        variables: { on },
        subscribeResolvers: {
          'Subscription.event': async function* () {
            yield { event: { more: [1, 2] } };
          },
        },
      },
      eventSchema,
    );
    if (!('next' in negStream)) throw new Error('Expected subscription stream');
    try {
      const first = (await negStream.next()).value;
      if (on) {
        expect(first).toMatchObject({
          data: { event: null },
          errors: [
            {
              message: 'The @stream initialCount must be non-negative.',
              path: ['event', 'more'],
              extensions: { coordinate: 'Item.more' },
            },
          ],
        });
      } else {
        expect(first).toEqual({ data: { event: { more: [1, 2] } } });
      }
    } finally {
      await negStream.return?.();
    }
  }
});

it.each(['sync', 'async'] as const)(
  'reports throwing %s iterator value getters as stream field errors and closes once',
  async kind => {
    for (const initialCount of [0, 1]) {
      const closed = vi.fn(() =>
        kind === 'async'
          ? Promise.resolve({ done: true as const, value: undefined })
          : { done: true as const, value: undefined },
      );
      const cause = new Error('value-getter-' + kind);
      let reads = 0;
      const iterator = {
        next() {
          const index = reads++;
          const step =
            index < initialCount
              ? { done: false as const, value: index + 1 }
              : {
                  done: false as const,
                  get value(): never {
                    throw cause;
                  },
                };
          return kind === 'async' ? Promise.resolve(step) : step;
        },
        return: closed,
      };
      const numbers = {
        [kind === 'async' ? Symbol.asyncIterator : Symbol.iterator]: () => iterator,
      };
      const out = await executeIncrementally({
        schema: eventSchema,
        document: parse(`{ numbers @stream(initialCount: ${initialCount}) }`),
        root: { numbers },
      });
      const frames = await collectPayloads(out);
      expect(frames).toEqual([
        {
          data: { numbers: initialCount === 0 ? [] : [1] },
          pending: [{ id: '0', path: ['numbers'] }],
          hasNext: true,
        },
        {
          completed: [
            {
              id: '0',
              errors: [
                {
                  message: 'value-getter-' + kind,
                  path: ['numbers'],
                  extensions: { coordinate: 'Query.numbers' },
                },
              ],
            },
          ],
          hasNext: false,
        },
      ]);
      expect(closed).toHaveBeenCalledOnce();
    }
  },
);

it('preserves valid prefix items when a subsequent throwing value getter fails a sync stream', async () => {
  const closed = vi.fn(() => ({ done: true as const, value: undefined }));
  const cause = new Error('second-value-getter');
  let reads = 0;
  const numbers = {
    [Symbol.iterator]() {
      return {
        next() {
          const index = reads++;
          if (index === 0) return { done: false, value: 10 };
          return {
            done: false,
            get value(): never {
              throw cause;
            },
          };
        },
        return: closed,
      };
    },
  };
  const frames = await collectPayloads(
    await executeIncrementally({
      schema: eventSchema,
      document: parse('{ numbers @stream(initialCount: 0) }'),
      root: { numbers },
    }),
  );
  expect(frames).toEqual([
    { data: { numbers: [] }, pending: [{ id: '0', path: ['numbers'] }], hasNext: true },
    {
      incremental: [{ id: '0', subPath: [0], items: [10] }],
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'second-value-getter',
              path: ['numbers'],
              extensions: { coordinate: 'Query.numbers' },
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);
  expect(closed).toHaveBeenCalledOnce();
});

it('handles throwing value getters on initialCount: 1 when item 0 throws', async () => {
  for (const kind of ['sync', 'async'] as const) {
    const closed = vi.fn(() =>
      kind === 'async'
        ? Promise.resolve({ done: true as const, value: undefined })
        : { done: true as const, value: undefined },
    );
    const cause = new Error('initial-value-' + kind);
    const numbers = {
      [kind === 'async' ? Symbol.asyncIterator : Symbol.iterator]() {
        return {
          next() {
            const step = {
              done: false as const,
              get value(): never {
                throw cause;
              },
            };
            return kind === 'async' ? Promise.resolve(step) : step;
          },
          return: closed,
        };
      },
    };
    const out = await executeIncrementally({
      schema: eventSchema,
      document: parse('{ numbers @stream(initialCount: 1) }'),
      root: { numbers },
    });
    expect(out).toEqual({
      data: { numbers: null },
      errors: [
        {
          message: 'initial-value-' + kind,
          path: ['numbers'],
          extensions: { coordinate: 'Query.numbers' },
        },
      ],
    });
    expect(closed).toHaveBeenCalledOnce();
  }
});

it('handles throwing element getters in bounded object arrays during subsequent stream batches', async () => {
  const cause = new Error('array-element-getter');
  const items: unknown[] = [{ id: 1 }];
  Object.defineProperty(items, 1, {
    enumerable: true,
    get(): never {
      throw cause;
    },
  });
  const frames = await collectPayloads(
    await executeIncrementally({
      schema: eventSchema,
      document: parse('{ items @stream(initialCount: 0) { id } }'),
      root: { items },
    }),
  );
  expect(frames).toEqual([
    { data: { items: [] }, pending: [{ id: '0', path: ['items'] }], hasNext: true },
    {
      incremental: [{ id: '0', subPath: [0], items: [{ id: 1 }] }],
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'array-element-getter',
              path: ['items'],
              extensions: { coordinate: 'Query.items' },
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);
});

it('quiets native promise values inside parked stream reads when idle or closed without invoking getters', async () => {
  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let getterCalls = 0;
    let index = 0;
    const numbers = {
      [Symbol.iterator]() {
        return {
          next() {
            if (index === 0) {
              index++;
              return { done: false as const, value: 1 };
            }
            if (index === 1) {
              index++;
              return Promise.resolve({
                done: false as const,
                value: Promise.reject(new Error('parked-value-reject')),
              }) as unknown as IteratorResult<number>;
            }
            return { done: true as const, value: undefined };
          },
          return() {
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    const stream = await executeIncrementally({
      schema: eventSchema,
      document: parse('{ numbers @stream(initialCount: 0) }'),
      root: { numbers },
    });
    expect(Symbol.asyncIterator in stream).toBe(true);
    const iter = stream as AsyncIterableIterator<IncrementalPayload>;
    const first = await iter.next();
    expect(first.done).toBe(false);
    const second = await iter.next();
    expect(second.value).toMatchObject({
      incremental: [{ id: '0', subPath: [0], items: [1] }],
      hasNext: true,
    });
    await new Promise(resolve => setImmediate(resolve));
    await iter.return?.();
    await new Promise(resolve => setImmediate(resolve));

    let accessorIndex = 0;
    const accessorNumbers = {
      [Symbol.iterator]() {
        return {
          next() {
            if (accessorIndex === 0) {
              accessorIndex++;
              return { done: false as const, value: 1 };
            }
            if (accessorIndex === 1) {
              accessorIndex++;
              return Promise.resolve({
                done: false as const,
                get value() {
                  getterCalls++;
                  return 2;
                },
              }) as unknown as IteratorResult<number>;
            }
            return { done: true as const, value: undefined };
          },
          return() {
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    const stream2 = (await executeIncrementally({
      schema: eventSchema,
      document: parse('{ numbers @stream(initialCount: 0) }'),
      root: { numbers: accessorNumbers },
    })) as AsyncIterableIterator<IncrementalPayload>;
    await stream2.next();
    await stream2.next();
    await new Promise(resolve => setImmediate(resolve));
    expect(getterCalls).toBe(0);
    await stream2.return?.();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(leaked).toEqual([]);
});

it('evaluates host done getter once during initialCount collection without leaking rejecting values', async () => {
  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const kind of ['sync', 'async'] as const) {
      let doneReads = 0;
      let yielded = false;
      const numbers = {
        [kind === 'async' ? Symbol.asyncIterator : Symbol.iterator]() {
          return {
            next() {
              if (yielded) {
                const end = { done: true as const, value: undefined };
                return kind === 'async' ? Promise.resolve(end) : end;
              }
              yielded = true;
              const rejected = Promise.reject(new Error('item-reject-' + kind));
              const step = {
                get done() {
                  doneReads++;
                  if (doneReads > 1) throw new Error('done read more than once');
                  return false as const;
                },
                value: rejected,
              };
              return kind === 'async' ? Promise.resolve(step) : step;
            },
            return() {
              const end = { done: true as const, value: undefined };
              return kind === 'async' ? Promise.resolve(end) : end;
            },
          };
        },
      };
      const frames = await collectPayloads(
        await executeIncrementally({
          schema: eventSchema,
          document: parse('{ numbers @stream(initialCount: 1) }'),
          root: { numbers },
        }),
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(doneReads).toBe(1);
      expect(frames[0]).toMatchObject({
        data: { numbers: [null] },
        errors: [{ message: 'item-reject-' + kind, path: ['numbers', 0] }],
      });
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(leaked).toEqual([]);
});

it('uses request scalar hooks for authored @stream arguments on subscriptions', async () => {
  const { resolveFeatures } = await import('@gqqql/ast/internal');
  const { profileSchemaFromSDL } = await import('@gqqql/schema/internal');
  const { parseSchema } = await import('@gqqql/schema-parser');
  const authoredEventSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @stream(if: Boolean! = true, initialCount: Int = 0, label: String, extra: Tag) on FIELD
      type Query { ok: Int }
      type Subscription { event: Event }
      type Event { more: [Int] }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const strippedSchema = withoutIncrementalDirectives(authoredEventSchema);
  const coerceLiteral = vi.fn((node: unknown) => node);
  const scalars = new Map([['Tag', { coerceLiteral }]]);
  const document = parse('subscription { event { more @stream(if: false, extra: "tag") } }');

  const sub = await subscribeWithEventSchema(
    {
      schema: strippedSchema,
      document,
      scalars,
      validate: false,
      subscribeResolvers: {
        'Subscription.event': async function* () {
          yield { event: { more: [1, 2] } };
        },
      },
    },
    authoredEventSchema,
  );
  if (!('next' in sub)) throw new Error('Expected subscription stream');
  expect(coerceLiteral).not.toHaveBeenCalled();
  try {
    expect(await sub.next()).toEqual({
      done: false,
      value: { data: { event: { more: [1, 2] } } },
    });
    expect(coerceLiteral).toHaveBeenCalledTimes(1);
    expect(await sub.next()).toEqual({ done: true, value: undefined });
  } finally {
    await sub.return?.();
  }
});

it('stops authored @stream hooks and skips iterator opening after abort or deadline expiry', async () => {
  const { resolveFeatures } = await import('@gqqql/ast/internal');
  const { profileSchemaFromSDL } = await import('@gqqql/schema/internal');
  const { parseSchema } = await import('@gqqql/schema-parser');
  const streamSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @stream(
        if: Boolean! = true
        initialCount: Int = 0
        label: String
        first: Tag
        second: Tag
      ) on FIELD
      type Query { items: [Int] }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const document = parse('{ items @stream(first: "a", second: "b") }');

  const controller = new AbortController();
  const seenAbort: unknown[] = [];
  const openAbort = vi.fn();
  const closeAbort = vi.fn();
  const abortResult = await executeIncrementally({
    schema: streamSchema,
    document,
    signal: controller.signal,
    validate: false,
    scalars: new Map([
      [
        'Tag',
        {
          coerceLiteral(node: unknown) {
            const value = (node as { readonly value?: unknown }).value;
            seenAbort.push(value);
            controller.abort('stop');
            return value;
          },
        },
      ],
    ]),
    resolvers: {
      'Query.items': () => ({
        [Symbol.iterator]() {
          openAbort();
          return {
            next: () => ({ done: true, value: undefined }),
            return: () => {
              closeAbort();
              return { done: true, value: undefined };
            },
          };
        },
      }),
    },
  });
  expect(abortResult).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect(seenAbort).toEqual(['a']);
  expect(openAbort).not.toHaveBeenCalled();
  expect(closeAbort).not.toHaveBeenCalled();

  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const seenTimeout: unknown[] = [];
    const openTimeout = vi.fn();
    const timeoutResult = await executeIncrementally({
      schema: streamSchema,
      document,
      validate: false,
      scalars: new Map([
        [
          'Tag',
          {
            coerceLiteral(node: unknown) {
              const value = (node as { readonly value?: unknown }).value;
              seenTimeout.push(value);
              clock.mockReturnValue(20);
              return value;
            },
          },
        ],
      ]),
      resolvers: {
        'Query.items': () => ({
          [Symbol.iterator]() {
            openTimeout();
            return { next: () => ({ done: true, value: undefined }) };
          },
        }),
      },
      ...{ [operationDeadline]: 10 },
    });
    expect(timeoutResult).toMatchObject({
      data: { items: null },
      errors: [{ path: ['items'], extensions: { code: 'OPERATION_TIMEOUT' } }],
    });
    expect(seenTimeout).toEqual(['a']);
    expect(openTimeout).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('defers reading done on custom next() thenables until after resolve() returns', async () => {
  const makeSource = () => {
    let calls = 0;
    let thenReads = 0;
    let doneReads = 0;
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        next() {
          const index = calls++;
          let ready = false;
          const step = {
            get done() {
              doneReads++;
              if (!ready) throw new Error('done-read-before-resolve-returned');
              return index > 0;
            },
            value: index === 0 ? 7 : undefined,
          };
          return {
            get then() {
              thenReads++;
              return (resolve: (v: unknown) => void) => {
                resolve(step);
                ready = true;
              };
            },
          };
        },
      }),
    };
    return { iterable, counts: () => ({ thenReads, doneReads }) };
  };

  const ordinary = makeSource();
  expect(
    await execute({
      schema: eventSchema,
      document: parse('{ numbers }'),
      root: { numbers: ordinary.iterable },
    }),
  ).toEqual({ data: { numbers: [7] } });
  expect(ordinary.counts()).toEqual({ thenReads: 2, doneReads: 2 });

  const streamed = makeSource();
  expect(
    await collectPayloads(
      await executeIncrementally({
        schema: eventSchema,
        document: parse('{ numbers @stream(initialCount: 0) }'),
        root: { numbers: streamed.iterable },
      }),
    ),
  ).toEqual([
    { data: { numbers: [] }, pending: [{ id: '0', path: ['numbers'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [0], items: [7] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(streamed.counts()).toEqual({ thenReads: 2, doneReads: 2 });

  const makeNestedNativeSource = () => {
    let calls = 0;
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        next() {
          const index = calls++;
          let ready = false;
          const step = {
            get done() {
              if (!ready) throw new Error('done-read-before-microtask-init');
              return index > 0;
            },
            value: index === 0 ? 11 : undefined,
          };
          return {
            then(resolve: (v: unknown) => void) {
              resolve(Promise.resolve(step));
              queueMicrotask(() => {
                queueMicrotask(() => {
                  ready = true;
                });
              });
            },
          };
        },
      }),
    };
    return iterable;
  };

  expect(
    await execute({
      schema: eventSchema,
      document: parse('{ numbers }'),
      root: { numbers: makeNestedNativeSource() },
    }),
  ).toEqual({ data: { numbers: [11] } });
  expect(
    await collectPayloads(
      await executeIncrementally({
        schema: eventSchema,
        document: parse('{ numbers @stream(initialCount: 0) }'),
        root: { numbers: makeNestedNativeSource() },
      }),
    ),
  ).toEqual([
    { data: { numbers: [] }, pending: [{ id: '0', path: ['numbers'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [0], items: [11] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);

  class SubPromise<T> extends Promise<T> {}
  const makeSubclassSource = () => {
    let calls = 0;
    return {
      [Symbol.asyncIterator]: () => ({
        next() {
          const index = calls++;
          let ready = false;
          const step = {
            get done() {
              if (!ready) throw new Error('subclass-done-read-early');
              return index > 0;
            },
            value: index === 0 ? 19 : undefined,
          };
          queueMicrotask(() => {
            queueMicrotask(() => {
              ready = true;
            });
          });
          return SubPromise.resolve(step);
        },
      }),
    };
  };
  expect(
    await execute({
      schema: eventSchema,
      document: parse('{ numbers }'),
      root: { numbers: makeSubclassSource() },
    }),
  ).toEqual({ data: { numbers: [19] } });

  const makeOwnCtorPromiseSource = () => {
    let calls = 0;
    return {
      [Symbol.asyncIterator]: () => ({
        next() {
          const index = calls++;
          let expired = false;
          const step = {
            get done() {
              if (expired) throw new Error('own-ctor-done-read-too-late');
              return index > 0;
            },
            value: index === 0 ? 23 : undefined,
          };
          const promise = Promise.resolve(step);
          Object.defineProperty(promise, 'constructor', { value: Promise });
          queueMicrotask(() => {
            queueMicrotask(() => {
              expired = true;
            });
          });
          return promise;
        },
      }),
    };
  };
  expect(
    await execute({
      schema: eventSchema,
      document: parse('{ numbers }'),
      root: { numbers: makeOwnCtorPromiseSource() },
    }),
  ).toEqual({ data: { numbers: [23] } });

  const vm = await import('node:vm');
  for (const kind of ['getter', 'subclass', 'cross-realm'] as const) {
    let calls = 0;
    const directSource = {
      [Symbol.asyncIterator]: () => ({
        next() {
          const index = calls++;
          let expired = false;
          const step = {
            get done() {
              if (expired) throw new Error(`direct-${kind}-done-read-too-late`);
              return index > 0;
            },
            value: index === 0 ? 29 : undefined,
          };
          let promise: Promise<unknown>;
          if (kind === 'getter') {
            promise = Promise.resolve(step);
            Object.defineProperty(promise, 'constructor', { get: () => Promise });
          } else if (kind === 'subclass') {
            promise = SubPromise.resolve(step);
            Object.defineProperty(promise, 'constructor', { value: Promise });
          } else {
            const makeCross = vm.runInNewContext('(v) => Promise.resolve(v)') as (
              v: unknown,
            ) => Promise<unknown>;
            promise = makeCross(step);
            Object.defineProperty(promise, 'constructor', { value: Promise });
          }
          queueMicrotask(() => {
            queueMicrotask(() => {
              expired = true;
            });
          });
          return promise;
        },
      }),
    };
    expect(
      await execute({
        schema: eventSchema,
        document: parse('{ numbers }'),
        root: { numbers: directSource },
      }),
    ).toEqual({ data: { numbers: [29] } });
  }

  let ctorReads = 0;
  const throwingCtorSource = {
    [Symbol.asyncIterator]: () => ({
      next() {
        const promise = Promise.resolve({ done: false, value: 1 });
        Object.defineProperty(promise, 'constructor', {
          get() {
            if (ctorReads++ === 0) throw new Error('ctor-first-read-boom');
            return Promise;
          },
        });
        return promise;
      },
    }),
  };
  expect(
    await execute({
      schema: eventSchema,
      document: parse('{ numbers }'),
      root: { numbers: throwingCtorSource },
    }),
  ).toMatchObject({
    data: { numbers: null },
    errors: [{ message: 'ctor-first-read-boom', path: ['numbers'] }],
  });
  expect(ctorReads).toBeGreaterThanOrEqual(1);

  const overriddenThenSource = {
    [Symbol.asyncIterator]: () => ({
      next() {
        const promise = Promise.resolve({ done: false, value: 1 });
        Object.defineProperty(promise, 'then', {
          value(resolve: (v: unknown) => void) {
            resolve({ done: true, value: undefined });
          },
        });
        Object.defineProperty(promise, 'constructor', {
          get() {
            throw new Error('overridden-then-ctor-boom');
          },
        });
        return promise;
      },
    }),
  };
  expect(
    await execute({
      schema: eventSchema,
      document: parse('{ numbers }'),
      root: { numbers: overriddenThenSource },
    }),
  ).toMatchObject({
    data: { numbers: null },
    errors: [{ message: 'overridden-then-ctor-boom', path: ['numbers'] }],
  });

  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let rejCtorReads = 0;
    const rejectedCtorSource = {
      [Symbol.asyncIterator]: () => ({
        next() {
          const promise = Promise.reject(new Error('underlying-pull-reject'));
          Object.defineProperty(promise, 'constructor', {
            get() {
              if (rejCtorReads++ === 0) throw new Error('rejected-ctor-boom');
              return Promise;
            },
          });
          return promise;
        },
      }),
    };
    expect(
      await execute({
        schema: eventSchema,
        document: parse('{ numbers }'),
        root: { numbers: rejectedCtorSource },
      }),
    ).toMatchObject({
      data: { numbers: null },
      errors: [{ message: 'rejected-ctor-boom', path: ['numbers'] }],
    });
    await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(leaked).toEqual([]);
});

it('honors authored @stream(if: Boolean! = false) default during subscription validation', async () => {
  const { resolveFeatures } = await import('@gqqql/ast/internal');
  const { profileSchemaFromSDL } = await import('@gqqql/schema/internal');
  const { parseSchema } = await import('@gqqql/schema-parser');
  const disabledDefaultSchema = profileSchemaFromSDL(
    parseSchema(`
      directive @stream(if: Boolean! = false, initialCount: Int = 0, label: String) on FIELD
      type Query { ok: Int }
      type Subscription { event: Event }
      type Event { more: [Int] }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  expect(validate(disabledDefaultSchema, parse('subscription { event { more @stream } }'))).toEqual(
    [],
  );
  expect(
    validate(disabledDefaultSchema, parse('subscription { event { more @stream(if: true) } }')),
  ).toMatchObject([{ message: 'Directive @stream must be disabled in a subscription.' }]);

  const listIfSchema = profileSchemaFromSDL(
    parseSchema(`
      directive @stream(if: [Boolean!]! = false, initialCount: Int = 0) on FIELD
      type Query { ok: Int }
      type Subscription { event: Event }
      type Event { more: [Int] }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  expect(validate(listIfSchema, parse('subscription { event { more @stream } }'))).toMatchObject([
    { message: 'Directive @stream must be disabled in a subscription.' },
  ]);
  expect(
    validate(listIfSchema, parse('subscription { event { more @stream(if: false) } }')),
  ).toMatchObject([{ message: 'Directive @stream must be disabled in a subscription.' }]);
  expect(
    validate(listIfSchema, parse('subscription { event { more @stream(if: [false]) } }')),
  ).toMatchObject([{ message: 'Directive @stream must be disabled in a subscription.' }]);

  const customIfSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Flag
      directive @stream(if: Flag = false, initialCount: Int = 0) on FIELD
      type Query { ok: Int }
      type Subscription { event: Event }
      type Event { more: [Int] }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const flagScalars = new Map([['Flag', { coerceLiteral: () => true }]]);
  expect(
    validate(customIfSchema, parse('subscription { event { more @stream } }'), {
      scalars: flagScalars,
    }),
  ).toMatchObject([{ message: 'Directive @stream must be disabled in a subscription.' }]);
  expect(
    validate(customIfSchema, parse('subscription { event { more @stream(if: false) } }'), {
      scalars: flagScalars,
    }),
  ).toMatchObject([{ message: 'Directive @stream must be disabled in a subscription.' }]);
});

it('rejects primitive sync and async iterator results and closes the iterator once', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { items: [Int] }
    `),
  );

  let syncClosed = 0;
  const syncIterable = {
    [Symbol.iterator]() {
      return {
        next() {
          return 42 as unknown as IteratorResult<number>;
        },
        return() {
          syncClosed++;
          return { done: true, value: undefined };
        },
      };
    },
  };
  const syncDelivery = await executeIncrementally({
    schema,
    document: parse('{ items @stream(initialCount: 2) }'),
    root: { items: syncIterable },
  });
  expect('next' in syncDelivery).toBe(false);
  expect(syncDelivery).toMatchObject({
    data: { items: null },
    errors: [{ message: 'Iterator result is not an object', path: ['items'] }],
  });
  expect(syncClosed).toBe(1);

  let asyncClosed = 0;
  const asyncIterable = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return 42 as unknown as IteratorResult<number>;
        },
        return() {
          asyncClosed++;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  const delivery = await executeIncrementally({
    schema,
    document: parse('{ items @stream(initialCount: 0) }'),
    root: { items: asyncIterable },
  });
  const payloads = await collectPayloads(delivery);
  expect(payloads[0]).toEqual({
    data: { items: [] },
    pending: [{ id: '0', path: ['items'] }],
    hasNext: true,
  });
  expect(payloads[1]).toMatchObject({
    completed: [
      {
        id: '0',
        errors: [{ message: 'Iterator result is not an object' }],
      },
    ],
    hasNext: false,
  });
  expect(asyncClosed).toBe(1);
});

it('preserves Promise.resolve.then microtask ordering when an iterator thenable rejects', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        items: [Int]!
        sibling: Int!
      }
    `),
  );
  let rejectSibling!: (cause: Error) => void;
  const siblingPromise = new Promise<number>((_resolve, reject) => {
    rejectSibling = reject;
  });
  const iterable = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return {
            then(
              _resolve: (value: IteratorResult<number>) => void,
              reject: (cause: Error) => void,
            ) {
              reject(new Error('list-rejected'));
              rejectSibling(new Error('sibling-rejected'));
            },
          };
        },
      };
    },
  };
  const result = await executeIncrementally({
    schema,
    document: parse('{ items @stream(initialCount: 2) sibling }'),
    root: { items: iterable, sibling: siblingPromise },
  });
  expect('next' in result).toBe(false);
  expect(result).toMatchObject({
    data: null,
    errors: [{ message: 'sibling-rejected', path: ['sibling'] }],
  });
});

it('bounds async @stream backpressure to streamBatchSize and does not re-read after completion', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('type Query { items: [Int] slow: Int }'),
  );
  let pulls = 0;
  const iterable = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          pulls++;
          if (pulls > 200) return { done: true as const, value: undefined };
          return { done: false as const, value: pulls };
        },
      };
    },
  };
  const delivery = await executeIncrementally(
    {
      schema,
      document: parse('{ items @stream(initialCount: 0) }'),
      root: { items: iterable },
    },
    { flushWindowMs: 25 },
  );
  if (!('next' in delivery)) throw new Error('Expected incremental delivery');
  const first = await delivery.next();
  expect(first.done).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(pulls).toBeLessThanOrEqual(65);
  await delivery.return?.();

  let shortPulls = 0;
  let releaseSlow!: (value: number) => void;
  const slow = new Promise<number>(resolve => {
    releaseSlow = resolve;
  });
  const shortIterable = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          shortPulls++;
          if (shortPulls === 1) return { done: false as const, value: 1 };
          return { done: true as const, value: undefined };
        },
      };
    },
  };
  const secondDelivery = await executeIncrementally(
    {
      schema,
      document: parse('{ items @stream(initialCount: 0) ... @defer { slow } }'),
      root: { items: shortIterable, slow },
    },
    { flushWindowMs: 20 },
  );
  if (!('next' in secondDelivery)) throw new Error('Expected incremental delivery');
  await secondDelivery.next();
  const nextFrame = secondDelivery.next();
  await new Promise(resolve => setTimeout(resolve, 5));
  releaseSlow(99);
  await nextFrame;
  for await (const _ of secondDelivery) {
  }
  expect(shortPulls).toBe(2);
});

it('quiets rejected promises inside dense arrays exceeding 1024 items on bailout', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('type Query { items: [Int] fail: Int! }'),
  );
  const leaked: unknown[] = [];
  const onLeak = (cause: unknown) => {
    leaked.push(cause);
  };
  process.on('unhandledRejection', onLeak);
  try {
    const dense: unknown[] = Array.from({ length: 4096 }, (_, i) =>
      i === 4095 ? Promise.reject(new Error('dense-4095')) : i,
    );
    const result = await execute({
      schema,
      document: parse('{ items fail }'),
      root: { items: dense, fail: null },
    });
    expect(result.data).toBeNull();
    for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onLeak);
  }
  expect(leaked).toEqual([]);
});

it('keeps in-flight siblings of a failed defer and cancels them on return without leaking nested cursors', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { box: Box sibling: Box }
      type Box {
        reqSub: Sub!
        fail: Int!
        slow: Item
        nested: [Int]
        items: [Item]
        ok: Int
      }
      type Sub {
        fail: Int!
      }
      type Item {
        id: Int
        step: Item
        afterCancel: Int
        nested: [Int]
      }
    `),
  );

  const leaked: unknown[] = [];
  const onLeak = (cause: unknown) => leaked.push(cause);
  process.on('unhandledRejection', onLeak);
  try {
    for (const rejectLate of [false, true]) {
      const itemGate = deferredPromise<Record<string, unknown>>();
      const failGate = deferredPromise<number | null>();
      const siblingGate = deferredPromise<number>();
      let afterCancelRan = 0;

      const delivery = await executeIncrementally({
        schema,
        document: parse(`{
          box {
            items @stream(initialCount: 0, label: "S") { id afterCancel }
            reqSub { ... @defer(label: "F") { fail } }
          }
          sibling { ... @defer(label: "OK") { ok } }
        }`),
        maxFieldErrors: 1,
        root: {
          box: {
            items: [itemGate.promise],
            reqSub: { fail: () => failGate.promise },
          },
          sibling: { ok: () => siblingGate.promise },
        },
        resolvers: {
          'Item.afterCancel': () => {
            afterCancelRan++;
            throw new Error('must-not-run-after-cancel');
          },
        },
      });
      if (!('next' in delivery)) throw new Error('Expected incremental delivery');
      try {
        const initial = await delivery.next();
        if (initial.done || !initial.value.pending)
          throw new Error('Expected pending initial frame');
        const failPending = initial.value.pending.find(p => p.label === 'F')!;
        const okPending = initial.value.pending.find(p => p.label === 'OK')!;

        const failedPromise = delivery.next();
        await new Promise(resolve => setImmediate(resolve));

        failGate.resolve(null);
        const failed = await failedPromise;
        expect(failed.done).toBe(false);
        expect(failed.value).toEqual({
          completed: [
            {
              id: failPending.id,
              errors: [expect.objectContaining({ path: ['box', 'reqSub', 'fail'] })],
            },
          ],
          hasNext: true,
        });

        siblingGate.resolve(42);
        const healthy = await delivery.next();
        expect(healthy.value).toEqual({
          incremental: [{ id: okPending.id, data: { ok: 42 } }],
          completed: [{ id: okPending.id }],
          hasNext: true,
        });

        await delivery.return!();
        if (rejectLate) itemGate.reject(new Error('cancelled-item-reject'));
        else itemGate.resolve({ id: 1 });
        await new Promise(resolve => setImmediate(resolve));
        expect(afterCancelRan).toBe(0);
        expect((await delivery.next()).done).toBe(true);
      } finally {
        failGate.resolve(1);
        itemGate.resolve({ id: 1 });
        siblingGate.resolve(42);
        await delivery.return?.();
      }
    }

    for (const owner of ['streamItem', 'deferOwner'] as const) {
      const gate = deferredPromise<Record<string, unknown>>();
      const failGate = deferredPromise<number | null>();
      const siblingGate = deferredPromise<number>();
      let nestedOpens = 0;
      let nestedCloses = 0;
      let afterCancelRan = 0;

      const nestedSource = {
        [Symbol.asyncIterator]() {
          nestedOpens++;
          return {
            async next() {
              return { done: false as const, value: 1 };
            },
            async return() {
              nestedCloses++;
              return { done: true as const, value: undefined };
            },
          };
        },
      };

      const source =
        owner === 'streamItem'
          ? `{
              box {
                items @stream(initialCount: 0, label: "S") {
                  id
                  nested @stream(initialCount: 0, label: "N")
                  step { afterCancel }
                }
                reqSub { ... @defer(label: "F") { fail } }
              }
              sibling { ... @defer(label: "OK") { ok } }
            }`
          : `{
              box {
                ... @defer(label: "O") {
                  nested @stream(initialCount: 0, label: "N")
                  slow { afterCancel }
                }
                ... @defer(label: "F") { fail }
              }
              sibling { ... @defer(label: "OK") { ok } }
            }`;

      const delivery = await executeIncrementally({
        schema,
        document: parse(source),
        maxFieldErrors: 1,
        root: {
          box: {
            items: [{ id: 1, nested: nestedSource, step: () => gate.promise }],
            nested: nestedSource,
            slow: () => gate.promise,
            fail: () => failGate.promise,
            reqSub: { fail: () => failGate.promise },
          },
          sibling: { ok: () => siblingGate.promise },
        },
        resolvers: {
          'Item.afterCancel': () => {
            afterCancelRan++;
            throw new Error('must-not-run-after-cancel');
          },
        },
      });
      if (!('next' in delivery)) throw new Error('Expected incremental delivery');
      try {
        const initial = await delivery.next();
        if (initial.done || !initial.value.pending)
          throw new Error('Expected pending initial frame');
        const failPending = initial.value.pending.find(p => p.label === 'F')!;
        const okPending = initial.value.pending.find(p => p.label === 'OK')!;

        const failedPromise = delivery.next();
        await new Promise(resolve => setImmediate(resolve));
        expect(nestedOpens).toBe(1);
        expect(nestedCloses).toBe(0);

        failGate.resolve(null);
        const failed = await failedPromise;
        expect(failed.value).toEqual({
          completed: [
            {
              id: failPending.id,
              errors: [
                expect.objectContaining({
                  path: owner === 'streamItem' ? ['box', 'reqSub', 'fail'] : ['box', 'fail'],
                }),
              ],
            },
          ],
          hasNext: true,
        });
        expect(nestedCloses).toBe(0);

        siblingGate.resolve(99);
        const healthy = await delivery.next();
        expect(healthy.value).toEqual({
          incremental: [{ id: okPending.id, data: { ok: 99 } }],
          completed: [{ id: okPending.id }],
          hasNext: true,
        });

        await delivery.return!();
        expect(nestedCloses).toBe(1);

        gate.resolve({});
        await new Promise(resolve => setImmediate(resolve));
        expect(afterCancelRan).toBe(0);
        expect((await delivery.next()).done).toBe(true);
      } finally {
        failGate.resolve(1);
        gate.resolve({});
        siblingGate.resolve(99);
        await delivery.return?.();
      }
    }
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onLeak);
  }
  expect(leaked).toEqual([]);
});

it('produces identical cold and warm cached incremental partition timeout outcomes for nested defers', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { box: Box b: Int! }
      type Box { a: Int! items: [Item] }
      type Item { id: Int }
    `),
  );

  const queries = [
    '{ box { ... @defer { ... @defer { a } } items @stream { id } } }',
    '{ ... @defer { ... @defer { b } } }',
  ];

  async function runWithTiming(
    document: ReturnType<typeof parse>,
    timing: 'beforeDispatch' | 'duringSync' | 'afterSettlement' | 'betweenPulls',
  ) {
    let now = timing === 'beforeDispatch' ? 120_000 : 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const out = await executeIncrementally({
        schema,
        document,
        root: {
          box: () => {
            if (timing === 'duringSync') now = 120_000;
            return {
              a: () => {
                if (timing === 'duringSync') now = 120_000;
                return 7;
              },
              items: [{ id: 1 }, { id: 2 }],
            };
          },
          b: () => {
            if (timing === 'duringSync') now = 120_000;
            return 9;
          },
        },
        ...{ [operationDeadline]: 60_000 },
      });
      if (!('next' in out)) return [out];
      const frames: IncrementalPayload[] = [];
      try {
        const first = await out.next();
        if (!first.done) frames.push(first.value);
        if (timing === 'afterSettlement') now = 120_000;
        for (let i = 0; i < 10; i++) {
          const step = await out.next();
          if (step.done) break;
          frames.push(step.value);
          if (timing === 'betweenPulls' && i === 0) now = 120_000;
        }
      } finally {
        await out.return?.();
      }
      return frames;
    } finally {
      clock.mockRestore();
    }
  }

  for (const source of queries) {
    const warmDoc = parse(source);
    for (let i = 0; i < 5; i++) {
      const warmOut = await executeIncrementally({
        schema,
        document: warmDoc,
        root: { box: { a: 7, items: [{ id: 1 }, { id: 2 }] }, b: 9 },
      });
      if ('next' in warmOut) await collectPayloads(warmOut);
    }
    expect(findOperationRecipe(warmDoc, schema, null)).toBeTruthy();

    for (const timing of [
      'beforeDispatch',
      'duringSync',
      'afterSettlement',
      'betweenPulls',
    ] as const) {
      const coldFrames = await runWithTiming(parse(source), timing);
      const warmFrames = await runWithTiming(warmDoc, timing);
      expect(warmFrames).toEqual(coldFrames);

      const allErrors = coldFrames.flatMap(frame => [
        ...(frame.errors ?? []),
        ...('incremental' in frame ? (frame.incremental ?? []).flatMap(p => p.errors ?? []) : []),
        ...('completed' in frame ? (frame.completed ?? []).flatMap(c => c.errors ?? []) : []),
      ]);
      expect(allErrors.some(e => e.extensions?.code === 'OPERATION_TIMEOUT')).toBe(true);
    }
  }
});

it('suppresses merged @stream directives regardless of selection order', async () => {
  const { resolveFeatures } = await import('@gqqql/ast/internal');
  const { profileSchemaFromSDL } = await import('@gqqql/schema/internal');
  const { parseSchema } = await import('@gqqql/schema-parser');
  const schema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @stream(if: Boolean! = true, initialCount: Int = 0, label: String, tag: Tag) on FIELD
      type Query { xs: [Int] }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );

  const orderA = parse('query($on: Boolean) { xs xs @stream(if: $on, tag: "t") }');
  const orderB = parse('query($on: Boolean) { xs @stream(if: $on, tag: "t") xs }');

  for (const variables of [{ on: null }, { on: false }, { on: true }, {}]) {
    const hooksA = vi.fn((node: unknown) => node);
    const hooksB = vi.fn((node: unknown) => node);
    const resA = await executeIncrementally({
      schema,
      document: orderA,
      variables,
      validate: false,
      scalars: new Map([['Tag', { coerceLiteral: hooksA }]]),
      root: { xs: [1, 2] },
    });
    const resB = await executeIncrementally({
      schema,
      document: orderB,
      variables,
      validate: false,
      scalars: new Map([['Tag', { coerceLiteral: hooksB }]]),
      root: { xs: [1, 2] },
    });
    expect(resA).toEqual({ data: { xs: [1, 2] } });
    expect(resB).toEqual(resA);
    expect(hooksA).not.toHaveBeenCalled();
    expect(hooksB).not.toHaveBeenCalled();
  }

  const standalone = await executeIncrementally({
    schema,
    document: parse('query($on: Boolean) { xs @stream(if: $on) }'),
    variables: { on: null },
    root: { xs: [1, 2] },
  });
  expect(standalone).toMatchObject({
    data: { xs: null },
    errors: [
      {
        message: 'Expected a non-null input value.',
        path: ['xs'],
        extensions: { coordinate: 'Query.xs' },
      },
    ],
  });
});

it('aborts cursor and batch row signals before return() while keeping successful defer descendants live', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        box: Box
        rows: [Row]
        items: [Int!]
      }
      type Box {
        items: [Int!]
      }
      type Row {
        items: [Int!]
      }
    `),
  );

  let deferStreamSignal: AbortSignal | undefined;
  let deferStreamPulledAborted: boolean | undefined;
  const deferDelivery = await executeIncrementally({
    schema,
    document: parse('{ box { ... @defer { items @stream(initialCount: 0) } } }'),
    root: { box: {} },
    resolvers: {
      'Box.items': (_parent, _args, _ctx, field) => {
        deferStreamSignal = field.signal;
        let i = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (i === 0) {
                  i++;
                  deferStreamPulledAborted = deferStreamSignal?.aborted;
                  return { done: false as const, value: 1 };
                }
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      },
    },
  });
  const deferPayloads = await collectPayloads(deferDelivery);
  expect(deferStreamPulledAborted).toBe(false);
  expect(
    deferPayloads.some(p => 'incremental' in p && p.incremental?.some(i => 'items' in i)),
  ).toBe(true);

  let initialReturnSawAborted: boolean | undefined;
  const initialAbortRes = await executeIncrementally({
    schema,
    document: parse('{ items @stream(initialCount: 2) }'),
    root: {},
    resolvers: {
      'Query.items': (_parent, _args, _ctx, field) => {
        let pulled = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                pulled++;
                if (pulled === 1) return { done: false as const, value: null };
                return { done: true as const, value: undefined };
              },
              async return() {
                initialReturnSawAborted = field.signal.aborted;
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      },
    },
  });
  expect(initialAbortRes).toMatchObject({
    data: { items: null },
    errors: [{ path: ['items', 0] }],
  });
  expect(initialReturnSawAborted).toBe(true);

  let batchReturnSawAborted: boolean | undefined;
  const batchDelivery = await executeIncrementally({
    schema,
    document: parse('{ rows { items @stream(initialCount: 0) } }'),
    root: { rows: [{}] },
    batchResolvers: {
      'Row.items': (field, parents) =>
        parents.map((_parent, idx) => ({
          [Symbol.asyncIterator]() {
            let pulled = 0;
            return {
              async next() {
                const signal = field.signalAt(idx);
                if (pulled++ === 0) {
                  expect(signal.aborted).toBe(false);
                  return { done: false as const, value: null };
                }
                return { done: true as const, value: undefined };
              },
              async return() {
                batchReturnSawAborted = field.signalAt(idx).aborted;
                return { done: true as const, value: undefined };
              },
            };
          },
        })),
    },
  });
  const batchPayloads = await collectPayloads(batchDelivery);
  expect(batchPayloads.at(-1)).toMatchObject({
    completed: [{ errors: [{ path: ['rows', 0, 'items', 0] }] }],
    hasNext: false,
  });
  expect(batchReturnSawAborted).toBe(true);
});

it('contains an in-flight stream failure and closes buffered nested cursors and shared batch cursors on return', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { box: Box other: Box }
      type Box {
        items: [Item!]!
        child: Child
        reqChild: Child!
        rows: [Row]
        fail: Int!
        ok: Int
      }
      type Child {
        boom: Int
        fail: Int!
      }
      type Row {
        items: [Int]
      }
      type Item {
        id: Int
        nested: [Int]
      }
    `),
  );

  const item0 = deferredPromise<{ id: number }>();
  const boundaryDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0, label: "S") { id }
        child { ... @defer(label: "D") { boom } }
      }
    }`),
    maxFieldErrors: 1,
    root: {
      box: {
        items: [item0.promise, null],
        child: { boom: 1 },
      },
    },
  });
  if (!('next' in boundaryDelivery)) throw new Error('Expected incremental delivery');
  try {
    await boundaryDelivery.next();
    expect((await boundaryDelivery.next()).value).toMatchObject({
      incremental: [{ data: { boom: 1 } }],
      hasNext: true,
    });
    const second = boundaryDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    item0.resolve({ id: 1 });
    const frame = await second;
    expect(frame.done).toBe(false);
    expect(frame.value).toMatchObject({
      completed: [{ errors: [{ path: ['box', 'items', 1] }] }],
      hasNext: false,
    });
  } finally {
    item0.resolve({ id: 1 });
    await boundaryDelivery.return?.();
  }

  const pull0 = deferredPromise<IteratorResult<Record<string, unknown>>>();
  const blockedPull = deferredPromise<IteratorResult<Record<string, unknown>>>();
  const siblingFail = deferredPromise<number | null>();
  const keepOpen = deferredPromise<number>();
  let nestedSignal: AbortSignal | undefined;
  let nestedReturnSawAborted: boolean | undefined;
  let outerPulls = 0;

  const lookaheadDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0, label: "O") {
          id
          nested @stream(initialCount: 0, label: "N")
        }
        reqChild { ... @defer(label: "F") { fail } }
      }
      other {
        ... @defer(label: "R") { ok }
        child { ... @defer(label: "K") { boom } }
      }
    }`),
    root: {
      box: {
        items: {
          [Symbol.asyncIterator]() {
            return {
              next() {
                return outerPulls++ === 0 ? pull0.promise : blockedPull.promise;
              },
              return() {
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        },
        reqChild: { fail: () => siblingFail.promise },
      },
      other: { ok: 1, child: { boom: () => keepOpen.promise } },
    },
    resolvers: {
      'Item.nested': (_parent, _args, _ctx, field) => {
        nestedSignal = field.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                nestedReturnSawAborted = nestedSignal?.aborted;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        };
      },
    },
  });
  if (!('next' in lookaheadDelivery)) throw new Error('Expected incremental delivery');
  try {
    await lookaheadDelivery.next();
    await lookaheadDelivery.next();
    pull0.resolve({ done: false, value: { id: 1 } });
    await new Promise(resolve => setImmediate(resolve));
    expect(nestedSignal?.aborted).toBe(false);
    expect(nestedReturnSawAborted).toBeUndefined();

    siblingFail.resolve(null);
    await new Promise(resolve => setImmediate(resolve));
    expect(nestedSignal?.aborted).toBe(false);
    expect(nestedReturnSawAborted).toBeUndefined();

    await lookaheadDelivery.return!();
    expect(nestedReturnSawAborted).toBe(true);
    expect(nestedSignal?.aborted).toBe(true);
  } finally {
    pull0.resolve({ done: true, value: undefined });
    blockedPull.resolve({ done: true, value: undefined });
    siblingFail.resolve(null);
    keepOpen.resolve(1);
    await lookaheadDelivery.return?.();
  }

  const batchFail = deferredPromise<number | null>();
  const batchOther = deferredPromise<number>();
  let sharedSignal: AbortSignal | undefined;
  const returnAborted: boolean[] = [];

  const sharedDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        rows { items @stream(initialCount: 0) }
        reqChild { ... @defer(label: "F") { fail } }
      }
      other { ... @defer(label: "K") { ok } }
    }`),
    root: {
      box: { rows: [{}, {}], reqChild: { fail: () => batchFail.promise } },
      other: { ok: () => batchOther.promise },
    },
    batchResolvers: {
      'Row.items': (field, parents) => {
        sharedSignal = field.signal;
        return parents.map(() => ({
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                returnAborted.push(sharedSignal!.aborted);
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        }));
      },
    },
  });
  if (!('next' in sharedDelivery)) throw new Error('Expected incremental delivery');
  try {
    await sharedDelivery.next();
    const failedFrame = sharedDelivery.next();
    await new Promise(resolve => setImmediate(resolve));

    batchFail.resolve(null);
    await failedFrame;
    expect(returnAborted).toEqual([]);
    expect(sharedSignal?.aborted).toBe(false);

    await sharedDelivery.return!();
    expect(returnAborted).toEqual([true, true]);
    expect(sharedSignal?.aborted).toBe(true);
  } finally {
    batchFail.resolve(null);
    batchOther.resolve(1);
    await sharedDelivery.return?.();
  }
});

it('handles mapped stream source failure, self-failing buffered descendants, discarded lazy signals, and mixed batch rows', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { box: Box other: Box rows: [Row] }
      type Box {
        items: [Item!]!
        child: Child
        reqChild: Child!
        label: String
        ok: Int
      }
      type Child {
        boom: Int
        fail: Int!
      }
      type Row {
        trigger: Int!
        obj: Box
        items: [Int]
      }
      type Item {
        id: Int
        nested: [Int]
      }
    `),
  );

  const mappedItem0 = deferredPromise<{ id: number }>();
  const { MappedList } = await import('../resolver-values');
  const mappedDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0, label: "S") { id }
        child { ... @defer(label: "D") { boom } }
      }
    }`),
    maxFieldErrors: 1,
    root: {
      box: {
        items: () =>
          new MappedList([0, 1], i => {
            if (i === 0) return mappedItem0.promise;
            throw new Error('mapped-source-boom');
          }),
        child: { boom: 1 },
      },
    },
  });
  if (!('next' in mappedDelivery)) throw new Error('Expected incremental delivery');
  try {
    await mappedDelivery.next();
    expect((await mappedDelivery.next()).value).toMatchObject({
      incremental: [{ data: { boom: 1 } }],
      hasNext: true,
    });
    const framePromise = mappedDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    mappedItem0.resolve({ id: 1 });
    const frame = await framePromise;
    expect(frame.value).toMatchObject({
      incremental: [{ items: [{ id: 1 }] }],
      completed: [{ errors: [{ message: 'mapped-source-boom' }] }],
      hasNext: false,
    });
  } finally {
    mappedItem0.resolve({ id: 1 });
    await mappedDelivery.return?.();
  }

  const pull0 = deferredPromise<IteratorResult<Record<string, unknown>>>();
  const pull1 = deferredPromise<IteratorResult<Record<string, unknown>>>();
  const keepOpen = deferredPromise<number>();
  let outerClosed = false;
  let nestedClosed = false;
  let nestedSignal: AbortSignal | undefined;
  let outerPulls = 0;
  const selfFailDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0, label: "O") {
          id
          nested @stream(initialCount: 0, label: "N")
        }
      }
      other {
        ... @defer(label: "R") { ok }
        child { ... @defer(label: "K") { boom } }
      }
    }`),
    root: {
      box: {
        items: {
          [Symbol.asyncIterator]() {
            return {
              next: () => (outerPulls++ === 0 ? pull0.promise : pull1.promise),
              return() {
                outerClosed = true;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        },
      },
      other: { ok: 1, child: { boom: () => keepOpen.promise } },
    },
    resolvers: {
      'Item.nested': (_parent, _args, _ctx, field) => {
        nestedSignal = field.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                nestedClosed = true;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        };
      },
    },
  });
  if (!('next' in selfFailDelivery)) throw new Error('Expected incremental delivery');
  try {
    await selfFailDelivery.next();
    await selfFailDelivery.next();
    pull0.resolve({ done: false, value: { id: 1 } });
    await new Promise(resolve => setImmediate(resolve));
    expect(nestedClosed).toBe(false);

    pull1.reject(new Error('outer-pull-fail'));
    await new Promise(resolve => setImmediate(resolve));
    expect(outerClosed).toBe(true);
    expect(nestedClosed).toBe(true);
    expect(nestedSignal?.aborted).toBe(true);
  } finally {
    pull0.resolve({ done: true, value: undefined });
    pull1.resolve({ done: true, value: undefined });
    keepOpen.resolve(1);
    await selfFailDelivery.return?.();
  }

  let savedField: { readonly signal: AbortSignal } | undefined;
  const deferFail = deferredPromise<number | null>();
  const keepDefer = deferredPromise<number>();
  const discardedSignalDelivery = await executeIncrementally(
    {
      schema,
      document: parse(`{
      box {
        ... @defer(label: "A") { label items @stream(initialCount: 0) { id } }
        reqChild { ... @defer(label: "B") { fail } }
      }
      other { ... @defer(label: "K") { ok } }
    }`),
      root: {
        box: { items: [{ id: 1 }], reqChild: { fail: () => deferFail.promise } },
        other: { ok: () => keepDefer.promise },
      },
      resolvers: {
        'Box.label': (_parent, _args, _ctx, field) => {
          savedField = field;
          return 'ok';
        },
      },
    },
    { flushWindowMs: 50 },
  );
  if (!('next' in discardedSignalDelivery)) throw new Error('Expected incremental delivery');
  try {
    await discardedSignalDelivery.next();
    const nextFrame = discardedSignalDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    expect(savedField).toBeDefined();
    const closed = discardedSignalDelivery.return!();
    await nextFrame;
    await closed;
    expect(savedField!.signal.aborted).toBe(true);
  } finally {
    deferFail.resolve(null);
    keepDefer.resolve(1);
    await discardedSignalDelivery.return?.();
  }

  let savedBatchField: { readonly signal: AbortSignal } | undefined;
  let deferredBatchSignalAborted: boolean | undefined;
  const liveBatchDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      rows {
        obj { ... @defer { ok } }
      }
    }`),
    root: { rows: [{}, {}] },
    batchResolvers: {
      'Row.obj': (field, parents) => {
        savedBatchField = field;
        return parents.map(() => ({ ok: 1 }));
      },
    },
    resolvers: {
      'Box.ok': () => {
        deferredBatchSignalAborted = savedBatchField?.signal.aborted;
        return 1;
      },
    },
  });
  await collectPayloads(liveBatchDelivery);
  expect(deferredBatchSignalAborted).toBe(false);

  const row1Pending = deferredPromise<number[]>();
  const row1Trigger = deferredPromise<number | null>();
  let mixedSignal: AbortSignal | undefined;
  let row0SawAborted: boolean | undefined;
  const mixedPromise = executeIncrementally({
    schema,
    document: parse(`{
      rows {
        trigger
        items @stream(initialCount: 0)
      }
    }`),
    root: { rows: [{ trigger: 1 }, { trigger: () => row1Trigger.promise }] },
    batchResolvers: {
      'Row.items': field => {
        mixedSignal = field.signal;
        let pulled = 0;
        const row0Stream = {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (pulled++ === 0) {
                  row0SawAborted = mixedSignal?.aborted;
                  return { done: false as const, value: 7 };
                }
                return { done: true as const, value: undefined };
              },
            };
          },
        };
        return [row0Stream, row1Pending.promise];
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  row1Trigger.resolve(null);
  const mixedDelivery = await mixedPromise;
  expect(mixedSignal?.aborted).toBe(false);
  if (!('next' in mixedDelivery)) throw new Error('Expected incremental delivery');
  try {
    const payloads = await collectPayloads(mixedDelivery);
    expect(row0SawAborted).toBe(false);
    expect(payloads.some(p => 'incremental' in p && p.incremental?.some(i => 'items' in i))).toBe(
      true,
    );
  } finally {
    row1Trigger.resolve(null);
    row1Pending.resolve([]);
    await mixedDelivery.return?.();
  }
});

it('keeps pulling a sibling stream after a same-turn source failure, cancels mapped nested cursors, and aborts shared signal when sibling batch row is null', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { box: Box rows: [Row] }
      type Box {
        a: [Int!]!
        b: [Int!]!
        items: [Item!]!
      }
      type Row {
        items: [Int!]
      }
      type Item {
        id: Int
        nested: [Int]
      }
    `),
  );

  const aPull = deferredPromise<IteratorResult<number>>();
  const bPull1 = deferredPromise<IteratorResult<number>>();
  let bPullCount = 0;
  const sameTurnDelivery = await executeIncrementally(
    {
      schema,
      document: parse(`{
        box {
          a @stream(initialCount: 0, label: "A")
          b @stream(initialCount: 0, label: "B")
        }
      }`),
      maxFieldErrors: 1,
      root: {
        box: {
          a: {
            [Symbol.asyncIterator]() {
              return { next: () => aPull.promise };
            },
          },
          b: {
            [Symbol.asyncIterator]() {
              return {
                next() {
                  bPullCount++;
                  if (bPullCount === 1) return bPull1.promise;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          },
        },
      },
    },
    { flushWindowMs: 50 },
  );
  if (!('next' in sameTurnDelivery)) throw new Error('Expected incremental delivery');
  try {
    await sameTurnDelivery.next();
    const framePromise = sameTurnDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    bPull1.resolve({ done: false, value: 1 });
    aPull.reject(new Error('a-source-boom'));
    const frame = await framePromise;
    expect(bPullCount).toBe(2);
    expect(frame.value).toMatchObject({
      incremental: [{ id: '1', items: [1] }],
      completed: expect.arrayContaining([
        { id: '0', errors: [expect.objectContaining({ message: 'a-source-boom' })] },
      ]),
      hasNext: true,
    });
    expect((await sameTurnDelivery.next()).value).toEqual({
      completed: [{ id: '1' }],
      hasNext: false,
    });
  } finally {
    bPull1.resolve({ done: true, value: undefined });
    aPull.resolve({ done: true, value: undefined });
    await sameTurnDelivery.return?.();
  }

  const { MappedList } = await import('../resolver-values');
  const pendingItem1 = deferredPromise<{ id: number }>();
  let mappedNestedSignal: AbortSignal | undefined;
  let mappedNestedClosed = false;
  const mappedNestedDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0) {
          id
          nested @stream(initialCount: 0)
        }
      }
    }`),
    root: {
      box: {
        items: () =>
          new MappedList([0, 1, 2], i => {
            if (i === 0) return { id: 0 };
            if (i === 1) return pendingItem1.promise;
            throw new Error('mapped-third-boom');
          }),
      },
    },
    resolvers: {
      'Item.nested': (_parent, _args, _ctx, field) => {
        mappedNestedSignal = field.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                mappedNestedClosed = true;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        };
      },
    },
  });
  if (!('next' in mappedNestedDelivery)) throw new Error('Expected incremental delivery');
  try {
    await mappedNestedDelivery.next();
    const nextFrame = mappedNestedDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    expect(mappedNestedClosed).toBe(true);
    expect(mappedNestedSignal?.aborted).toBe(true);
    pendingItem1.resolve({ id: 1 });
    await nextFrame;
  } finally {
    pendingItem1.resolve({ id: 1 });
    await mappedNestedDelivery.return?.();
  }

  let nullRowSharedSignal: AbortSignal | undefined;
  let nullRowReturnSawAborted: boolean | undefined;
  const nullRowRes = await executeIncrementally({
    schema,
    document: parse('{ rows { items @stream(initialCount: 1) } }'),
    root: { rows: [{}, {}] },
    batchResolvers: {
      'Row.items': field => {
        nullRowSharedSignal = field.signal;
        return [
          null,
          {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  return { done: false as const, value: null };
                },
                async return() {
                  nullRowReturnSawAborted = nullRowSharedSignal?.aborted;
                  return { done: true as const, value: undefined };
                },
              };
            },
          },
        ];
      },
    },
  });
  expect(nullRowRes).toMatchObject({
    data: { rows: [{ items: null }, { items: null }] },
    errors: [{ path: ['rows', 1, 'items', 0] }],
  });
  expect(nullRowReturnSawAborted).toBe(true);
});

it('propagates nested list timeouts, skips doomed overflow work, aborts failed mapped and buffered item signals, and handles suffix and loader batch rows', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        xs: [[Int]]!
        box: Box
        other: Box
        rows: [Row]
      }
      type Box {
        items: [Item!]!
        ok: Int
        child: Child
      }
      type Child {
        boom: Int
      }
      type Row {
        items: [Int!]
      }
      type Item {
        id: Int
        fail: Int!
        nested: [Int!]
        label: String
      }
    `),
  );

  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const inner = {
      [Symbol.iterator]() {
        let i = 0;
        return {
          next() {
            if (i++ === 40) now = 120_000;
            return i <= 2000
              ? { done: false as const, value: i }
              : { done: true as const, value: undefined };
          },
        };
      },
    };
    const timeoutRes = await executeIncrementally({
      schema,
      document: parse('{ xs @stream(initialCount: 1) }'),
      root: { xs: [inner, [1]] },
      ...{ [operationDeadline]: 60_000 },
    });
    expect(timeoutRes).toMatchObject({
      data: null,
      errors: [
        { path: ['xs', 0], extensions: { code: 'OPERATION_TIMEOUT' } },
        { path: ['xs'], extensions: { code: 'OPERATION_TIMEOUT' } },
      ],
    });
  } finally {
    clock.mockRestore();
  }

  const { MappedList, lazy } = await import('../resolver-values');
  let deferRan = 0;
  let outerSignal: AbortSignal | undefined;
  let prefixSawAborted = false;
  const maxPendingDelivery = await executeIncrementally(
    {
      schema,
      document: parse(`{
        box {
          items @stream(initialCount: 0) {
            id
            ... @defer { label }
          }
        }
      }`),
      maxFieldErrors: 1,
      root: { box: {} },
      resolvers: {
        'Box.items': (_parent, _args, _ctx, field) => {
          outerSignal = field.signal;
          return new MappedList([0, 1], i => {
            if (i === 0) {
              return new Promise<{ id: number }>(resolve => {
                if (outerSignal!.aborted) {
                  prefixSawAborted = true;
                  resolve({ id: 0 });
                } else {
                  outerSignal!.addEventListener(
                    'abort',
                    () => {
                      prefixSawAborted = true;
                      resolve({ id: 0 });
                    },
                    { once: true },
                  );
                }
              });
            }
            throw new Error('mapped-max-pending-boom');
          });
        },
        'Item.label': () => {
          deferRan++;
          throw new Error('must-not-inline');
        },
      },
    },
    { maxPending: 1 },
  );
  const maxPendingPayloads = await collectPayloads(maxPendingDelivery);
  expect(prefixSawAborted).toBe(true);
  expect(deferRan).toBe(0);
  expect(maxPendingPayloads.at(-1)).toMatchObject({
    completed: [{ errors: [{ message: 'mapped-max-pending-boom' }] }],
    hasNext: false,
  });

  const item0Fail = deferredPromise<number | null>();
  let suffixSharedSignal: AbortSignal | undefined;
  const suffixReturnAborted: boolean[] = [];
  const suffixDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0) {
          fail
          nested @stream(initialCount: 0)
        }
      }
    }`),
    root: { box: { items: [{ fail: () => item0Fail.promise }, { fail: 1 }] } },
    batchResolvers: {
      'Item.nested': (field, parents) => {
        suffixSharedSignal = field.signal;
        return parents.map(() => ({
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                suffixReturnAborted.push(suffixSharedSignal!.aborted);
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        }));
      },
    },
  });
  if (!('next' in suffixDelivery)) throw new Error('Expected incremental delivery');
  try {
    await suffixDelivery.next();
    const nextFrame = suffixDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    item0Fail.resolve(null);
    await nextFrame;
    expect(suffixReturnAborted).toEqual([true, true]);
  } finally {
    item0Fail.resolve(null);
    await suffixDelivery.return?.();
  }

  const nullLoader = (keys: readonly number[]) => keys.map(() => null);
  let loaderSharedSignal: AbortSignal | undefined;
  let loaderReturnAborted: boolean | undefined;
  const loaderRowRes = await executeIncrementally({
    schema,
    document: parse('{ rows { items @stream(initialCount: 1) } }'),
    root: { rows: [{}, {}] },
    batchResolvers: {
      'Row.items': field => {
        loaderSharedSignal = field.signal;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  return { done: false as const, value: null };
                },
                async return() {
                  loaderReturnAborted = loaderSharedSignal?.aborted;
                  return { done: true as const, value: undefined };
                },
              };
            },
          },
          lazy(nullLoader, 1),
        ];
      },
    },
  });
  expect(loaderRowRes).toMatchObject({
    data: { rows: [{ items: null }, { items: null }] },
    errors: [{ path: ['rows', 0, 'items', 0] }],
  });
  expect(loaderReturnAborted).toBe(true);

  const bPull0 = deferredPromise<IteratorResult<Record<string, unknown>>>();
  const bPull1 = deferredPromise<IteratorResult<Record<string, unknown>>>();
  const bKeep = deferredPromise<number>();
  let bufferedItemSignal: AbortSignal | undefined;
  let bCalls = 0;
  const bufferedItemDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0) { label }
      }
      other {
        ... @defer(label: "R") { ok }
        child { ... @defer(label: "K") { boom } }
      }
    }`),
    root: {
      box: {
        items: {
          [Symbol.asyncIterator]() {
            return { next: () => (bCalls++ === 0 ? bPull0.promise : bPull1.promise) };
          },
        },
      },
      other: { ok: 1, child: { boom: () => bKeep.promise } },
    },
    resolvers: {
      'Item.label': (_parent, _args, _ctx, field) => {
        bufferedItemSignal = field.signal;
        return 'ok';
      },
    },
  });
  if (!('next' in bufferedItemDelivery)) throw new Error('Expected incremental delivery');
  try {
    await bufferedItemDelivery.next();
    await bufferedItemDelivery.next();
    bPull0.resolve({ done: false, value: {} });
    await new Promise(resolve => setImmediate(resolve));
    expect(bufferedItemSignal?.aborted).toBe(false);
    bPull1.reject(new Error('buffered-item-next-fail'));
    await new Promise(resolve => setImmediate(resolve));
    expect(bufferedItemSignal?.aborted).toBe(true);
  } finally {
    bPull0.resolve({ done: true, value: undefined });
    bPull1.resolve({ done: true, value: undefined });
    bKeep.resolve(1);
    await bufferedItemDelivery.return?.();
  }
});

it('skips inlined overflow defers on row failure, aborts a failed stream without its sibling, and aborts nested batch matrix signals', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        box: Box
        rows: [Row]
      }
      type Box {
        items: [Item!]!
        sibling: [Int]
      }
      type Row {
        matrix: [[Int!]!]
      }
      type Item {
        id: Int
        required: Int!
        label: String
      }
    `),
  );

  let overflowDeferRan = 0;
  const overflowDelivery = await executeIncrementally(
    {
      schema,
      document: parse(`{
        box {
          items @stream(initialCount: 0) {
            required
            ... @defer { label }
          }
        }
      }`),
      maxFieldErrors: 1,
      root: {
        box: {
          items: [{ required: 1 }, { required: null }],
        },
      },
      resolvers: {
        'Item.label': () => {
          overflowDeferRan++;
          throw new Error('must-not-run-overflow-defer');
        },
      },
    },
    { maxPending: 1 },
  );
  const overflowPayloads = await collectPayloads(overflowDelivery);
  expect(overflowDeferRan).toBe(0);
  expect(overflowPayloads.at(-1)).toMatchObject({
    completed: [{ errors: [{ path: ['box', 'items', 1, 'required'] }] }],
    hasNext: false,
  });

  let outerSignal: AbortSignal | undefined;
  let siblingSignal: AbortSignal | undefined;
  let siblingClosed = false;
  let prefixUnblocked = false;
  const unpulledDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0) { id }
        sibling @stream(initialCount: 0)
      }
    }`),
    root: { box: {} },
    resolvers: {
      'Box.items': (_parent, _args, _ctx, field) => {
        outerSignal = field.signal;
        const prefixPromise = new Promise<{ id: number }>(resolve => {
          if (outerSignal!.aborted) {
            prefixUnblocked = true;
            resolve({ id: 0 });
          } else {
            outerSignal!.addEventListener(
              'abort',
              () => {
                prefixUnblocked = true;
                resolve({ id: 0 });
              },
              { once: true },
            );
          }
        });
        return [prefixPromise, null];
      },
      'Box.sibling': (_parent, _args, _ctx, field) => {
        siblingSignal = field.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                siblingClosed = true;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        };
      },
    },
  });
  if (!('next' in unpulledDelivery)) throw new Error('Expected incremental delivery');
  try {
    await unpulledDelivery.next();
    const frame = await unpulledDelivery.next();
    expect(prefixUnblocked).toBe(true);
    expect(frame.value).toMatchObject({ completed: [{ id: '0' }], hasNext: true });
    expect(siblingClosed).toBe(false);
    expect(siblingSignal?.aborted).toBe(false);

    await unpulledDelivery.return!();
    expect(siblingClosed).toBe(true);
    expect(siblingSignal?.aborted).toBe(true);
  } finally {
    await unpulledDelivery.return?.();
  }

  let matrixShared: AbortSignal | undefined;
  let matrixRow0: AbortSignal | undefined;
  let matrixReturnObserved: readonly [boolean, boolean] | undefined;
  const matrixRes = await executeIncrementally({
    schema,
    document: parse('{ rows { matrix } }'),
    root: { rows: [{}, {}] },
    batchResolvers: {
      'Row.matrix': field => {
        matrixShared = field.signal;
        matrixRow0 = field.signalAt(0);
        return [
          [
            {
              [Symbol.asyncIterator]() {
                return {
                  async next() {
                    return { done: false as const, value: null };
                  },
                  async return() {
                    matrixReturnObserved = [matrixShared!.aborted, matrixRow0!.aborted];
                    return { done: true as const, value: undefined };
                  },
                };
              },
            },
          ],
          null,
        ];
      },
    },
  });
  expect(matrixRes).toMatchObject({
    data: { rows: [{ matrix: null }, { matrix: null }] },
    errors: [{ path: ['rows', 0, 'matrix', 0, 0] }],
  });
  expect(matrixReturnObserved).toEqual([true, true]);
});

it('handles overflow defer field sequence, mapped batch prefix integrity, exhausted outer batch iterator with pending inner list, and nullable matrix inner reject', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        box: Box
        rows: [Row]
        matrix: [[Int]]
      }
      type Box {
        items: [Item!]!
      }
      type Row {
        matrix: [[Int]]
      }
      type Item {
        id: Int
        required: Int!
        label: String
        nested: [Int]
      }
    `),
  );

  let labelRan = 0;
  const overflowSeqDelivery = await executeIncrementally(
    {
      schema,
      document: parse(`{
        box {
          items @stream(initialCount: 0) {
            ... @defer { required label }
          }
        }
      }`),
      maxFieldErrors: 1,
      root: { box: { items: [{ required: 1 }, { required: null }] } },
      resolvers: {
        'Item.label': () => {
          labelRan++;
          throw new Error('must-not-run-after-required-fail');
        },
      },
    },
    { maxPending: 1 },
  );
  const overflowSeqPayloads = await collectPayloads(overflowSeqDelivery);
  expect(labelRan).toBe(0);
  expect(overflowSeqPayloads.at(-1)).toMatchObject({
    completed: [{ errors: [{ path: ['box', 'items', 1, 'required'] }] }],
    hasNext: false,
  });

  const { MappedList } = await import('../resolver-values');
  const mappedClosed: number[] = [];
  const mappedBatchDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0) {
          id
          nested @stream(initialCount: 0)
        }
      }
    }`),
    root: {
      box: {
        items: () =>
          new MappedList([0, 1, 2], i => {
            if ((i as number) < 2) return { id: i };
            throw new Error('mapped-batch-boom');
          }),
      },
    },
    batchResolvers: {
      'Item.nested': (field, parents) => {
        void field.signal;
        return parents.map((_p, idx) => ({
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<number>>(() => undefined),
              return() {
                mappedClosed.push(idx);
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        }));
      },
    },
  });
  const mappedBatchPayloads = await collectPayloads(mappedBatchDelivery);
  expect(mappedBatchPayloads[1]).toMatchObject({
    incremental: [
      {
        items: [
          { id: 0, nested: [] },
          { id: 1, nested: [] },
        ],
      },
    ],
    completed: [{ errors: [{ message: 'mapped-batch-boom' }] }],
    hasNext: false,
  });
  expect(mappedClosed).toEqual([0, 1]);

  const innerListGate = deferredPromise<number[]>();
  const row1FailGate = deferredPromise<IteratorResult<number[]>>();
  let batchMatrixSignal: AbortSignal | undefined;
  let innerSawAborted: boolean | undefined;
  const row0OuterRes = executeIncrementally({
    schema,
    document: parse('{ rows { matrix } }'),
    root: { rows: [{}, {}] },
    batchResolvers: {
      'Row.matrix': field => {
        batchMatrixSignal = field.signal;
        let row0Step = 0;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  if (row0Step++ === 0) {
                    return {
                      done: false as const,
                      value: innerListGate.promise.then(vals => {
                        innerSawAborted = batchMatrixSignal!.aborted;
                        return vals;
                      }),
                    };
                  }
                  return { done: true as const, value: undefined };
                },
              };
            },
          },
          {
            [Symbol.asyncIterator]() {
              return { next: () => row1FailGate.promise };
            },
          },
        ];
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  row1FailGate.reject(new Error('row1-outer-boom'));
  await new Promise(resolve => setImmediate(resolve));
  expect(batchMatrixSignal?.aborted).toBe(false);
  innerListGate.resolve([1, 2]);
  const row0OuterResult = await row0OuterRes;
  expect(innerSawAborted).toBe(false);
  expect(row0OuterResult).toMatchObject({
    data: { rows: [{ matrix: [[1, 2]] }, { matrix: null }] },
    errors: [{ message: 'row1-outer-boom', path: ['rows', 1, 'matrix'] }],
  });

  let nullableMatrixSignal: AbortSignal | undefined;
  let nullableMatrixReturnAborted: boolean | undefined;
  const nullableMatrixRes = await executeIncrementally({
    schema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        nullableMatrixSignal = field.signal;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                next: () => Promise.reject(new Error('inner-read-boom')),
                return() {
                  nullableMatrixReturnAborted = nullableMatrixSignal!.aborted;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          },
        ];
      },
    },
  });
  expect(nullableMatrixRes).toMatchObject({
    data: { matrix: [null] },
    errors: [{ message: 'inner-read-boom', path: ['matrix', 0] }],
  });
  expect(nullableMatrixReturnAborted).toBe(true);
});

it('releases discarded nested item counts, keeps plain-array pending inner lists live, aborts post-exhaustion item failure signals, and matches cold/warm deferred clock reads', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        matrix: [[Int]]
        rows: [Row]
        items: [Int!]
        other: Int
        box: Box
      }
      type Row {
        matrix: [[Int]]
      }
      type Box {
        a: Int!
        b: Int
        c: Int
        d: Int
      }
    `),
  );

  let discardedItemSignal: AbortSignal | undefined;
  let discardedItemReturnAborted: boolean | undefined;
  let step = 0;
  const discardedItemRes = await executeIncrementally({
    schema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        discardedItemSignal = field.signal;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                next() {
                  if (step++ === 0) {
                    return Promise.resolve({
                      done: false as const,
                      value: new Promise<number>(() => undefined),
                    });
                  }
                  return Promise.reject(new Error('second-pull-boom'));
                },
                return() {
                  discardedItemReturnAborted = discardedItemSignal!.aborted;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          },
        ];
      },
    },
  });
  expect(discardedItemRes).toMatchObject({
    data: { matrix: [null] },
    errors: [{ message: 'second-pull-boom', path: ['matrix', 0] }],
  });
  expect(discardedItemReturnAborted).toBe(true);

  const pendingInner = deferredPromise<AsyncIterable<number>>();
  let batchShared: AbortSignal | undefined;
  let innerIterSawAborted: boolean | undefined;
  const plainArrayBatchPromise = executeIncrementally({
    schema,
    document: parse('{ rows { matrix } }'),
    root: { rows: [{}, {}] },
    batchResolvers: {
      'Row.matrix': field => {
        batchShared = field.signal;
        return [
          [pendingInner.promise],
          {
            [Symbol.asyncIterator]() {
              return { next: () => Promise.reject(new Error('row1-matrix-boom')) };
            },
          },
        ];
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  expect(batchShared?.aborted).toBe(false);
  pendingInner.resolve({
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        async next() {
          if (i++ === 0) {
            innerIterSawAborted = batchShared!.aborted;
            return { done: false as const, value: 9 };
          }
          return { done: true as const, value: undefined };
        },
      };
    },
  });
  const plainArrayBatchRes = await plainArrayBatchPromise;
  expect(innerIterSawAborted).toBe(false);
  expect(plainArrayBatchRes).toMatchObject({
    data: { rows: [{ matrix: [[9]] }, { matrix: null }] },
    errors: [{ message: 'row1-matrix-boom', path: ['rows', 1, 'matrix'] }],
  });

  const itemGate = deferredPromise<number>();
  const deferGate = deferredPromise<number>();
  let exhaustedSignal: AbortSignal | undefined;
  const exhaustedPromise = executeIncrementally({
    schema,
    document: parse('{ items ... @defer { other } }'),
    root: { other: () => deferGate.promise },
    resolvers: {
      'Query.items': (_parent, _args, _ctx, field) => {
        exhaustedSignal = field.signal;
        let i = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                if (i++ === 0) return { done: false as const, value: itemGate.promise };
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  expect(exhaustedSignal?.aborted).toBe(false);
  itemGate.reject(new Error('post-exhaust-reject'));
  const exhaustedDelivery = await exhaustedPromise;
  if (!('next' in exhaustedDelivery)) throw new Error('Expected incremental delivery');
  try {
    expect(exhaustedSignal?.aborted).toBe(true);
    const initial = await exhaustedDelivery.next();
    expect(initial.value).toMatchObject({
      data: { items: null },
      errors: [{ message: 'post-exhaust-reject', path: ['items', 0] }],
      hasNext: true,
    });
  } finally {
    deferGate.resolve(1);
    await exhaustedDelivery.return?.();
  }

  const paritySource = '{ box { b ... @defer { a } c ... @defer { d } } }';
  const warmDoc = parse(paritySource);
  for (let i = 0; i < 5; i++) {
    const out = await executeIncrementally({
      schema,
      document: warmDoc,
      root: { box: { a: 1, b: 2, c: 3, d: 4 } },
    });
    if ('next' in out) await collectPayloads(out);
  }
  const runAtTick = async (doc: ReturnType<typeof parse>, expireAt: number) => {
    let calls = 0;
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => (++calls >= expireAt ? 120_000 : 0));
    try {
      const out = await executeIncrementally({
        schema,
        document: doc,
        root: { box: { a: 1, b: 2, c: 3, d: 4 } },
        ...{ [operationDeadline]: 60_000 },
      });
      if (!('next' in out)) return [out];
      const frames: IncrementalPayload[] = [];
      try {
        const first = await out.next();
        if (!first.done) frames.push(first.value);
      } finally {
        await out.return?.();
      }
      return frames;
    } finally {
      clock.mockRestore();
    }
  };
  for (let tick = 1; tick <= 12; tick++) {
    const cold = await runAtTick(parse(paritySource), tick);
    const warm = await runAtTick(warmDoc, tick);
    expect(warm).toEqual(cold);
  }
});

it('preserves prefix nested object fields, aborts batch post-exhaustion failures, keeps published lazy batch signals live, aborts sync-throwing inner cursors, and handles deep invalidation', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        box: Box
        rows: [Row]
        matrix: [[Int]]
        other: Int
        fail: Int!
        node: Node
      }
      type Box {
        items: [Item!]!
      }
      type Item {
        nested: [Child]
      }
      type Child {
        id: Int
      }
      type Row {
        items: [Int!]
      }
      type Node {
        next: Node
        xs: [Int]
      }
    `),
  );

  const prefixDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        items @stream(initialCount: 0) {
          nested @stream(initialCount: 1) { id }
        }
      }
    }`),
    root: {
      box: {
        items: [{ nested: [{ id: 1 }, { id: 2 }] }, null],
      },
    },
  });
  const prefixPayloads = await collectPayloads(prefixDelivery);
  expect(prefixPayloads[1]).toMatchObject({
    incremental: [{ items: [{ nested: [{ id: 1 }] }] }],
    completed: [{ errors: [{ path: ['box', 'items', 1] }] }],
    hasNext: false,
  });

  const postExhaustItem = deferredPromise<number>();
  const postExhaustDefer = deferredPromise<number>();
  let batchPostExhaustSignal: AbortSignal | undefined;
  const batchPostExhaustPromise = executeIncrementally({
    schema,
    document: parse('{ rows { items } ... @defer { other } }'),
    root: { rows: [{}, {}], other: () => postExhaustDefer.promise },
    batchResolvers: {
      'Row.items': field => {
        batchPostExhaustSignal = field.signal;
        let i = 0;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  if (i++ === 0) return { done: false as const, value: postExhaustItem.promise };
                  return { done: true as const, value: undefined };
                },
              };
            },
          },
          null,
        ];
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  postExhaustItem.reject(new Error('batch-post-exhaust-boom'));
  const batchPostExhaustDelivery = await batchPostExhaustPromise;
  if (!('next' in batchPostExhaustDelivery)) throw new Error('Expected incremental delivery');
  try {
    expect(batchPostExhaustSignal?.aborted).toBe(true);
  } finally {
    postExhaustDefer.resolve(1);
    await batchPostExhaustDelivery.return?.();
  }

  let savedPublishedBatchField: { readonly signal: AbortSignal } | undefined;
  const keepPendingDefer = deferredPromise<number>();
  const publishedLazyDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      ... @defer(label: "A") { rows { items } }
      ... @defer(label: "B") { other }
    }`),
    root: { rows: [{}, {}], other: () => keepPendingDefer.promise },
    batchResolvers: {
      'Row.items': field => {
        savedPublishedBatchField = field;
        const makeIter = (v: number) => ({
          [Symbol.asyncIterator]() {
            let done = false;
            return {
              async next() {
                if (!done) {
                  done = true;
                  return { done: false as const, value: v };
                }
                return { done: true as const, value: undefined };
              },
            };
          },
        });
        return [makeIter(1), makeIter(2)];
      },
    },
  });
  if (!('next' in publishedLazyDelivery)) throw new Error('Expected incremental delivery');
  try {
    await publishedLazyDelivery.next();
    await publishedLazyDelivery.next();
    expect(savedPublishedBatchField?.signal.aborted).toBe(false);
  } finally {
    keepPendingDefer.resolve(1);
    await publishedLazyDelivery.return?.();
  }

  let syncThrowSignal: AbortSignal | undefined;
  let syncThrowReturnAborted: boolean | undefined;
  const syncThrowRes = await executeIncrementally({
    schema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        syncThrowSignal = field.signal;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                next() {
                  throw new Error('sync-next-throw');
                },
                return() {
                  syncThrowReturnAborted = syncThrowSignal!.aborted;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          },
        ];
      },
    },
  });
  expect(syncThrowRes).toMatchObject({
    data: { matrix: [null] },
    errors: [{ message: 'sync-next-throw', path: ['matrix', 0] }],
  });
  expect(syncThrowReturnAborted).toBe(true);

  const depth = 9000;
  let deepNode: Record<string, unknown> = { next: null, xs: [1, 2] };
  for (let i = 0; i < depth; i++) deepNode = { next: deepNode, xs: null };
  const deepDelivery = await executeIncrementally({
    schema,
    document: parse(`
      { ... @defer { fail } node { ...N } }
      fragment N on Node { next { ...N } xs @stream(initialCount: 0) }
    `),
    validate: false,
    root: { fail: null, node: deepNode },
  });
  const deepPayloads = await collectPayloads(deepDelivery);
  expect(deepPayloads.at(-1)).toMatchObject({
    completed: [{ errors: [{ path: ['fail'] }] }, {}],
    hasNext: false,
  });
});

it('preserves pending prefix child fields on row failure, aborts promised and lazy inner cursor signals, and preserves sibling 3D matrix iterators', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        box: Box
        matrix: [[Int]]
        cube: [[[Int]]]
        other: Int
      }
      type Box {
        rows: [Row!]!
      }
      type Row {
        req: Int!
        nested: [Child]
      }
      type Child {
        value: Int
      }
    `),
  );

  const pendingVal = deferredPromise<number>();
  const row1Req = deferredPromise<number | null>();
  const prefixChildDelivery = await executeIncrementally({
    schema,
    document: parse(`{
      box {
        rows @stream(initialCount: 0) {
          req
          nested @stream(initialCount: 1) { value }
        }
      }
    }`),
    root: {
      box: {
        rows: [
          { req: 1, nested: [{ value: () => pendingVal.promise }, { value: 2 }] },
          { req: () => row1Req.promise, nested: [] },
        ],
      },
    },
  });
  if (!('next' in prefixChildDelivery)) throw new Error('Expected incremental delivery');
  try {
    await prefixChildDelivery.next();
    const framePromise = prefixChildDelivery.next();
    await new Promise(resolve => setImmediate(resolve));
    row1Req.resolve(null);
    await new Promise(resolve => setImmediate(resolve));
    pendingVal.resolve(42);
    const frame = await framePromise;
    expect(frame.value).toMatchObject({
      incremental: [{ items: [{ req: 1, nested: [{ value: 42 }] }] }],
      completed: [{ errors: [{ path: ['box', 'rows', 1, 'req'] }] }],
      hasNext: false,
    });
  } finally {
    row1Req.resolve(null);
    pendingVal.resolve(42);
    await prefixChildDelivery.return?.();
  }

  let promisedInnerSignal: AbortSignal | undefined;
  let promisedInnerReturnAborted: boolean | undefined;
  const keepDeferOpen = deferredPromise<number>();
  const promisedInnerDelivery = await executeIncrementally({
    schema,
    document: parse('{ matrix ... @defer { other } }'),
    root: { other: () => keepDeferOpen.promise },
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        promisedInnerSignal = field.signal;
        return [
          Promise.resolve({
            [Symbol.asyncIterator]() {
              return {
                next() {
                  throw new Error('promised-inner-boom');
                },
                return() {
                  promisedInnerReturnAborted = promisedInnerSignal!.aborted;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          }),
        ];
      },
    },
  });
  if (!('next' in promisedInnerDelivery)) throw new Error('Expected incremental delivery');
  try {
    expect(promisedInnerReturnAborted).toBe(true);
    expect(promisedInnerSignal?.aborted).toBe(true);
  } finally {
    keepDeferOpen.resolve(1);
    await promisedInnerDelivery.return?.();
  }

  let lazyReturnAborted: boolean | undefined;
  const lazyReturnRes = await executeIncrementally({
    schema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => [
        {
          [Symbol.asyncIterator]() {
            return {
              next() {
                throw new Error('lazy-inner-boom');
              },
              return() {
                lazyReturnAborted = field.signal.aborted;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        },
      ],
    },
  });
  expect(lazyReturnRes).toMatchObject({
    data: { matrix: [null] },
    errors: [{ message: 'lazy-inner-boom', path: ['matrix', 0] }],
  });
  expect(lazyReturnAborted).toBe(true);

  const cubeRes = await executeIncrementally({
    schema,
    document: parse('{ cube }'),
    root: {},
    resolvers: {
      'Query.cube': (_parent, _args, _ctx, field) => {
        const signal = field.signal;
        const bad = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                throw new Error('bad-3d-boom');
              },
            };
          },
        };
        const good = {
          [Symbol.asyncIterator]() {
            let done = false;
            return {
              async next() {
                signal.throwIfAborted();
                if (!done) {
                  done = true;
                  return { done: false as const, value: 7 };
                }
                return { done: true as const, value: undefined };
              },
            };
          },
        };
        return [[bad, good]];
      },
    },
  });
  expect(cubeRes).toMatchObject({
    data: { cube: [[null, [7]]] },
    errors: [{ message: 'bad-3d-boom', path: ['cube', 0, 0] }],
  });
});

it('preserves earlier queued stream patches when an unrelated defer fails first', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { a: Box b: Holder }
      type Box { req: Int! }
      type Holder { nums: [Int] x: Box! }
    `),
  );

  const delivery = await executeIncrementally({
    schema,
    document: parse(
      '{ a { ... @defer { req } } b { nums @stream(initialCount: 0) x { ... @defer { req } } } }',
    ),
    root: {
      a: { req: null },
      b: {
        nums: [1],
        x: { req: null },
      },
    },
  });
  if (!('next' in delivery)) throw new Error('Expected incremental delivery');

  const frames: IncrementalPayload[] = [];
  try {
    const initial = await delivery.next();
    expect(initial.done).toBe(false);
    if (initial.done || !('pending' in initial.value) || !initial.value.pending) {
      throw new Error('Expected initial pending entries');
    }
    frames.push(initial.value);

    const pending = initial.value.pending;
    const aDefer = pending.find(item => item.path.join('.') === 'a')!;
    const numsStream = pending.find(item => item.path.join('.') === 'b.nums')!;
    const bxDefer = pending.find(item => item.path.join('.') === 'b.x')!;

    for (;;) {
      const step = await delivery.next();
      if (step.done) break;
      frames.push(step.value);
    }

    const streamPatches = frames.flatMap(frame =>
      'incremental' in frame
        ? (frame.incremental ?? []).filter(patch => patch.id === numsStream.id)
        : [],
    );
    expect(streamPatches).toEqual([{ id: numsStream.id, items: [1], subPath: [0] }]);

    const completions = frames.flatMap(frame =>
      'completed' in frame ? (frame.completed ?? []) : [],
    );
    expect(completions.map(entry => entry.id)).toEqual([aDefer.id, numsStream.id, bxDefer.id]);
  } finally {
    await delivery.return?.();
  }
});

it('aborts settled synchronous resolver signals in pruned stream suffixes immediately', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row!] }
      type Row { id: Int! label: String }
    `),
  );

  const row0Gate = deferredPromise<number>();
  const row1Gate = deferredPromise<null>();
  let row0Signal: AbortSignal | undefined;
  let row2Signal: AbortSignal | undefined;
  let row0SyncSignal: AbortSignal | undefined;

  const delivery = await executeIncrementally({
    schema,
    document: parse('{ rows @stream(initialCount: 0) { id label } }'),
    root: {
      rows: [
        { id: 0, label: 'zero' },
        { id: 1, label: 'one' },
        { id: 2, label: 'two' },
      ],
    },
    resolvers: {
      'Row.id': (parent, _args, _ctx, field) => {
        const row = parent as { id: number };
        if (row.id === 0) {
          row0Signal = field.signal;
          return row0Gate.promise;
        }
        if (row.id === 1) return row1Gate.promise;
        return 2;
      },
      'Row.label': (parent, _args, _ctx, field) => {
        const row = parent as { id: number; label: string };
        if (row.id === 0) row0SyncSignal = field.signal;
        if (row.id === 2) row2Signal = field.signal;
        return row.label;
      },
    },
  });
  if (!('next' in delivery)) throw new Error('Expected incremental delivery');

  try {
    const initial = await delivery.next();
    expect(initial.done).toBe(false);

    const batchPromise = delivery.next();
    await new Promise(resolve => setImmediate(resolve));
    expect(row0Signal?.aborted).toBe(false);
    expect(row0SyncSignal?.aborted).toBe(false);
    expect(row2Signal?.aborted).toBe(false);

    row1Gate.resolve(null);
    await new Promise(resolve => setImmediate(resolve));
    expect(row2Signal?.aborted).toBe(true);
    expect(row0Signal?.aborted).toBe(false);
    expect(row0SyncSignal?.aborted).toBe(false);

    row0Gate.resolve(0);
    const batch = await batchPromise;
    expect(batch.done).toBe(false);
    expect(batch.value).toMatchObject({
      incremental: [{ items: [{ id: 0, label: 'zero' }] }],
      completed: [{ errors: [{ path: ['rows', 1, 'id'] }] }],
      hasNext: false,
    });
  } finally {
    row0Gate.resolve(0);
    row1Gate.resolve(null);
    await delivery.return?.();
  }
});

it('aborts nested list resolver signals across lazy loaders, discarded slots, trailing nulls, and deep nesting', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        matrix: [[Int]]
        strictCube: [[[Int!]!]]
        other: Int
      }
    `),
  );

  let lazySignal: AbortSignal | undefined;
  let lazyReturnAborted: boolean | undefined;
  const innerLoader = createLoader({
    batch: (keys: readonly number[]) =>
      keys.map(() => ({
        [Symbol.asyncIterator]() {
          return {
            next() {
              throw new Error('lazy-sync-boom');
            },
            return() {
              lazyReturnAborted = lazySignal!.aborted;
              return Promise.resolve({ done: true as const, value: undefined });
            },
          };
        },
      })),
  });

  const lazyRes = await executeIncrementally({
    schema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        lazySignal = field.signal;
        return [innerLoader.load(0)];
      },
    },
  });
  expect(lazyRes).toMatchObject({
    data: { matrix: [null] },
    errors: [{ message: 'lazy-sync-boom', path: ['matrix', 0] }],
  });
  expect(lazyReturnAborted).toBe(true);

  const badAGate = deferredPromise<IteratorResult<number>>();
  const badBGate = deferredPromise<IteratorResult<number>>();
  const loaderGate = deferredPromise<unknown[]>();
  const discardLoader = createLoader({
    batch: () => loaderGate.promise,
  });

  let cubeSignal: AbortSignal | undefined;
  let badBReturnAborted: boolean | undefined;
  const cubePromise = executeIncrementally({
    schema,
    document: parse('{ strictCube }'),
    root: {},
    resolvers: {
      'Query.strictCube': (_parent, _args, _ctx, field) => {
        cubeSignal = field.signal;
        const badA = {
          [Symbol.asyncIterator]() {
            return {
              next: () => badAGate.promise,
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        const badB = {
          [Symbol.asyncIterator]() {
            return {
              next: () => badBGate.promise,
              return: () => {
                badBReturnAborted = cubeSignal!.aborted;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        };
        return [[badA, discardLoader.load(0)], [badB]];
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  badAGate.reject(new Error('badA-boom'));
  await new Promise(resolve => setImmediate(resolve));
  loaderGate.resolve([[1]]);
  await new Promise(resolve => setImmediate(resolve));
  badBGate.reject(new Error('badB-boom'));

  const cubeRes = await cubePromise;
  expect(cubeRes).toMatchObject({
    data: { strictCube: [null, null] },
    errors: [
      { message: 'badA-boom', path: ['strictCube', 0, 0] },
      { message: 'badB-boom', path: ['strictCube', 1, 0] },
    ],
  });
  expect(badBReturnAborted).toBe(true);

  let trailingNullSignal: AbortSignal | undefined;
  const keepDeferOpen = deferredPromise<number>();
  const trailingNullDelivery = await executeIncrementally({
    schema,
    document: parse('{ matrix ... @defer { other } }'),
    root: { other: () => keepDeferOpen.promise },
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        trailingNullSignal = field.signal;
        return [
          {
            [Symbol.asyncIterator]() {
              return {
                next() {
                  throw new Error('trailing-null-boom');
                },
                return() {
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          },
          null,
        ];
      },
    },
  });
  if (!('next' in trailingNullDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await trailingNullDelivery.next();
    expect(initial.done).toBe(false);
    expect(trailingNullSignal?.aborted).toBe(true);
  } finally {
    keepDeferOpen.resolve(1);
    await trailingNullDelivery.return?.();
  }

  let deepType = 'Int';
  let deepValue: unknown = 1;
  for (let i = 0; i < 64; i++) {
    deepType = `[${deepType}]`;
    deepValue = [deepValue, null];
  }
  const deepSchema = buildTestSchema(`type Query { deep: ${deepType} }`);
  const deepRes = await execute({
    schema: deepSchema,
    document: parse('{ deep }'),
    root: { deep: deepValue },
  });
  expect(deepRes).toEqual({ data: { deep: deepValue } });
});

it('aborts all doomed sibling nested cursors before return() and aborts lazy batch signal on doomed prefix stream', async () => {
  const cubeSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { cube: [[[Int]!]] }
    `),
  );

  const aGate = deferredPromise<IteratorResult<number>>();
  const bGate = deferredPromise<IteratorResult<number>>();
  const cGate = deferredPromise<IteratorResult<number>>();
  let cubeSignal: AbortSignal | undefined;
  const returnAborted: boolean[] = [];

  const makeIter = (gate: ReturnType<typeof deferredPromise<IteratorResult<number>>>) => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => gate.promise,
        return: () => {
          returnAborted.push(cubeSignal!.aborted);
          return Promise.resolve({ done: true as const, value: undefined });
        },
      };
    },
  });

  const cubePromise = executeIncrementally({
    schema: cubeSchema,
    document: parse('{ cube }'),
    root: {},
    resolvers: {
      'Query.cube': (_parent, _args, _ctx, field) => {
        cubeSignal = field.signal;
        return [[makeIter(aGate), makeIter(bGate), makeIter(cGate)]];
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  cGate.reject(new Error('c-boom'));

  const cubeRes = await cubePromise;
  expect(cubeRes).toMatchObject({
    data: { cube: [null] },
    errors: [{ message: 'c-boom', path: ['cube', 0, 2] }],
  });
  expect(returnAborted).toEqual([true, true, true]);

  const batchSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row!] }
      type Row { id: Int! vals: [Int] }
    `),
  );

  let lazySharedReturnAborted: boolean | undefined;
  const rowsSource: unknown[] = [{ id: 0 }, { id: 1 }];
  Object.defineProperty(rowsSource, 2, {
    enumerable: true,
    get() {
      throw new Error('row2-boom');
    },
  });

  const delivery = await executeIncrementally({
    schema: batchSchema,
    document: parse('{ rows @stream(initialCount: 0) { id vals @stream(initialCount: 0) } }'),
    root: { rows: rowsSource },
    batchResolvers: {
      'Row.vals': (field, parents) =>
        parents.map((_parent, index) => {
          if (index === 0) return null;
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise<IteratorResult<number>>(() => {}),
                return: () => {
                  lazySharedReturnAborted = field.signal.aborted;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          };
        }),
    },
  });
  if (!('next' in delivery)) throw new Error('Expected incremental delivery');

  try {
    const frames = await collectPayloads(delivery);
    expect(lazySharedReturnAborted).toBe(true);
    expect(frames.length).toBeGreaterThanOrEqual(2);
  } finally {
    await delivery.return?.();
  }
});

it('starts queued work when a failed stream frees its slot beside streams that stay pending', async () => {
  const siblingFields = Array.from({ length: 63 }, (_, i) => `s${i}: [Int]`).join(' ');
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { group: Group other: Other }
      type Group { ${siblingFields} failing: [Row!]! }
      type Other { indep: [Int] }
      type Row { id: Int! }
    `),
  );

  const selection = Array.from({ length: 63 }, (_, i) => `s${i} @stream(initialCount: 0)`).join(
    ' ',
  );
  const row0Gate = deferredPromise<number>();
  const row1Gate = deferredPromise<null>();
  let closedSiblings = 0;
  let indepPulled = 0;
  const indepGate = deferredPromise<IteratorResult<number>>();

  const groupRoot: Record<string, unknown> = {
    failing: [{ id: () => row0Gate.promise }, { id: () => row1Gate.promise }],
  };
  for (let i = 0; i < 63; i++) {
    groupRoot[`s${i}`] = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<number>>(() => {}),
          return: () => {
            closedSiblings++;
            return Promise.resolve({ done: true as const, value: undefined });
          },
        };
      },
    };
  }

  const delivery = await executeIncrementally({
    schema,
    document: parse(
      `{ group { ${selection} failing @stream(initialCount: 0) { id } } other { indep @stream(initialCount: 0) } }`,
    ),
    root: {
      group: groupRoot,
      other: {
        indep: {
          [Symbol.asyncIterator]() {
            let yielded = false;
            return {
              next: () => {
                indepPulled++;
                if (!yielded) {
                  yielded = true;
                  return indepGate.promise;
                }
                return Promise.resolve({ done: true as const, value: undefined });
              },
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        },
      },
    },
  });
  if (!('next' in delivery)) throw new Error('Expected incremental delivery');

  try {
    const initial = await delivery.next();
    expect(initial.done).toBe(false);

    const nextPromise = delivery.next();
    await new Promise(resolve => setImmediate(resolve));
    expect(closedSiblings).toBe(0);
    expect(indepPulled).toBe(0);

    row1Gate.resolve(null);
    row0Gate.resolve(1);
    expect((await nextPromise).value).toMatchObject({
      incremental: [{ items: [{ id: 1 }] }],
      completed: [{ errors: [{ path: ['group', 'failing', 1, 'id'] }] }],
      hasNext: true,
    });
    expect(closedSiblings).toBe(0);

    indepGate.resolve({ done: false, value: 42 });
    const indepFrame = await delivery.next();
    expect(indepPulled).toBeGreaterThan(0);
    expect(indepFrame.done).toBe(false);
    expect(indepFrame.value).toMatchObject({
      incremental: [{ items: [42] }],
      hasNext: true,
    });

    await delivery.return!();
    expect(closedSiblings).toBe(63);
  } finally {
    row0Gate.resolve(1);
    row1Gate.resolve(null);
    indepGate.resolve({ done: true, value: undefined });
    await delivery.return?.();
  }
});

it('handles custom array iterators, deadline queued stream patches, and eager batch [iterator, null] signals', async () => {
  const customIterSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { matrix: [[Int]] }
    `),
  );

  const customIterRes = await executeIncrementally({
    schema: customIterSchema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        const signal = field.signal;
        const first = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                throw new Error('first-boom');
              },
            };
          },
        };
        const second = {
          [Symbol.asyncIterator]() {
            let done = false;
            return {
              async next() {
                signal.throwIfAborted();
                if (!done) {
                  done = true;
                  return { done: false as const, value: 7 };
                }
                return { done: true as const, value: undefined };
              },
            };
          },
        };
        const arr: unknown[] = [first];
        Object.defineProperty(arr, Symbol.iterator, {
          value: () => [first, second][Symbol.iterator](),
        });
        return arr;
      },
    },
  });
  expect(customIterRes).toMatchObject({
    data: { matrix: [null, [7]] },
    errors: [{ message: 'first-boom', path: ['matrix', 0] }],
  });

  const deadlineSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { progress: Progress box: Box }
      type Progress { ready: Int }
      type Box { nums: [Int] x: Inner! }
      type Inner { req: Int! }
    `),
  );

  const readyGate = deferredPromise<number>();
  const numGate = deferredPromise<IteratorResult<number>>();
  const reqGate = deferredPromise<null>();
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const delivery = await executeIncrementally({
      schema: deadlineSchema,
      document: parse(
        '{ progress { ... @defer { ready } } box { nums @stream(initialCount: 0) x { ... @defer { req } } } }',
      ),
      root: {
        progress: { ready: () => readyGate.promise },
        box: {
          nums: {
            [Symbol.asyncIterator]() {
              let sent = false;
              return {
                next: () => {
                  if (!sent) {
                    sent = true;
                    return numGate.promise;
                  }
                  return new Promise<IteratorResult<number>>(() => {});
                },
                return: () => Promise.resolve({ done: true as const, value: undefined }),
              };
            },
          },
          x: { req: () => reqGate.promise },
        },
      },
      ...{ [operationDeadline]: 1000 },
    });
    if (!('next' in delivery)) throw new Error('Expected incremental delivery');
    try {
      const initial = await delivery.next();
      expect(initial.done).toBe(false);

      const readyPromise = delivery.next();
      readyGate.resolve(1);
      const readyFrame = await readyPromise;
      expect(readyFrame.done).toBe(false);

      numGate.resolve({ done: false, value: 42 });
      await new Promise(resolve => setImmediate(resolve));
      reqGate.resolve(null);
      await new Promise(resolve => setImmediate(resolve));

      now = 5000;
      const timedOutFrame = await delivery.next();
      expect(timedOutFrame.done).toBe(false);
      expect(timedOutFrame.value).toMatchObject({
        incremental: [{ items: [42], subPath: [0] }],
        hasNext: false,
      });
    } finally {
      readyGate.resolve(1);
      numGate.resolve({ done: true, value: undefined });
      reqGate.resolve(null);
      await delivery.return?.();
    }
  } finally {
    clock.mockRestore();
  }

  const batchSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row] keep: Int }
      type Row { values: [Int!] }
    `),
  );

  const keepGate = deferredPromise<number>();
  let eagerSharedSignal: AbortSignal | undefined;
  const batchDelivery = await executeIncrementally({
    schema: batchSchema,
    document: parse('{ rows { values @stream(initialCount: 1) } ... @defer { keep } }'),
    root: {
      rows: [{ id: 0 }, { id: 1 }],
      keep: () => keepGate.promise,
    },
    batchResolvers: {
      'Row.values': field => {
        eagerSharedSignal = field.signal;
        const badIter = {
          [Symbol.iterator]() {
            return {
              next: () => ({ done: false as const, value: null }),
              return: () => ({ done: true as const, value: undefined }),
            };
          },
        };
        return [badIter, null];
      },
    },
  });
  if (!('next' in batchDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await batchDelivery.next();
    expect(initial.done).toBe(false);
    expect(eagerSharedSignal?.aborted).toBe(true);
  } finally {
    keepGate.resolve(1);
    await batchDelivery.return?.();
  }
});

it('handles growing arrays, keeps completed batch signals live on unrelated failures, and aborts shared signal when last surviving cursor exhausts', async () => {
  const growSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { matrix: [[Int]] }
    `),
  );

  const growRes = await executeIncrementally({
    schema: growSchema,
    document: parse('{ matrix }'),
    root: {},
    resolvers: {
      'Query.matrix': (_parent, _args, _ctx, field) => {
        const signal = field.signal;
        const first = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                throw new Error('grow-first-boom');
              },
            };
          },
        };
        const second = {
          [Symbol.asyncIterator]() {
            let done = false;
            return {
              async next() {
                signal.throwIfAborted();
                if (!done) {
                  done = true;
                  return { done: false as const, value: 7 };
                }
                return { done: true as const, value: undefined };
              },
            };
          },
        };
        const arr: unknown[] = new Array(1);
        Object.defineProperty(arr, 0, {
          enumerable: true,
          configurable: true,
          get() {
            if (arr.length === 1) arr.push(second);
            return first;
          },
        });
        return arr;
      },
    },
  });
  expect(growRes).toMatchObject({
    data: { matrix: [null, [7]] },
    errors: [{ message: 'grow-first-boom', path: ['matrix', 0] }],
  });

  const unrelatedSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row] keep: Int }
      type Row { values: [Int] bad: Int }
    `),
  );

  const keepUnrelatedGate = deferredPromise<number>();
  let completedBatchSignal: AbortSignal | undefined;
  let seenAbortedInSecondBad: boolean | undefined;
  let badCalls = 0;
  const unrelatedDelivery = await executeIncrementally({
    schema: unrelatedSchema,
    document: parse('{ rows { values @stream(initialCount: 1) bad } ... @defer { keep } }'),
    root: { rows: [{ id: 0 }, { id: 1 }], keep: () => keepUnrelatedGate.promise },
    batchResolvers: {
      'Row.values': field => {
        completedBatchSignal = field.signal;
        return [[1], [2]];
      },
    },
    resolvers: {
      'Row.bad': () => {
        if (badCalls++ === 0) throw new Error('bad-0');
        seenAbortedInSecondBad = completedBatchSignal!.aborted;
        return 1;
      },
    },
  });
  if (!('next' in unrelatedDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await unrelatedDelivery.next();
    expect(initial.done).toBe(false);
    expect(initial.value).toMatchObject({
      data: {
        rows: [
          { values: [1], bad: null },
          { values: [2], bad: 1 },
        ],
      },
    });
    expect(seenAbortedInSecondBad).toBe(false);
    expect(completedBatchSignal?.aborted).toBe(false);
  } finally {
    keepUnrelatedGate.resolve(1);
    await unrelatedDelivery.return?.();
  }

  const exhaustSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row] keep: Int }
      type Row { values: [Int] }
    `),
  );

  const keepGate = deferredPromise<number>();
  const iter1Gate = deferredPromise<IteratorResult<number>>();
  let exhaustSharedSignal: AbortSignal | undefined;
  const exhaustDeliveryPromise = executeIncrementally({
    schema: exhaustSchema,
    document: parse('{ rows { values } ... @defer { keep } }'),
    root: {
      rows: [{ id: 0 }, { id: 1 }],
      keep: () => keepGate.promise,
    },
    batchResolvers: {
      'Row.values': field => {
        exhaustSharedSignal = field.signal;
        const first = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                throw new Error('iter0-boom');
              },
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        const second = {
          [Symbol.asyncIterator]() {
            return {
              next: () => iter1Gate.promise,
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        return [first, second];
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  expect(exhaustSharedSignal?.aborted).toBe(false);

  iter1Gate.resolve({ done: true, value: undefined });
  const exhaustDelivery = await exhaustDeliveryPromise;
  if (!('next' in exhaustDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await exhaustDelivery.next();
    expect(initial.done).toBe(false);
    expect(exhaustSharedSignal?.aborted).toBe(true);
  } finally {
    keepGate.resolve(1);
    await exhaustDelivery.return?.();
  }

  const matrixBatchSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row] keep: Int }
      type Row { matrix: [[Int]] }
    `),
  );

  const keepMatrixGate = deferredPromise<number>();
  const goodMatrixGate = deferredPromise<IteratorResult<number>>();
  let matrixBatchSignal: AbortSignal | undefined;
  let matrixRow0Signal: AbortSignal | undefined;
  const matrixDeliveryPromise = executeIncrementally({
    schema: matrixBatchSchema,
    document: parse('{ rows { matrix } ... @defer { keep } }'),
    root: {
      rows: [{ id: 0 }, { id: 1 }],
      keep: () => keepMatrixGate.promise,
    },
    batchResolvers: {
      'Row.matrix': field => {
        matrixBatchSignal = field.signal;
        matrixRow0Signal = field.signalAt(0);
        const bad = {
          [Symbol.asyncIterator]() {
            return {
              next() {
                throw new Error('matrix-bad-boom');
              },
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        const good = {
          [Symbol.asyncIterator]() {
            return {
              next: () => goodMatrixGate.promise,
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        return [[bad, good], null];
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  expect(matrixBatchSignal?.aborted).toBe(false);
  expect(matrixRow0Signal?.aborted).toBe(false);

  goodMatrixGate.resolve({ done: true, value: undefined });
  const matrixDelivery = await matrixDeliveryPromise;
  if (!('next' in matrixDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await matrixDelivery.next();
    expect(initial.done).toBe(false);
    expect(matrixBatchSignal?.aborted).toBe(true);
    expect(matrixRow0Signal?.aborted).toBe(true);
  } finally {
    keepMatrixGate.resolve(1);
    await matrixDelivery.return?.();
  }

  const joinSchema = buildTestSchema(`
    type Query { a: Leaf b: Outer keep: Int }
    type Outer { child: Leaf }
    type Leaf { value: Int fail: Int! }
  `);
  const aFail = deferredPromise<number>();
  const bFail = deferredPromise<number>();
  const keepLoader = deferredPromise<number>();
  const loaderGate = deferredPromise<number[]>();
  let loaderSignal: AbortSignal | undefined;
  const cachedLoader = createLoader({
    cache: true,
    batch: (_keys: readonly string[], _ctx: unknown, signal: AbortSignal) => {
      loaderSignal = signal;
      return loaderGate.promise;
    },
  });
  const joinPromise = execute({
    schema: joinSchema,
    document: parse('{ a { value fail } b { child { value fail } } keep }'),
    root: {
      a: { value: () => cachedLoader.load('k'), fail: () => aFail.promise },
      b: { child: { value: () => cachedLoader.load('k'), fail: () => bFail.promise } },
      keep: () => keepLoader.promise,
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  expect(loaderSignal?.aborted).toBe(false);
  aFail.reject(new Error('a-fail'));
  await new Promise(resolve => setImmediate(resolve));
  expect(loaderSignal?.aborted).toBe(false);
  bFail.reject(new Error('b-fail'));
  await new Promise(resolve => setImmediate(resolve));
  expect(loaderSignal?.aborted).toBe(true);

  keepLoader.resolve(1);
  loaderGate.resolve([1]);
  const joinRes = await joinPromise;
  expect(joinRes).toMatchObject({
    data: { a: null, b: { child: null }, keep: 1 },
  });
});

it('aborts shared batch signals across nested list promises, pruned pending lists, and preserves deadlineExceeded reason', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { rows: [Row] matrix: [[Int]] keep: Int }
      type Row { matrix: [[Int]] bad: Int! }
    `),
  );

  const keep1 = deferredPromise<number>();
  const row0IterGate = deferredPromise<IteratorResult<number>>();
  const row1PromiseGate = deferredPromise<null>();
  let crossRowSharedSignal: AbortSignal | undefined;
  const crossRowPromise = executeIncrementally({
    schema,
    document: parse('{ rows { matrix } ... @defer { keep } }'),
    root: {
      rows: [{ id: 0 }, { id: 1 }],
      keep: () => keep1.promise,
    },
    batchResolvers: {
      'Row.matrix': field => {
        crossRowSharedSignal = field.signal;
        const iter = {
          [Symbol.asyncIterator]() {
            return {
              next: () => row0IterGate.promise,
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        return [[iter], [row1PromiseGate.promise]];
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  row0IterGate.reject(new Error('row0-boom'));
  await new Promise(resolve => setImmediate(resolve));
  expect(crossRowSharedSignal?.aborted).toBe(false);

  row1PromiseGate.resolve(null);
  const crossRowDelivery = await crossRowPromise;
  if (!('next' in crossRowDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await crossRowDelivery.next();
    expect(initial.done).toBe(false);
    expect(crossRowSharedSignal?.aborted).toBe(true);
  } finally {
    keep1.resolve(1);
    await crossRowDelivery.return?.();
  }

  const keep2 = deferredPromise<number>();
  const pendingA = deferredPromise<number[]>();
  const pendingB = deferredPromise<number[]>();
  const bad0 = deferredPromise<number>();
  const bad1 = deferredPromise<number>();
  let prunedSharedSignal: AbortSignal | undefined;
  let prunedRow0Signal: AbortSignal | undefined;
  const prunedPromise = executeIncrementally({
    schema,
    document: parse('{ rows { matrix bad } ... @defer { keep } }'),
    root: {
      rows: [{ id: 0 }, { id: 1 }],
      keep: () => keep2.promise,
    },
    batchResolvers: {
      'Row.matrix': field => {
        prunedSharedSignal = field.signal;
        prunedRow0Signal = field.signalAt(0);
        return [[pendingA.promise], [pendingB.promise]];
      },
    },
    resolvers: {
      'Row.bad': parent => ((parent as { id: number }).id === 0 ? bad0.promise : bad1.promise),
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  bad0.reject(new Error('bad-0'));
  await new Promise(resolve => setImmediate(resolve));
  expect(prunedRow0Signal?.aborted).toBe(true);
  expect(prunedSharedSignal?.aborted).toBe(false);

  bad1.reject(new Error('bad-1'));
  const prunedDelivery = await prunedPromise;
  if (!('next' in prunedDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await prunedDelivery.next();
    expect(initial.done).toBe(false);
    expect(prunedSharedSignal?.aborted).toBe(true);
  } finally {
    keep2.resolve(1);
    pendingA.resolve([1]);
    pendingB.resolve([2]);
    await prunedDelivery.return?.();
  }

  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const iterGate = deferredPromise<IteratorResult<number>>();
    const pendingList = deferredPromise<number[]>();
    let timedSignal: AbortSignal | undefined;
    const timedPromise = executeIncrementally({
      schema,
      document: parse('{ matrix }'),
      root: {},
      resolvers: {
        'Query.matrix': (_parent, _args, _ctx, field) => {
          timedSignal = field.signal;
          const iter = {
            [Symbol.asyncIterator]() {
              return {
                next: () => iterGate.promise,
                return: () => Promise.resolve({ done: true as const, value: undefined }),
              };
            },
          };
          return [iter, pendingList.promise];
        },
      },
      ...{ [operationDeadline]: 1000 },
    });

    await new Promise(resolve => setImmediate(resolve));
    iterGate.reject(new Error('iter-boom'));
    await new Promise(resolve => setImmediate(resolve));
    expect(timedSignal?.aborted).toBe(false);

    now = 5000;
    pendingList.resolve([1]);
    await timedPromise;
    expect(timedSignal?.aborted).toBe(true);
    expect(timedSignal?.reason).toBe(deadlineExceeded);
  } finally {
    clock.mockRestore();
  }

  const keep3 = deferredPromise<number>();
  const row0LazyIterGate = deferredPromise<IteratorResult<number>>();
  const row1LoaderGate = deferredPromise<unknown[]>();
  const topListLoader = createLoader({
    batch: () => row1LoaderGate.promise,
  });
  let mixedLoaderSharedSignal: AbortSignal | undefined;
  const mixedLoaderPromise = executeIncrementally({
    schema,
    document: parse('{ rows { matrix } ... @defer { keep } }'),
    root: {
      rows: [{ id: 0 }, { id: 1 }],
      keep: () => keep3.promise,
    },
    batchResolvers: {
      'Row.matrix': field => {
        mixedLoaderSharedSignal = field.signal;
        const iter = {
          [Symbol.asyncIterator]() {
            return {
              next: () => row0LazyIterGate.promise,
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            };
          },
        };
        return [[iter], topListLoader.load(0)];
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  row0LazyIterGate.reject(new Error('row0-loader-boom'));
  await new Promise(resolve => setImmediate(resolve));
  expect(mixedLoaderSharedSignal?.aborted).toBe(false);

  row1LoaderGate.resolve([null]);
  const mixedLoaderDelivery = await mixedLoaderPromise;
  if (!('next' in mixedLoaderDelivery)) throw new Error('Expected incremental delivery');
  try {
    const initial = await mixedLoaderDelivery.next();
    expect(initial.done).toBe(false);
    expect(mixedLoaderSharedSignal?.aborted).toBe(true);
  } finally {
    keep3.resolve(1);
    await mixedLoaderDelivery.return?.();
  }
});

it('preserves OPERATION_TIMEOUT when a timeout signal listener aborts the caller and propagates deadlineExceeded to detached streams', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        a: Int
        b: Int
        c: Int
        items: [Int]
      }
    `),
  );

  const caller = new AbortController();
  const pendingA = deferredPromise<number>();
  const pendingC = deferredPromise<number>();
  let siblingReason: unknown;
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const resultPromise = execute({
      schema,
      document: parse('{ a c b }'),
      signal: caller.signal,
      resolvers: {
        'Query.a': (_parent, _args, _ctx, field) => {
          field.signal.addEventListener(
            'abort',
            () => {
              caller.abort();
            },
            { once: true },
          );
          return pendingA.promise;
        },
        'Query.c': (_parent, _args, _ctx, field) => {
          field.signal.addEventListener(
            'abort',
            () => {
              siblingReason = field.signal.reason;
            },
            { once: true },
          );
          return pendingC.promise;
        },
        'Query.b': () => {
          now = 200;
          return 1;
        },
      },
      ...{ [operationDeadline]: 100 },
    });

    const result = await resultPromise;
    expect(siblingReason).toBe(deadlineExceeded);
    expect(result.errors?.some(error => error.extensions?.code === 'OPERATION_TIMEOUT')).toBe(true);
    expect(
      result.errors?.some(
        error =>
          error.extensions?.code === 'OPERATION_TIMEOUT' &&
          JSON.stringify(error.path) === JSON.stringify(['a']),
      ),
    ).toBe(true);
    expect(
      result.errors?.some(
        error =>
          error.extensions?.code === 'OPERATION_TIMEOUT' &&
          JSON.stringify(error.path) === JSON.stringify(['c']),
      ),
    ).toBe(true);
  } finally {
    pendingA.resolve(1);
    pendingC.resolve(1);
    clock.mockRestore();
  }

  let streamSignal: AbortSignal | undefined;
  let returnSawReason: unknown;
  let lazyReturnSawReason: unknown;
  const pendingNext = deferredPromise<IteratorResult<number>>();
  let streamNow = 0;
  const streamClock = vi.spyOn(performance, 'now').mockImplementation(() => streamNow);
  try {
    const delivery = await executeIncrementally({
      schema,
      document: parse('{ items @stream(initialCount: 0) }'),
      resolvers: {
        'Query.items': (_parent, _args, _ctx, field) => {
          streamSignal = field.signal;
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => {
                  streamNow = 200;
                  return pendingNext.promise;
                },
                return: () => {
                  returnSawReason = streamSignal?.reason;
                  return Promise.resolve({ done: true as const, value: undefined });
                },
              };
            },
          };
        },
      },
      ...{ [operationDeadline]: 100 },
    });
    if (!('next' in delivery)) throw new Error('Expected incremental delivery');
    const payloads = await collectPayloads(delivery);
    expect(payloads.at(-1)).toMatchObject({
      completed: [{ errors: [{ path: ['items', 0], extensions: { code: 'OPERATION_TIMEOUT' } }] }],
      hasNext: false,
    });
    expect(returnSawReason).toBe(deadlineExceeded);

    streamNow = 0;
    const lazyDelivery = await executeIncrementally({
      schema,
      document: parse('{ items @stream(initialCount: 0) }'),
      resolvers: {
        'Query.items': (_parent, _args, _ctx, field) => ({
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                streamNow = 200;
                return new Promise<IteratorResult<number>>(() => undefined);
              },
              return: () => {
                lazyReturnSawReason = field.signal.reason;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            };
          },
        }),
      },
      ...{ [operationDeadline]: 100 },
    });
    if (!('next' in lazyDelivery)) throw new Error('Expected incremental delivery');
    const lazyPayloads = await collectPayloads(lazyDelivery);
    expect(lazyPayloads.at(-1)).toMatchObject({
      completed: [{ errors: [{ path: ['items', 0], extensions: { code: 'OPERATION_TIMEOUT' } }] }],
      hasNext: false,
    });
    expect(lazyReturnSawReason).toBe(deadlineExceeded);
  } finally {
    pendingNext.resolve({ done: true, value: undefined });
    streamClock.mockRestore();
  }
});
