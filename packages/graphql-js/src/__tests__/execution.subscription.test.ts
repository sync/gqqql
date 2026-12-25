// @ref LLP 0011#subscription-boundary
import { resolveFeatures } from '@gqqql/ast/internal';
import { withIncrementalDirectives, withSchemaProfile } from '@gqqql/schema/internal';
import { toNativeSchema, wrapSchema } from '../schema/index';
import { expect, test, vi } from 'vitest';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import {
  buildSchema,
  createSourceEventStream,
  execute,
  executeSubscriptionEvent,
  GraphQLError,
  parse,
  subscribe,
  validateSubscriptionArgs,
  type ExecutionArgs,
  type GraphQLEnumType,
  type GraphQLObjectType,
  type GraphQLResolveInfo,
  type GraphQLScalarType,
} from '../index';

function prepare(args: ExecutionArgs) {
  const result = validateSubscriptionArgs(args);
  if (!('schema' in result)) throw result[0];
  return result;
}

const sdl = 'type Query { n: Int } type Subscription { n: Int }';
const document = parse('subscription { alias: n }');

test.each([true, false])(
  'shares checked variables across spread arguments, parser document %s',
  async owned => {
    const schema = buildSchema(`
    scalar Key
    type Query { n: Int }
    type Subscription { item(key: Key!): Item }
    type Item { value: Int }
  `);
    const parsed = parse(
      'query Other { n } subscription S($key: Key!) { item(key: $key) { a: value b: value } }',
    );
    const scalar = schema.getType('Key') as GraphQLScalarType;
    const parseValue = vi.fn(value => 'key-' + value);
    scalar.parseValue = parseValue;
    const setup = {};
    const field = schema.getSubscriptionType()!.getFields().item;
    const source = (async function* () {
      yield { item: 1 };
      yield { item: 2 };
    })();
    const open = vi.fn((_root, args, context) => {
      expect(context).toBe(setup);
      expect(args.key).toBe('key-7');
      return source;
    });
    field.subscribe = open;
    const reads = vi.fn((row: number) => row);
    const infos: GraphQLResolveInfo[] = [];
    (schema.getType('Item') as GraphQLObjectType).getFields().value.resolve = (
      row,
      _,
      cache,
      info,
    ) => {
      infos.push(info);
      const key = info.variableValues.coerced.key;
      if (!cache.has(key)) cache.set(key, reads(row));
      return cache.get(key);
    };
    const args = prepare({
      schema,
      document: owned ? parsed : { ...parsed },
      operationName: 'S',
      contextValue: setup,
      variableValues: { key: 7 },
    });
    expect(args.variableValues.sources.key.value).toBe(7);
    expect(args.variableValues.coerced.key).toBe('key-7');
    expect(
      executeSubscriptionEvent({ ...args, rootValue: { item: 0 }, contextValue: new Map() }),
    ).toEqual({ data: { item: { a: 0, b: 0 } } });
    expect(open).not.toHaveBeenCalled();
    const stream = await createSourceEventStream({ ...args });
    expect(stream).toBe(source);
    if (!(Symbol.asyncIterator in stream)) throw new Error('Expected source');
    for await (const rootValue of stream) {
      const n = (rootValue as { item: number }).item;
      const result = await executeSubscriptionEvent({
        ...args,
        rootValue,
        contextValue: new Map(),
      });
      expect(result).toEqual({ data: { item: { a: n, b: n } } });
      expect(infos.at(-1)!.rootValue).toBe(rootValue);
    }
    expect(infos[0].path.prev).not.toBe(infos[2].path.prev);
    expect(infos[0].operation).toBe(args.operation);
    expect(infos[0].variableValues).toBe(args.variableValues);
    expect(open).toHaveBeenCalledOnce();
    expect(reads).toHaveBeenCalledTimes(3);
    expect(parseValue).toHaveBeenCalledOnce();
  },
);

