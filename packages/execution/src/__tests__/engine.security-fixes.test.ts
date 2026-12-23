import { expect, it, vi } from 'vitest';
import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import {
  createLoader,
  execute,
  executeIncrementally,
  fieldFailure,
  subscribe,
  type IncrementalPayload,
} from '../index';
import { operationDeadline } from '../internal';

function deferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function collectPayloads(
  stream: AsyncIterableIterator<IncrementalPayload>,
): Promise<IncrementalPayload[]> {
  const payloads: IncrementalPayload[] = [];
  for await (const payload of stream) payloads.push(payload);
  return payloads;
}

it('F60: resolves async-iterable non-null element failure without hanging across execute and incremental modes', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        nn: [Boolean!]
        req: [Boolean!]!
        ints: [Int!]
        colors: [Color!]
      }
      enum Color { RED BLUE }
    `),
  );

  for (const [field, items] of [
    ['nn', [true, null, false]],
    ['req', [true, null, false]],
    ['ints', [1, 'bad', 3]],
    ['colors', ['RED', 'INVALID', 'BLUE']],
  ] as const) {
    let pulls = 0;
    const closed = vi.fn();
    const makeAsync = () => ({
      async *[Symbol.asyncIterator]() {
        try {
          for (const item of items) {
            pulls++;
            yield item;
          }
        } finally {
          closed();
        }
      },
    });

    const result = await execute({
      schema,
      document: parse(`{ ${field} }`),
      root: { [field]: makeAsync() },
    });
    expect(result).toMatchObject({
      data: field === 'req' ? null : { [field]: null },
      errors: [{ path: [field, 1] }],
    });
    expect(pulls).toBe(2);
    expect(closed).toHaveBeenCalledOnce();

    pulls = 0;
    closed.mockClear();
    const inlined = await executeIncrementally(
      {
        schema,
        document: parse(`{ ${field} @stream(initialCount: 3) }`),
        root: { [field]: makeAsync() },
      },
      { inline: true },
    );
    expect(inlined).toMatchObject({
      data: field === 'req' ? null : { [field]: null },
      errors: [{ path: [field, 1] }],
    });
    expect(pulls).toBe(2);
    expect(closed).toHaveBeenCalledOnce();

    pulls = 0;
    closed.mockClear();
    const staged = await executeIncrementally({
      schema,
      document: parse(`{ ${field} @stream(initialCount: 3) }`),
      root: { [field]: makeAsync() },
    });
    expect('next' in staged).toBe(false);
    expect(staged).toMatchObject({
      data: field === 'req' ? null : { [field]: null },
      errors: [{ path: [field, 1] }],
    });
    expect(pulls).toBe(2);
    expect(closed).toHaveBeenCalledOnce();
  }
});

it('F60: resolves async-iterable non-null failure under a finite deadline without spurious timeout', async () => {
  const schema = withIncrementalDirectives(buildTestSchema('type Query { nn: [Boolean!] }'));
  const closed = vi.fn();
  const nn = {
    async *[Symbol.asyncIterator]() {
      try {
        yield true;
        yield null;
        yield false;
      } finally {
        closed();
      }
    },
  };
  const started = performance.now();
  const result = await execute({
    schema,
    document: parse('{ nn }'),
    root: { nn },
    ...{ [operationDeadline]: started + 5_000 },
  });
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(result).toMatchObject({
    data: { nn: null },
    errors: [{ path: ['nn', 1], message: 'Cannot return null for non-nullable field Query.nn.' }],
  });
  expect(result.errors).toHaveLength(1);
  expect(closed).toHaveBeenCalledOnce();
});

it('F60: stops pulling an async iterable early when a child non-null field fails', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('type Query { items: [Item!] } type Item { id: Int! }'),
  );
  let pulls = 0;
  const closed = vi.fn(() => ({ done: true as const, value: undefined }));
  const items = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          pulls++;
          if (pulls === 1) return Promise.resolve({ done: false, value: { id: 1 } });
          if (pulls === 2) return Promise.resolve({ done: false, value: { id: null } });
          return new Promise<IteratorResult<{ id: number }>>(() => {});
        },
        return: closed,
      };
    },
  };
  const result = await execute({
    schema,
    document: parse('{ items { id } }'),
    root: { items },
  });
  expect(result).toMatchObject({
    data: { items: null },
    errors: [{ path: ['items', 1, 'id'] }],
  });
  expect(pulls).toBeLessThanOrEqual(3);
  expect(closed).toHaveBeenCalledOnce();
});

it('F60: handles synchronous throw on subsequent async cursor pull and objectLoader key throw', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('type Query { items: [Item!] } type Item { id: Int! }'),
  );
  const closed = vi.fn();
  let step = 0;
  const throwingNext = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (step++ === 0) return Promise.resolve({ done: false, value: { id: 1 } });
          throw new Error('sync throw on pull 2');
        },
        return: closed,
      };
    },
  };
  const syncThrowResult = await execute({
    schema,
    document: parse('{ items { id } }'),
    root: { items: throwingNext },
  });
  expect(syncThrowResult).toMatchObject({
    data: { items: null },
    errors: [{ path: ['items'], message: 'sync throw on pull 2' }],
  });
  expect(closed).toHaveBeenCalledOnce();

  const keyClosed = vi.fn();
  const keyedItems = {
    async *[Symbol.asyncIterator]() {
      try {
        yield { id: 1 };
        yield 'bad-key';
        yield { id: 3 };
      } finally {
        keyClosed();
      }
    },
  };
  const keyThrowResult = await execute({
    schema,
    document: parse('{ items { id } }'),
    root: { items: keyedItems },
    objectLoaders: {
      Item: {
        isKey: value => {
          if (value === 'bad-key') throw new Error('isKey failed');
          return false;
        },
        loader: keys => keys.map(() => ({ id: 0 })),
      },
    },
  });
  expect(keyThrowResult).toMatchObject({
    data: { items: null },
    errors: [{ path: ['items', 1], message: 'isKey failed' }],
  });
  expect(keyClosed).toHaveBeenCalledOnce();
});

it('F57: keeps batch resolver per-row signals live until returned entry promises settle', async () => {
  const schema = buildTestSchema(
    'type Query { items: [Item] } type Item { id: Int slow: String fail: Int! }',
  );
  const controller = new AbortController();
  const pending0 = deferredPromise<string>();
  const pending1 = deferredPromise<string>();
  const signals: AbortSignal[] = [];
  const aborted = [vi.fn(), vi.fn()];

  const run = execute({
    schema,
    document: parse('{ items { slow } }'),
    root: { items: [{ id: 0 }, { id: 1 }] },
    signal: controller.signal,
    batchResolvers: {
      'Item.slow': (field, parents) =>
        parents.map((_, index) => {
          const signal = field.signalAt(index);
          signals[index] = signal;
          signal.addEventListener('abort', aborted[index]);
          return index === 0 ? pending0.promise : pending1.promise;
        }),
    },
  });

  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(false);
  expect(signals[1].aborted).toBe(false);

  controller.abort('client-gone');
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(true);
  expect(aborted[0]).toHaveBeenCalledOnce();
  expect(aborted[1]).toHaveBeenCalledOnce();

  pending0.resolve('a');
  pending1.resolve('b');
  expect(await run).toEqual({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
});

it('F57: isolates per-row batch signals on sibling failure and releases settled signals', async () => {
  const schema = buildTestSchema(
    'type Query { items: [Item] } type Item { id: Int slow: String fail: Int! }',
  );
  const pending0 = deferredPromise<string>();
  const pending1 = deferredPromise<string>();
  const siblingFail = deferredPromise<number | null>();
  const signals: AbortSignal[] = [];

  const run = execute({
    schema,
    document: parse('{ items { slow fail } }'),
    root: { items: [{ id: 0 }, { id: 1 }] },
    resolvers: {
      'Item.fail': parent => ((parent as { id: number }).id === 0 ? siblingFail.promise : 1),
    },
    batchResolvers: {
      'Item.slow': async (field, parents) =>
        parents.map((_, index) => {
          const signal = field.signalAt(index);
          signals[index] = signal;
          return index === 0 ? pending0.promise : pending1.promise;
        }),
    },
  });

  await Promise.resolve();
  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(false);
  expect(signals[1].aborted).toBe(false);

  pending1.resolve('ok-1');
  await Promise.resolve();
  await Promise.resolve();
  expect(signals[1].aborted).toBe(false);

  siblingFail.resolve(null);
  await Promise.resolve();
  await Promise.resolve();
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);

  pending0.resolve('late-0');
  expect(await run).toMatchObject({
    data: { items: [null, { slow: 'ok-1', fail: 1 }] },
    errors: [{ path: ['items', 0, 'fail'] }],
  });
});

it('F57: narrows shared batch signal to pending rows and preserves no-signal batch path', async () => {
  const schema = buildTestSchema(
    'type Query { items: [Item] } type Item { id: Int slow: String fail: Int! }',
  );
  const pending1 = deferredPromise<string>();
  const siblingFail = deferredPromise<number | null>();
  let sharedSignal!: AbortSignal;

  const run = execute({
    schema,
    document: parse('{ items { slow fail } }'),
    root: { items: [{ id: 0 }, { id: 1 }] },
    resolvers: {
      'Item.fail': parent => ((parent as { id: number }).id === 1 ? siblingFail.promise : 1),
    },
    batchResolvers: {
      'Item.slow': (field, parents) => {
        sharedSignal = field.signal;
        return parents.map((_, index) => (index === 0 ? 'sync-0' : pending1.promise));
      },
    },
  });

  expect(sharedSignal.aborted).toBe(false);
  siblingFail.resolve(null);
  await Promise.resolve();
  await Promise.resolve();
  expect(sharedSignal.aborted).toBe(true);
  pending1.resolve('late-1');
  expect(await run).toMatchObject({
    data: { items: [{ slow: 'sync-0', fail: 1 }, null] },
    errors: [{ path: ['items', 1, 'fail'] }],
  });

  expect(
    await execute({
      schema,
      document: parse('{ items { slow } }'),
      root: { items: [{ id: 0 }, { id: 1 }] },
      batchResolvers: {
        'Item.slow': (_field, parents) =>
          parents.map((_, index) => Promise.resolve(`row-${index}`)),
      },
    }),
  ).toEqual({
    data: { items: [{ slow: 'row-0' }, { slow: 'row-1' }] },
  });
});

it('F57: aborts shared batch signal once only abandoned pending rows remain and unregisters without aborting when all pending rows settle', async () => {
  const schema = buildTestSchema(
    'type Query { items: [Item] tail: String } type Item { id: Int slow: String fail: Int! }',
  );

  const pending0 = deferredPromise<string>();
  const pending1 = deferredPromise<string>();
  const fail0 = deferredPromise<number | null>();
  const tail = deferredPromise<string>();
  const controller = new AbortController();
  let shared1!: AbortSignal;
  const run1 = execute({
    schema,
    document: parse('{ items { slow fail } tail }'),
    root: { items: [{ id: 0 }, { id: 1 }] },
    signal: controller.signal,
    resolvers: {
      'Query.tail': () => tail.promise,
      'Item.fail': parent => ((parent as { id: number }).id === 0 ? fail0.promise : 1),
    },
    batchResolvers: {
      'Item.slow': (field, parents) => {
        shared1 = field.signal;
        return parents.map((_, index) => (index === 0 ? pending0.promise : pending1.promise));
      },
    },
  });

  fail0.resolve(null);
  await Promise.resolve();
  await Promise.resolve();
  expect(shared1.aborted).toBe(false);

  pending1.resolve('ok-1');
  await Promise.resolve();
  await Promise.resolve();
  expect(shared1.aborted).toBe(true);

  pending0.resolve('late-0');
  tail.resolve('done');
  expect(await run1).toMatchObject({
    data: { items: [null, { slow: 'ok-1', fail: 1 }], tail: 'done' },
    errors: [{ path: ['items', 0, 'fail'] }],
  });

  const ok0 = deferredPromise<string>();
  const ok1 = deferredPromise<string>();
  const tail2 = deferredPromise<string>();
  const controller2 = new AbortController();
  let sharedClean!: AbortSignal;
  const runClean = execute({
    schema,
    document: parse('{ items { slow } tail }'),
    root: { items: [{ id: 0 }, { id: 1 }] },
    signal: controller2.signal,
    resolvers: { 'Query.tail': () => tail2.promise },
    batchResolvers: {
      'Item.slow': (field, parents) => {
        sharedClean = field.signal;
        return parents.map((_, index) => (index === 0 ? ok0.promise : ok1.promise));
      },
    },
  });

  ok0.resolve('a');
  ok1.resolve('b');
  await Promise.resolve();
  await Promise.resolve();
  expect(sharedClean.aborted).toBe(false);
  controller2.abort('late-disconnect');
  expect(sharedClean.aborted).toBe(false);
  tail2.resolve('done');
  expect(await runClean).toEqual({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });

  const p0 = deferredPromise<string>();
  const p1 = deferredPromise<string>();
  const fail1 = deferredPromise<number | null>();
  let shared2!: AbortSignal;
  const run2 = execute({
    schema,
    document: parse('{ items { slow fail } }'),
    root: { items: [{ id: 0 }, { id: 1 }] },
    resolvers: {
      'Item.fail': parent => ((parent as { id: number }).id === 1 ? fail1.promise : 1),
    },
    batchResolvers: {
      'Item.slow': (field, parents) => {
        shared2 = field.signal;
        return parents.map((_, index) => (index === 0 ? p0.promise : p1.promise));
      },
    },
  });

  p0.resolve('ok-0');
  await Promise.resolve();
  await Promise.resolve();
  expect(shared2.aborted).toBe(false);

  fail1.resolve(null);
  await Promise.resolve();
  await Promise.resolve();
  expect(shared2.aborted).toBe(true);
  p1.resolve('late-1');
  expect(await run2).toMatchObject({
    data: { items: [{ slow: 'ok-0', fail: 1 }, null] },
    errors: [{ path: ['items', 1, 'fail'] }],
  });
});

it('F57: aborts shared batch signal immediately when all pending rows die synchronously inside the same batch while a sync sibling survives', async () => {
  const schema = buildTestSchema(`
    type Query { a: Box b: Box }
    type Box { items: [Item!]! }
    type Item { id: Int v: Int! }
  `);
  const row0Pending = deferredPromise<number>();
  let batchCalls = 0;
  let row0Signal!: AbortSignal;
  let sharedSignal!: AbortSignal;

  const result = await execute({
    schema,
    document: parse('{ a { ...F } b { ...F } } fragment F on Box { items { v } }'),
    root: {
      a: { items: [{ id: 0 }, { id: 1 }] },
      b: { items: [{ id: 2 }] },
    },
    batchResolvers: {
      'Item.v': (field, parents) => {
        batchCalls++;
        sharedSignal = field.signal;
        row0Signal = field.signalAt(0);
        return parents.map(parent => {
          const id = (parent as { id: number }).id;
          if (id === 0) return row0Pending.promise;
          if (id === 1) return null;
          return 20;
        });
      },
    },
  });

  expect(batchCalls).toBe(1);
  expect(row0Signal.aborted).toBe(true);
  expect(sharedSignal.aborted).toBe(true);
  row0Pending.resolve(10);
  expect(result).toMatchObject({
    data: { a: null, b: { items: [{ v: 20 }] } },
    errors: [{ path: ['a', 'items', 1, 'v'] }],
  });
});

it('F62: schedules deep async overflow waves in shallowest-depth order without quadratic scan', async () => {
  const schema = buildTestSchema(`
    type Query { node: Node }
    type Node { depth: Int next: Node branch: Node }
  `);

  const order: number[] = [];
  const targetDepth = 60;
  let query = 'depth';
  for (let i = targetDepth; i > 0; i--) {
    query =
      i === 35
        ? `depth next { ${query} } branch { depth next { depth } }`
        : `depth next { ${query} }`;
  }
  const makeNode = (depth: number): Record<string, unknown> => ({
    depth,
    next: depth < targetDepth ? Promise.resolve(makeNode(depth + 1)) : null,
    branch: depth === 35 ? makeNode(100) : null,
  });
  const interleaved = await execute({
    schema,
    document: parse(`{ node { ${query} } }`),
    root: { node: makeNode(0) },
    plainResolvers: {
      'Node.depth': parent => {
        const value = (parent as { depth: number }).depth;
        order.push(value);
        return value;
      },
    },
  });
  expect(interleaved.errors).toBeUndefined();
  expect(order.indexOf(100)).toBeLessThan(order.indexOf(37));
  expect(order.indexOf(101)).toBeLessThan(order.indexOf(38));

  const deepCount = 1_000;
  const fragments: string[] = [];
  for (let i = 0; i < deepCount; i++) {
    fragments.push(
      i === deepCount - 1
        ? `fragment F${i} on Node { depth }`
        : `fragment F${i} on Node { next { ...F${i + 1} } }`,
    );
  }
  const deepDoc = parse(`{ node { ...F0 } }\n${fragments.join('\n')}`);
  const deepNode = (depth: number): Record<string, unknown> => ({
    depth,
    next: depth < deepCount ? Promise.resolve(deepNode(depth + 1)) : null,
  });
  const deepResult = await execute({
    schema,
    document: deepDoc,
    root: { node: deepNode(0) },
  });
  expect(deepResult.errors).toBeUndefined();
  let cursor: unknown = (deepResult.data as { node: unknown }).node;
  for (let i = 0; i < deepCount - 1; i++) {
    cursor = (cursor as { next: unknown }).next;
  }
  expect(cursor).toEqual({ depth: deepCount - 1 });
});

it('F59: enforces maxFieldErrors in standalone execute, cancelling signals and stopping waves/mutations/loaders', async () => {
  const schema = buildTestSchema(`
    type Query {
      a: [Level1]
      slow: String
      loaded: String
      items: [Leaf]
    }
    type Level1 { b: [Level2] }
    type Level2 { c: [Leaf] }
    type Leaf { bad: String ok: Int req: Int! }
    type Mutation { m1: [Leaf] m2: Int }
  `);

  for (const invalid of [0, -1, 1.5, Number.NaN, '10' as unknown as number]) {
    expect(() => execute({ schema, document: parse('{ slow }'), maxFieldErrors: invalid })).toThrow(
      RangeError,
    );
  }

  const fourLeaves = [{}, {}, {}, {}];
  const atLimit = await execute({
    schema,
    document: parse('{ items { bad ok } }'),
    root: { items: fourLeaves.slice(0, 3) },
    maxFieldErrors: 3,
    plainResolvers: {
      'Leaf.bad': () => {
        throw new Error('boom');
      },
      'Leaf.ok': () => 1,
    },
  });
  expect(atLimit).toMatchObject({
    data: {
      items: [
        { bad: null, ok: 1 },
        { bad: null, ok: 1 },
        { bad: null, ok: 1 },
      ],
    },
  });
  expect(atLimit.errors).toHaveLength(3);

  const overLimit = execute({
    schema,
    document: parse('{ items { bad ok } }'),
    root: { items: fourLeaves },
    maxFieldErrors: 3,
    plainResolvers: {
      'Leaf.bad': () => {
        throw new Error('boom');
      },
      'Leaf.ok': () => 1,
    },
  });
  expect(overLimit).toEqual({
    data: null,
    errors: [
      {
        message: 'GraphQL operation exceeds maxFieldErrors.',
        extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
      },
    ],
  });

  let calls = 0;
  const leafRow = Array.from({ length: 20 }, () => ({}));
  const level2 = Array.from({ length: 20 }, () => ({ c: leafRow }));
  const level1 = Array.from({ length: 20 }, () => ({ b: level2 }));
  const nested = execute({
    schema,
    document: parse('{ a { b { c { bad } } } }'),
    root: { a: level1 },
    maxFieldErrors: 50,
    plainResolvers: {
      'Leaf.bad': () => {
        calls++;
        throw new Error('leaf error');
      },
    },
  });
  expect(nested).toEqual({
    data: null,
    errors: [
      {
        message: 'GraphQL operation exceeds maxFieldErrors.',
        extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
      },
    ],
  });
  expect(calls).toBe(51);

  let inFlightSignal!: AbortSignal;
  const slowWork = deferredPromise<string>();
  const loaderBatch = vi.fn((keys: readonly number[]) => keys.map(String));
  const loader = createLoader({ batch: loaderBatch });
  const asyncExceed = execute({
    schema: buildTestSchema(
      'type Query { slow: String loaded: String b1: String b2: String b3: String }',
    ),
    document: parse('{ slow loaded b1 b2 b3 }'),
    maxFieldErrors: 2,
    resolvers: {
      'Query.slow': (_parent, _args, _ctx, field) => {
        inFlightSignal = field.signal;
        return slowWork.promise;
      },
      'Query.loaded': () => loader.load(1),
      'Query.b1': () => fieldFailure(new Error('bad1')),
      'Query.b2': () => fieldFailure(new Error('bad2')),
      'Query.b3': () => fieldFailure(new Error('bad3')),
    },
  });
  expect(inFlightSignal.aborted).toBe(true);
  expect(loaderBatch).not.toHaveBeenCalled();
  slowWork.resolve('late');
  expect(await asyncExceed).toEqual({
    data: null,
    errors: [
      {
        message: 'GraphQL operation exceeds maxFieldErrors.',
        extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
      },
    ],
  });

  const m2 = vi.fn(() => 42);
  const mutationResult = execute({
    schema,
    document: parse('mutation { m1 { bad } m2 }'),
    root: { m1: [{}, {}, {}] },
    maxFieldErrors: 2,
    plainResolvers: {
      'Leaf.bad': () => {
        throw new Error('bad');
      },
      'Mutation.m2': m2,
    },
  });
  expect(mutationResult).toEqual({
    data: null,
    errors: [
      {
        message: 'GraphQL operation exceeds maxFieldErrors.',
        extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
      },
    ],
  });
  expect(m2).not.toHaveBeenCalled();
});

it('F59: enforces maxFieldErrors across incremental initial, deferred, streamed and subscription deliveries', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        ok: Int
        bad1: Int
        bad2: Int
        slow: Int
        items: [Item]
      }
      type Item { bad: Int }
      type Subscription { items: [Item] }
    `),
  );

  const initialStreamClosed = vi.fn();
  const initialExceed = await executeIncrementally({
    schema,
    document: parse('{ bad1 bad2 items @stream(initialCount: 0) { bad } }'),
    root: {
      items: {
        async *[Symbol.asyncIterator]() {
          try {
            yield {};
          } finally {
            initialStreamClosed();
          }
        },
      },
    },
    maxFieldErrors: 1,
    plainResolvers: {
      'Query.bad1': () => {
        throw new Error('e1');
      },
      'Query.bad2': () => {
        throw new Error('e2');
      },
    },
  });
  expect('next' in initialExceed).toBe(false);
  expect(initialExceed).toEqual({
    data: null,
    errors: [
      {
        message: 'GraphQL operation exceeds maxFieldErrors.',
        extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
      },
    ],
  });

  const slowDeferred = deferredPromise<number>();
  let siblingSignal!: AbortSignal;
  const deferStream = await executeIncrementally({
    schema,
    document: parse(
      '{ ok ... @defer(label: "d1") { bad1 bad2 } ... @defer(label: "d2") { slow } }',
    ),
    root: { ok: 1 },
    maxFieldErrors: 1,
    resolvers: {
      'Query.bad1': () => Promise.resolve(fieldFailure(new Error('e1'))),
      'Query.bad2': () => Promise.resolve(fieldFailure(new Error('e2'))),
      'Query.slow': (_parent, _args, _ctx, field) => {
        siblingSignal = field.signal;
        return slowDeferred.promise;
      },
    },
  });
  expect('next' in deferStream).toBe(true);
  if (!('next' in deferStream)) return;
  const deferPayloads = await collectPayloads(deferStream);
  expect(siblingSignal.aborted).toBe(true);
  slowDeferred.resolve(99);
  expect(deferPayloads).toEqual([
    {
      data: { ok: 1 },
      pending: [
        { id: '0', path: [], label: 'd1' },
        { id: '1', path: [], label: 'd2' },
      ],
      hasNext: true,
    },
    {
      hasNext: false,
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'GraphQL operation exceeds maxFieldErrors.',
              extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
            },
          ],
        },
        {
          id: '1',
          errors: [
            {
              message: 'GraphQL operation exceeds maxFieldErrors.',
              extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
            },
          ],
        },
      ],
    },
  ]);

  const syncStream = await executeIncrementally({
    schema,
    document: parse('{ ok items @stream(initialCount: 0) { bad } }'),
    root: { ok: 1, items: [{}, {}, {}, {}] },
    maxFieldErrors: 2,
    plainResolvers: {
      'Item.bad': () => {
        throw new Error('item error');
      },
    },
  });
  expect('next' in syncStream).toBe(true);
  if (!('next' in syncStream)) return;
  expect(await collectPayloads(syncStream)).toEqual([
    {
      data: { ok: 1, items: [] },
      pending: [{ id: '0', path: ['items'] }],
      hasNext: true,
    },
    {
      hasNext: false,
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'GraphQL operation exceeds maxFieldErrors.',
              extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
            },
          ],
        },
      ],
    },
  ]);

  const asyncClosed = vi.fn();
  const asyncStream = await executeIncrementally({
    schema,
    document: parse('{ ok items @stream(initialCount: 0) { bad } }'),
    root: {
      ok: 1,
      items: {
        async *[Symbol.asyncIterator]() {
          try {
            yield {};
            yield {};
            yield {};
            yield {};
          } finally {
            asyncClosed();
          }
        },
      },
    },
    maxFieldErrors: 2,
    plainResolvers: {
      'Item.bad': () => {
        throw new Error('async item error');
      },
    },
  });
  expect('next' in asyncStream).toBe(true);
  if (!('next' in asyncStream)) return;
  const asyncPayloads = await collectPayloads(asyncStream);
  expect(asyncClosed).toHaveBeenCalledOnce();
  expect(asyncPayloads[asyncPayloads.length - 1]).toEqual({
    hasNext: false,
    completed: [
      {
        id: '0',
        errors: [
          {
            message: 'GraphQL operation exceeds maxFieldErrors.',
            extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
          },
        ],
      },
    ],
  });

  const sub = await subscribe({
    schema,
    document: parse('subscription { items { bad } }'),
    maxFieldErrors: 1,
    subscribeResolvers: {
      'Subscription.items': async function* () {
        yield { items: [{}, {}] };
        yield { items: [{}] };
      },
    },
    plainResolvers: {
      'Item.bad': () => {
        throw new Error('event error');
      },
    },
  });
  expect('next' in sub).toBe(true);
  if (!('next' in sub)) return;
  expect(await sub.next()).toEqual({
    done: false,
    value: {
      data: null,
      errors: [
        {
          message: 'GraphQL operation exceeds maxFieldErrors.',
          extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
        },
      ],
    },
  });
  expect(await sub.next()).toMatchObject({
    done: false,
    value: {
      data: { items: [{ bad: null }] },
      errors: [{ path: ['items', 0, 'bad'], message: 'event error' }],
    },
  });
  expect(await sub.next()).toEqual({ done: true, value: undefined });
});