test('split preparation uses the same raw read for coercion and source metadata', async () => {
  const schema = buildSchema('type Query { n: Int } type Subscription { n(x: Int!): Int }');
  const document = parse('subscription ($x: Int!, $y: Int = 2, $z: Int = 3) { n(x: $x) }');
  let reads = 0;
  const variables = Object.create(
    { z: 9 },
    {
      x: {
        get() {
          expect(this).toBe(variables);
          if (++reads > 1) throw new Error('second read');
          return 1;
        },
      },
      y: { value: undefined },
      extra: {
        enumerable: true,
        get() {
          throw new Error('unused variable');
        },
      },
    },
  );
  const args = prepare({ schema, document, variableValues: variables });
  expect(args.rawVariableValues).toBe(variables);
  expect(args.variableValues.sources.x.value).toBe(1);
  expect(args.variableValues.sources.y).toHaveProperty('value', undefined);
  expect(args.variableValues.sources.z).not.toHaveProperty('value');
  expect(args.variableValues.coerced).toEqual({ x: 1, y: 2, z: 3 });
  expect(await executeSubscriptionEvent({ ...args, rootValue: { n: 1 } })).toEqual({
    data: { n: 1 },
  });
  expect(reads).toBe(1);
});

test('split preparation stops reading variables at the first coercion failure', () => {
  const later = vi.fn(() => 1);
  const result = validateSubscriptionArgs({
    schema: buildSchema(sdl),
    document: parse('subscription ($x: Int!, $later: Int) { n }'),
    variableValues: {
      x: 'invalid',
      get later() {
        return later();
      },
    },
  });
  expect(result).toEqual([expect.any(GraphQLError)]);
  expect(later).not.toHaveBeenCalled();
});

test('isolates overlapping abstract callbacks, tracked work and event roots', async () => {
  const schema = buildSchema(`
    type Query { n: Int }
    type Subscription { item: Node }
    interface Node { n: Int }
    type Item implements Node { n: Int }
  `);
  const first = deferredPromise<string>();
  const tracked = deferredPromise<void>();
  const finished = vi.fn();
  const item = schema.getType('Item') as GraphQLObjectType;
  item.isTypeOf = (row, context, info) =>
    context === row && (info.rootValue as { item: unknown }).item === row;
  item.getFields().n.resolve = (row, _, context, info) => {
    if (row.n === 1) info.getAsyncHelpers().track([tracked.promise]);
    return context.n;
  };
  const args = prepare({
    schema,
    document: parse('subscription { item { n } }'),
    typeResolver: (row, context) => {
      expect(context).toBe(row);
      return row.n === 1 ? first.promise : 'Item';
    },
    hooks: {
      asyncWorkFinished: ({ validatedExecutionArgs }) =>
        finished(validatedExecutionArgs.contextValue),
    },
  });
  const run = (item: { n: number }) =>
    executeSubscriptionEvent({ ...args, contextValue: item, rootValue: { item } });
  const one = { n: 1 };
  const two = { n: 2 };
  const pending = run(one);
  expect(await run(two)).toEqual({ data: { item: two } });
  first.resolve('Item');
  expect(await pending).toEqual({ data: { item: one } });
  expect(finished.mock.calls).toEqual([[two]]);
  tracked.resolve();
  await tracked.promise;
  await Promise.resolve();
  expect(finished.mock.calls).toEqual([[two], [one]]);
});

test('keeps selection, source, and event failures separate', async () => {
  const schema = buildSchema(sdl);
  expect(() => validateSubscriptionArgs({ schema, document: parse('{ n }') })).toThrow(
    GraphQLError,
  );
  expect(validateSubscriptionArgs({ schema, document, operationName: 'Missing' })).toEqual([
    expect.any(GraphQLError),
  ]);
  expect(
    validateSubscriptionArgs({ schema, document: parse('subscription($n: Int!) { n }') }),
  ).toEqual([expect.any(GraphQLError)]);
  const failure = new Error('denied');
  const field = schema.getSubscriptionType()!.getFields().n;
  field.subscribe = async () => {
    throw failure;
  };
  field.resolve = () => failure;
  const args = prepare({ schema, document });
  const source = await createSourceEventStream(args);
  if (Symbol.asyncIterator in source) throw new Error('Expected error');
  expect(source).not.toHaveProperty('data');
  expect(source.errors![0].path).toEqual(['alias']);
  expect(source.errors![0].originalError).toBe(failure);
  expect(await executeSubscriptionEvent(args)).toMatchObject({
    data: { alias: null },
    errors: [{ path: ['alias'], originalError: failure }],
  });
  expect(() => executeSubscriptionEvent({ ...args, schema: buildSchema(sdl) })).toThrow(
    GraphQLError,
  );
  expect(() =>
    executeSubscriptionEvent({ ...args, variableValues: { ...args.variableValues } }),
  ).toThrow(GraphQLError);
  expect((await execute({ schema, document })).errors![0].message).toBe(
    'Subscriptions use subscribe().',
  );
});

test('leaves raw source cleanup with its owner and cancels only the selected event', async () => {
  const schema = buildSchema(sdl);
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
  const source = {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: false as const, value: { n: 1 } }),
      return: close,
    }),
  };
  const controller = new AbortController();
  const waiting = deferredPromise<number>();
  let signal: AbortSignal | undefined;
  const args = prepare({
    schema,
    document,
    subscribeFieldResolver: () => source,
    fieldResolver: (row, _, __, info) => {
      if (row.n) return row.n;
      signal = info.getAbortSignal();
      return waiting.promise;
    },
  });
  const stream = await createSourceEventStream(args);
  if (!(Symbol.asyncIterator in stream)) throw new Error('Expected source');
  const pending = executeSubscriptionEvent({
    ...args,
    rootValue: {},
    externalAbortSignal: controller.signal,
  });
  controller.abort();
  expect((await pending).errors).toHaveLength(1);
  expect(signal?.aborted).toBe(true);
  expect(close).not.toHaveBeenCalled();
  for await (const rootValue of stream) {
    expect(await executeSubscriptionEvent({ ...args, rootValue })).toEqual({ data: { alias: 1 } });
    break;
  }
  expect(close).toHaveBeenCalledOnce();
  waiting.resolve(3);
});

test('keeps mapped variables and fragment bindings across source and event execution', async () => {
  const schema = buildSchema(`
    enum Kind { A }
    type Query { n: Int }
    type Subscription { n(kind: Kind!): Int }
  `);
  const kind = schema.getType('Kind') as GraphQLEnumType;
  kind.getValue('A')!.value = 42;
  const args = prepare({
    schema,
    document: parse(
      `
      subscription($kind: Kind!) { ...Root(k: $kind) }
      fragment Root($k: Kind!) on Subscription { n(kind: $k) }
    `,
      { fragmentArguments: true },
    ),
    variableValues: { kind: 'A' },
    subscribeFieldResolver: async function* (_, args) {
      yield args.kind;
    },
    fieldResolver: (n, args) => (n === args.kind ? n : null),
  });
  expect(args.variableValues.coerced.kind).toBe(42);
  const source = await createSourceEventStream(args);
  if (!(Symbol.asyncIterator in source)) throw new Error('Expected source');
  const events = [];
  for await (const rootValue of source) {
    for (let i = 0; i < 2; i++) events.push(await executeSubscriptionEvent({ ...args, rootValue }));
  }
  expect(events).toEqual([{ data: { n: 42 } }, { data: { n: 42 } }]);
});