it('drains >1024 concurrently settled incremental stages with head-cursor chunking and a contained failure', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        box: Box
        first: [Item!]!
        tail: [TailItem!]!
      }
      type Box {
        tag: String!
        child: Child
        must: String!
      }
      type Child {
        ok: String
      }
      type Item {
        id: Int!
        value: Int!
      }
      type TailItem {
        id: Int!
        value: Int!
      }
    `),
  );

  const boomGate = deferredPromise<string | null>();
  const siblingGate = deferredPromise<string>();
  const tailGate = deferredPromise<void>();
  const firstCount = 3071;
  const tailCount = 10;
  const firstItems = Array.from({ length: firstCount }, (_, id) => ({ id }));
  const tailItems = Array.from({ length: tailCount }, (_, i) => ({ id: firstCount + i }));

  const stream = await executeIncrementally(
    {
      schema,
      document: parse(`{
        box {
          tag
          child { ... @defer(label: "sibling") { ok } }
          ... @defer(label: "boom") { must }
        }
        first {
          id
          ... @defer { value }
        }
        tail {
          id
          ... @defer { value }
        }
      }`),
      root: {
        box: { tag: 'root', child: {} },
        first: firstItems,
        tail: tailItems,
      },
      plainResolvers: {
        'Box.must': () => boomGate.promise,
        'Child.ok': () => siblingGate.promise,
        'Item.value': parent => (parent as { id: number }).id * 10,
        'TailItem.value': async parent => {
          await tailGate.promise;
          return (parent as { id: number }).id * 10;
        },
      },
    },
    { maxPending: Infinity },
  );

  expect('next' in stream).toBe(true);
  if (!('next' in stream)) return;

  const initial = await stream.next();
  expect(initial.done).toBe(false);
  if (initial.done) return;
  expect(initial.value).toMatchObject({ hasNext: true });
  const pending = initial.value.pending ?? [];
  expect(pending).toHaveLength(firstCount + tailCount + 2);

  const siblingId = pending.find(entry => entry.label === 'sibling')?.id;
  const boomId = pending.find(entry => entry.label === 'boom')?.id;
  expect(siblingId).toBeDefined();
  expect(boomId).toBeDefined();

  const chunk1 = await stream.next();
  expect(chunk1.done).toBe(false);
  if (chunk1.done) return;
  expect(chunk1.value.hasNext).toBe(true);
  expect('incremental' in chunk1.value ? chunk1.value.incremental : undefined).toHaveLength(1024);
  expect('completed' in chunk1.value ? chunk1.value.completed : undefined).toHaveLength(1024);

  boomGate.resolve(null);
  await Promise.resolve();
  await Promise.resolve();
  siblingGate.resolve('kept');
  await Promise.resolve();
  await Promise.resolve();
  tailGate.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const chunk2 = await stream.next();
  expect(chunk2.done).toBe(false);
  if (chunk2.done) return;
  expect(chunk2.value.hasNext).toBe(true);
  expect('incremental' in chunk2.value ? chunk2.value.incremental : undefined).toHaveLength(1024);
  expect('completed' in chunk2.value ? chunk2.value.completed : undefined).toHaveLength(1024);

  const chunk3 = await stream.next();
  expect(chunk3.done).toBe(false);
  if (chunk3.done || !('completed' in chunk3.value)) return;
  expect(chunk3.value.hasNext).toBe(true);
  expect(chunk3.value.incremental).toHaveLength(1023);
  expect(chunk3.value.completed).toHaveLength(1024);
  expect(chunk3.value.completed?.find(entry => entry.id === boomId)?.errors).toEqual([
    {
      path: ['box', 'must'],
      message: 'Cannot return null for non-nullable field Box.must.',
      extensions: { coordinate: 'Box.must' },
    },
  ]);

  const chunk4 = await stream.next();
  expect(chunk4.done).toBe(false);
  if (chunk4.done || !('completed' in chunk4.value)) return;
  expect(chunk4.value.hasNext).toBe(false);
  expect(chunk4.value.incremental).toHaveLength(tailCount + 1);
  expect(chunk4.value.incremental?.[0]).toEqual({ id: siblingId, data: { ok: 'kept' } });
  expect(chunk4.value.completed).toHaveLength(tailCount + 1);
  expect(chunk4.value.completed?.[0]).toEqual({ id: siblingId });

  expect(await stream.next()).toEqual({ done: true, value: undefined });

  const deliveredValues: number[] = [];
  for (const payload of [chunk1.value, chunk2.value, chunk3.value, chunk4.value]) {
    if (!('incremental' in payload)) continue;
    for (const patch of payload.incremental ?? []) {
      if (patch.id === siblingId) continue;
      expect(patch.id).not.toBe(boomId);
      if ('data' in patch) deliveredValues.push((patch.data as { value: number }).value);
    }
  }
  expect(deliveredValues).toHaveLength(firstCount + tailCount);
  for (let i = 0; i < deliveredValues.length; i++) {
    expect(deliveredValues[i]).toBe(i * 10);
  }
});