test('starts each explicit event with fresh limits after a terminal result', async () => {
  const schema = buildSchema('type Query { n: Int } type Subscription { grid: [[Int]] }');
  const args = prepare({
    schema,
    document: parse('subscription { grid }'),
    options: { maxFieldErrors: 1, maxNestedListExpansion: 3, maxResponseNodes: 4 },
  });
  const run = (grid: unknown) => executeSubscriptionEvent({ ...args, rootValue: { grid } });
  for (const grid of [[['bad', 'bad']], [[1, 2, 3]]]) {
    expect(await run(grid)).toMatchObject({
      data: null,
      errors: [{ extensions: { code: 'OPERATION_LIMIT_EXCEEDED' } }],
    });
    expect(await run([['bad', 1]])).toMatchObject({
      data: { grid: [[null, 1]] },
      errors: [{ path: ['grid', 0, 0] }],
    });
  }
  const nested = { ...args, options: { maxNestedListExpansion: 2 } };
  expect(
    await executeSubscriptionEvent({ ...nested, rootValue: { grid: [[1, 2]] } }),
  ).toMatchObject({
    data: null,
    errors: [{ message: 'GraphQL operation exceeds maxNestedListExpansion.' }],
  });
  expect(await executeSubscriptionEvent({ ...nested, rootValue: { grid: [[1]] } })).toEqual({
    data: { grid: [[1]] },
  });
});

test('aborts blocked setup and closes only a late source, even if cleanup fails', async () => {
  const schema = buildSchema(sdl);
  const controller = new AbortController();
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const late = deferredPromise<AsyncIterable<number>>();
  const closed = deferredPromise<void>();
  const close = vi.fn(async () => {
    closed.resolve();
    throw new Error('cleanup');
  });
  const next = vi.fn(async () => ({ done: false as const, value: 1 }));
  const source = { [Symbol.asyncIterator]: () => ({ next, return: close }) };
  const args = prepare({
    schema,
    document,
    abortSignal: controller.signal,
    subscribeFieldResolver: () => late.promise,
  });
  const opening = createSourceEventStream(args);
  const cause = new Error('cancel source');
  controller.abort(cause);
  const result = await Promise.race([
    opening,
    new Promise<null>(resolve => setTimeout(() => resolve(null), 0)),
  ]);
  expect(result).toMatchObject({ errors: [{ originalError: cause }] });
  expect(result).not.toHaveProperty('data');
  late.resolve(source);
  await closed.promise;
  expect(close).toHaveBeenCalledOnce();
  expect(next).not.toHaveBeenCalled();

  const owner = new AbortController();
  const opened = await createSourceEventStream({ ...args, externalAbortSignal: owner.signal });
  expect(opened).toBe(source);
  owner.abort();
  expect(close).toHaveBeenCalledOnce();
});

test.each(['resolveType', 'isTypeOf'])(
  'abort while awaiting %s stops abstract completion and waits for settlement',
  async stage => {
    const schema = buildSchema(`
      type Query { n: Int }
      type Subscription { item: Node }
      interface Node { n: Int }
      type Item implements Node { n: Int }
    `);
    const gate = deferredPromise<void>();
    const controller = new AbortController();
    const finished = deferredPromise<void>();
    const notify = vi.fn(() => finished.resolve());
    const check = vi.fn(() => (stage === 'isTypeOf' ? gate.promise.then(() => true) : true));
    const item = schema.getType('Item') as GraphQLObjectType;
    item.isTypeOf = check;
    const fields = vi.spyOn(item, 'getFields');
    const args = prepare({
      schema,
      document: parse('subscription { item { n } }'),
      rootValue: { item: {} },
      abortSignal: controller.signal,
      hooks: { asyncWorkFinished: notify },
      typeResolver: () => (stage === 'resolveType' ? gate.promise.then(() => 'Item') : 'Item'),
    });
    const event = executeSubscriptionEvent(args);
    controller.abort();
    expect((await event).errors).toHaveLength(1);
    await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
    fields.mockClear();
    gate.resolve();
    await finished.promise;
    expect(check).toHaveBeenCalledTimes(stage === 'resolveType' ? 0 : 1);
    expect(fields).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
  },
);

test('reuses foreign subscription routing within a preparation while rebinding current hooks', async () => {
  const schema = buildSchema(`
    type Query { n: Int }
    type Subscription { item: Child }
    type Child { n: Int extra: Detail }
    interface Detail { x: Int }
    type Row implements Detail { x: Int }
  `);
  const document = { ...parse('subscription { item { n extra @skip(if:true) { x } } }') };
  const args = prepare({ schema, document, rootValue: { item: { n: 1 } } });
  const child = schema.getType('Child') as GraphQLObjectType;
  const lookup = vi.spyOn(schema, 'getType');
  expect(await executeSubscriptionEvent(args)).toEqual({ data: { item: { n: 1 } } });
  expect(lookup).toHaveBeenCalledWith('Detail');
  lookup.mockClear();
  child.getFields().n.resolve = () => 2;
  expect(await executeSubscriptionEvent({ ...args })).toEqual({ data: { item: { n: 2 } } });
  expect(lookup).not.toHaveBeenCalledWith('Detail');
});

test('rejects an invalid subscription schema before input coercion or source opening', () => {
  const schema = buildSchema('type Subscription { n: Int }');
  expect(() => validateSubscriptionArgs({ schema, document })).toThrow(/query/i);
});

test('supports local non-null errors for opted-in subscription fields and list items', async () => {
  const schema = buildSchema(`
    directive @experimental_disableErrorPropagation on SUBSCRIPTION
    type Query { n: Int }
    type Subscription { grid: [Child!]! }
    type Child { n: Int! m: Int }
  `);
  const rootValue = { grid: [null, { n: null, m: 3 }, { n: 4, m: 5 }] };
  const args = prepare({
    schema,
    document: parse('subscription @experimental_disableErrorPropagation { grid { n m } }'),
    rootValue,
  });
  expect(args.errorPropagation).toBe(false);
  expect(await executeSubscriptionEvent(args)).toMatchObject({
    data: rootValue,
    errors: [{ path: ['grid', 0] }, { path: ['grid', 1, 'n'] }],
  });
  expect(await executeSubscriptionEvent({ ...args, rootValue: { grid: null } })).toMatchObject({
    data: { grid: null },
    errors: [{ path: ['grid'] }],
  });
  const stream = await subscribe({
    schema,
    document: args.document,
    subscribeFieldResolver: async function* () {
      yield rootValue;
    },
  });
  if (!('next' in stream)) throw new Error('Expected a stream');
  expect((await stream.next()).value).toMatchObject({ data: rootValue });
  await stream.return();
  const ordinary = prepare({ schema, document: parse('subscription { grid { n m } }'), rootValue });
  expect(ordinary.errorPropagation).toBe(true);
  expect((await executeSubscriptionEvent(ordinary)).data).toBeNull();
});

function asyncEventSchema(fields: string) {
  return wrapSchema(
    withSchemaProfile(
      withIncrementalDirectives(
        toNativeSchema(
          buildSchema(`
    directive @experimental_disableErrorPropagation on SUBSCRIPTION
    type Query { n: Int }
    type Subscription { item: Item! }
    type Item { ${fields} }
  `),
        ),
      ),
      resolveFeatures({ incrementalDelivery: true }),
    ),
  );
}

test('cancels only failed list descendants after repeated nullable failures', async () => {
  const schema = asyncEventSchema('optional: Int required: [Item!]! live: Int!');
  const work = new Map(['a', 'b', 'd', 'e', 'live'].map(key => [key, deferredPromise<number>()]));
  const children = new Map<string, AbortSignal>();
  const child = deferredPromise<number>();
  let sibling: AbortSignal | undefined;
  function list() {
    const read = deferredPromise<IteratorResult<object>>();
    const close = vi.fn(async () => ({ done: true, value: undefined }));
    let first = true;
    return {
      read,
      return: close,
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        if (!first) return read.promise;
        first = false;
        return { done: false, value: {} };
      },
    };
  }
  const lists = new Map([
    ['c', list()],
    ['f', list()],
  ]);
  const args = prepare({
    schema,
    document: parse(`subscription @experimental_disableErrorPropagation {
      item { a: optional b: optional c: required { live } d: optional e: optional f: required { live } live }
    }`),
    fieldResolver(_row, _, __, info) {
      if (!info.path.prev) return {};
      const key = String(info.path.key);
      if (typeof info.path.prev.key === 'number') {
        children.set(String(info.path.prev.prev!.key), info.getAbortSignal()!);
        return child.promise;
      }
      if (key === 'live') sibling = info.getAbortSignal();
      return lists.get(key) ?? work.get(key)!.promise;
    },
  });
  const event = executeSubscriptionEvent(args);
  const failures = ['a', 'b', 'c', 'd', 'e', 'f'];
  // NOTE(@kitten): Two nullable failures build the pending index before each required list fails.
  for (const key of failures) {
    const cursor = lists.get(key);
    if (cursor) {
      expect(children.get(key)?.aborted).toBe(false);
      cursor.read.reject(new Error(key));
    } else work.get(key)!.reject(new Error(key));
    await new Promise(resolve => setTimeout(resolve, 0));
    if (cursor) {
      expect(children.get(key)?.aborted).toBe(true);
      expect(cursor.return).toHaveBeenCalledOnce();
    }
    expect(sibling?.aborted).toBe(false);
  }
  work.get('live')!.resolve(7);
  const result = await Promise.race([
    event,
    new Promise<null>(resolve => setTimeout(() => resolve(null), 0)),
  ]);
  child.resolve(8);
  if (!result) throw new Error('Failed lists kept the event waiting for discarded children');
  expect(result.data).toEqual({
    item: { a: null, b: null, c: null, d: null, e: null, f: null, live: 7 },
  });
  expect(result.errors?.map(error => error.path)).toEqual(failures.map(key => ['item', key]));
});

test.each(['finish', 'abort'])('local errors preserve async list reads until %s', async mode => {
  const schema = asyncEventSchema('values: [Int!]! live: Int!');
  const controller = new AbortController();
  const read = deferredPromise<IteratorResult<number>>();
  const started = deferredPromise<void>();
  const live = deferredPromise<number>();
  let signal: AbortSignal | undefined;
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
  let pulls = 0;
  const values = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      pulls++;
      if (pulls === 1) return { done: false, value: null };
      if (pulls === 2) {
        started.resolve();
        return read.promise;
      }
      return { done: true, value: undefined };
    },
    return: close,
  };
  const args = prepare({
    schema,
    document: parse('subscription @experimental_disableErrorPropagation { item { values live } }'),
    abortSignal: controller.signal,
    fieldResolver(_row, _, __, info) {
      if (info.fieldName === 'item') return {};
      if (info.fieldName === 'values') return values;
      signal = info.getAbortSignal();
      return live.promise;
    },
  });
  const event = executeSubscriptionEvent(args);
  await started.promise;
  expect(signal?.aborted).toBe(false);
  expect(close).not.toHaveBeenCalled();
  if (mode === 'abort') {
    const reason = new Error('abort list');
    controller.abort(reason);
    expect((await event).errors).toContainEqual(expect.objectContaining({ originalError: reason }));
    expect(signal?.aborted).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  }
  read.resolve({ done: false, value: 4 });
  live.resolve(7);
  if (mode === 'finish') {
    expect(await event).toMatchObject({
      data: { item: { values: [null, 4], live: 7 } },
      errors: [{ path: ['item', 'values', 0] }],
    });
    expect(close).not.toHaveBeenCalled();
    expect(pulls).toBe(3);
  } else {
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(close).toHaveBeenCalledOnce();
    expect(pulls).toBe(2);
  }
});

test.each([true, false])(
  'split setup retains the first failure when abort wins %s',
  async first => {
    const controller = new AbortController();
    const source = deferredPromise<AsyncIterable<number>>();
    const cause = new Error('abort');
    const failure = new Error('source');
    const opening = createSourceEventStream(
      prepare({
        schema: buildSchema(sdl),
        document,
        abortSignal: controller.signal,
        subscribeFieldResolver: () => source.promise,
      }),
    );
    if (first) controller.abort(cause);
    else source.reject(failure);
    const result = await opening;
    if (first) source.reject(failure);
    else controller.abort(cause);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(result).toMatchObject({ errors: [{ originalError: first ? cause : failure }] });
    expect(result).not.toHaveProperty('data');
  },
);
