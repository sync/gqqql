import { expect, test } from 'vitest';
import * as shim from '../index';
import * as stock from 'graphql';

// @ref LLP 0011#shapes-at-the-boundary-decided
type Library = typeof stock | typeof shim;

const denied = new Error('denied');

function build(library: Library, calls: string[], iterable = denied) {
  const {
    GraphQLEnumType,
    GraphQLInterfaceType,
    GraphQLList,
    GraphQLNonNull,
    GraphQLObjectType,
    GraphQLScalarType,
    GraphQLSchema,
    GraphQLString,
    GraphQLUnionType,
  } = library as typeof stock;
  const child = (name: string) => ({
    type: GraphQLString,
    resolve: () => {
      calls.push(name);
      return 'ran';
    },
  });
  const Node = new GraphQLInterfaceType({
    name: 'Node',
    fields: { message: { type: GraphQLString } },
    resolveType: () => {
      calls.push('resolveType');
      return 'Thing';
    },
  });
  const Thing = new GraphQLObjectType({
    name: 'Thing',
    interfaces: [Node],
    fields: {
      message: { type: GraphQLString },
      name: { type: GraphQLString },
      child: child('Thing.child'),
    },
  });
  const Checked = new GraphQLObjectType({
    name: 'Checked',
    isTypeOf: () => {
      calls.push('isTypeOf');
      return true;
    },
    fields: { message: { type: GraphQLString }, child: child('Checked.child') },
  });
  const Either = new GraphQLUnionType({
    name: 'Either',
    types: [Thing, Checked],
    resolveType: () => {
      calls.push('resolveType');
      return 'Thing';
    },
  });
  const Color = new GraphQLEnumType({ name: 'Color', values: { RED: { value: 1 } } });
  const Any = new GraphQLScalarType({
    name: 'Any',
    serialize: value => {
      calls.push('serialize');
      return value;
    },
  });
  const returns = <T>(type: T) => ({ type, resolve: () => denied });
  const Query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      object: returns(Thing),
      promised: { type: Thing, resolve: () => Promise.resolve(denied) },
      required: returns(new GraphQLNonNull(Thing)),
      property: { type: Thing },
      properties: { type: new GraphQLList(Thing) },
      list: {
        type: new GraphQLList(Thing),
        resolve: () => [{ name: 'kept' }, denied, Promise.resolve(denied)],
      },
      requiredItems: {
        type: new GraphQLList(new GraphQLNonNull(Thing)),
        resolve: () => [{ name: 'kept' }, denied],
      },
      wholeList: returns(new GraphQLList(Thing)),
      adapted: { type: new GraphQLList(Checked), resolve: () => Promise.resolve(iterable) },
      node: returns(Node),
      either: returns(Either),
      checked: returns(Checked),
      color: returns(Color),
      any: returns(Any),
      text: returns(GraphQLString),
      ok: { type: GraphQLString, resolve: () => 'ok' },
    },
  });
  const Mutation = new GraphQLObjectType({
    name: 'Mutation',
    fields: {
      guarded: returns(Thing),
      after: child('Mutation.after'),
    },
  });
  const Subscription = new GraphQLObjectType({
    name: 'Subscription',
    fields: {
      source: { type: Thing, subscribe: () => denied },
      event: {
        type: Thing,
        subscribe: async function* () {
          yield { event: denied };
        },
      },
      resolved: {
        type: Thing,
        subscribe: async function* () {
          yield {};
        },
        resolve: () => denied,
      },
    },
  });
  return new GraphQLSchema({ query: Query, mutation: Mutation, subscription: Subscription });
}

const root = { property: denied, properties: [{ name: 'kept' }, denied] };

const kept = { name: 'kept', message: null };

test.each([
  {
    source: '{ object { message name child } ok }',
    data: { object: null, ok: 'ok' },
    paths: [['object']],
  },
  {
    source: '{ promised { message child } ok }',
    data: { promised: null, ok: 'ok' },
    paths: [['promised']],
  },
  { source: '{ required { message child } ok }', data: null, paths: [['required']] },
  {
    source: '{ property { message name child } ok }',
    data: { property: null, ok: 'ok' },
    paths: [['property']],
  },
  {
    source: '{ rows: properties { message name } }',
    data: { rows: [kept, null] },
    paths: [['rows', 1]],
  },
  {
    source: '{ list { message name child } }',
    data: { list: [{ ...kept, child: 'ran' }, null, null] },
    paths: [
      ['list', 1],
      ['list', 2],
    ],
    calls: ['Thing.child'],
  },
  {
    source: '{ requiredItems { message name } ok }',
    data: { requiredItems: null, ok: 'ok' },
    paths: [['requiredItems', 1]],
  },
  {
    source: '{ wholeList { message } ok }',
    data: { wholeList: null, ok: 'ok' },
    paths: [['wholeList']],
  },
  {
    source: '{ node { message ... on Thing { name child } } }',
    data: { node: null },
    paths: [['node']],
  },
  {
    source: '{ either { ... on Thing { message child } ... on Checked { message child } } }',
    data: { either: null },
    paths: [['either']],
  },
  { source: '{ checked { message child } }', data: { checked: null }, paths: [['checked']] },
  {
    source: '{ color any text ok }',
    data: { color: null, any: null, text: null, ok: 'ok' },
    paths: [['color'], ['any'], ['text']],
  },
  { source: '{ text }', data: { text: null }, paths: [['text']] },
  {
    source: 'mutation { guarded { message child } after }',
    data: { guarded: null, after: 'ran' },
    paths: [['guarded']],
    calls: ['Mutation.after'],
  },
])(
  'treats a returned Error as a field error in $source',
  async ({ source, data, paths, calls: expectedCalls }) => {
    for (const library of [stock, shim]) {
      const calls: string[] = [];
      const execute = library.execute as typeof stock.execute;
      const result = await execute({
        schema: build(library, calls),
        document: library.parse(source) as stock.DocumentNode,
        rootValue: root,
      });
      expect(result.data).toEqual(data);
      expect(result.errors?.map(({ message, path }) => ({ message, path }))).toEqual(
        paths.map(path => ({ message: 'denied', path })),
      );
      for (const error of result.errors!) expect(error.originalError).toBe(denied);
      expect(calls).toEqual(expectedCalls ?? []);
    }
  },
);

test('rejects an iterable Error before adapting a checked list', async () => {
  const calls: string[] = [];
  const iterable = Object.assign(new Error('iterable'), {
    *[Symbol.iterator]() {
      calls.push('iterator');
      yield {};
    },
    async *[Symbol.asyncIterator]() {
      calls.push('asyncIterator');
      yield {};
    },
  });
  const schema = build(shim, calls, iterable) as unknown as shim.GraphQLSchema;
  const result = await shim.execute({ schema, document: shim.parse('{ adapted { child } }') });
  expect(result.data).toEqual({ adapted: null });
  expect(result.errors).toMatchObject([{ message: 'iterable', path: ['adapted'] }]);
  expect(result.errors![0].originalError).toBe(iterable);
  expect(calls).toEqual([]);
});

test.each(['source', 'event', 'resolved'])(
  'preserves returned subscription errors for %s',
  async field => {
    for (const library of [stock, shim]) {
      const calls: string[] = [];
      const subscribe = library.subscribe as typeof stock.subscribe;
      const document = library.parse(
        'subscription { alias: ' + field + ' { message child } }',
      ) as stock.DocumentNode;
      const result = await subscribe({ schema: build(library, calls), document });
      expect(Symbol.asyncIterator in result).toBe(field !== 'source');
      const first =
        Symbol.asyncIterator in result
          ? ((await result.next()).value as stock.ExecutionResult)
          : result;
      if (Symbol.asyncIterator in result) await result.return?.(undefined);
      expect(first.data).toEqual(field === 'source' ? undefined : { alias: null });
      expect(first.errors).toHaveLength(1);
      expect(first.errors![0].message).toBe('denied');
      expect(first.errors![0].path).toEqual(['alias']);
      expect(first.errors![0].originalError).toBe(denied);
      expect(calls).toEqual([]);
    }
  },
);

test.each([
  {
    source: '{ ok ... @defer { object { message child } } }',
    data: { ok: 'ok' },
    paths: [['object']],
    calls: [],
  },
  {
    source: '{ list @stream(initialCount: 0) { message name child } }',
    data: { list: [] },
    paths: [
      ['list', 1],
      ['list', 2],
    ],
    calls: ['Thing.child'],
  },
])(
  'preserves returned error paths in $source',
  async ({ source, data, paths, calls: expectedCalls }) => {
    const calls: string[] = [];
    const schema = build(shim, calls) as unknown as shim.GraphQLSchema;
    const result = await shim.experimentalExecuteIncrementally({
      schema,
      document: shim.parse(source),
    });
    if (!('initialResult' in result)) throw new Error('Expected incremental delivery.');
    expect(result.initialResult.data).toEqual(data);
    const errors = [];
    const outputs = [];
    for await (const payload of result.subsequentResults) {
      for (const patch of payload.incremental ?? []) {
        outputs.push(patch.data ?? patch.items);
        for (const error of patch.errors ?? []) {
          expect(error).toBeInstanceOf(shim.GraphQLError);
          expect((error as shim.GraphQLError).originalError).toBe(denied);
          errors.push({ message: error.message, path: error.path });
        }
      }
    }
    expect(outputs).toEqual(
      source.includes('@defer') ? [{ object: null }] : [[{ ...kept, child: 'ran' }, null, null]],
    );
    expect(errors).toEqual(paths.map(path => ({ message: 'denied', path })));
    expect(calls).toEqual(expectedCalls);
  },
);

test('preserves an explicit path on a returned field error', () => {
  const cause = new shim.GraphQLError('denied', {
    path: ['supplied', 0],
    extensions: { code: 'FORBIDDEN' },
  });
  const schema = shim.buildSchema('type Query { value: String }');
  const result = shim.executeSync({
    schema,
    document: shim.parse('{ alias: value }'),
    rootValue: { value: cause },
  });
  expect(result.data).toEqual({ alias: null });
  expect(result.errors).toMatchObject([
    { message: 'denied', path: ['supplied', 0], extensions: { code: 'FORBIDDEN' } },
  ]);
  expect(result.errors![0].originalError).toBe(cause);
});

test.each([false, true])('stops at a required item error with isTypeOf=%s', async checked => {
  const Item = new shim.GraphQLObjectType({
    name: 'Item',
    fields: { value: { type: shim.GraphQLString } },
    isTypeOf: checked ? () => true : undefined,
  });
  const type = new shim.GraphQLList(new shim.GraphQLNonNull(Item));
  const query = new shim.GraphQLObjectType({
    name: 'Query',
    fields: {
      rows: {
        type,
        resolve: function* () {
          yield denied;
          throw new Error('pulled past failure');
        },
      },
      bad: { type, resolve: () => ({ [Symbol.iterator]: undefined }) },
      stored: { type, resolve: () => [denied, Promise.reject(new Error('discarded'))] },
    },
  });
  const result = await shim.execute({
    schema: new shim.GraphQLSchema({ query }),
    document: shim.parse('{ rows { value } bad { value } stored { value } }'),
  });
  expect(result.data).toEqual({ rows: null, bad: null, stored: null });
  expect(result.errors?.map(error => error.path)).toEqual([['rows', 0], ['bad'], ['stored', 0]]);
  expect(result.errors?.[0]?.originalError).toBe(denied);
});

test('only inherits resolver extensions from Error instances', async () => {
  const schema = shim.buildSchema(
    'type Query { a: String b: String } type Subscription { event: String }',
  );
  const cause = { message: 'm', extensions: { internal: 'sql: ...' } };
  const fail = () => {
    throw cause;
  };
  const result = await shim.execute({
    schema,
    document: shim.parse('{ a b }'),
    rootValue: { a: fail, b: () => Promise.reject(cause) },
  });
  expect(result.errors?.map(error => error.extensions)).toEqual([
    { coordinate: 'Query.a' },
    { coordinate: 'Query.b' },
  ]);
  schema.getSubscriptionType()!.getFields().event.subscribe = fail;
  const subscription = await shim.subscribe({
    schema,
    document: shim.parse('subscription { event }'),
  });
  if (!('errors' in subscription)) throw new Error('Expected source failure.');
  expect(subscription.errors?.[0].extensions).toEqual({});
});

test.each([false, true])(
  'contains inspection errors in returned Errors (promised: %s)',
  async deferred => {
    const schema = shim.buildSchema('type Query { bad: String ok: String }');
    const failure = new Error('extensions failed');
    const error = Object.defineProperty(new Error('denied'), 'extensions', {
      get() {
        throw failure;
      },
    });
    const result = await shim.execute({
      schema,
      document: shim.parse('{ bad ok }'),
      rootValue: { bad: deferred ? Promise.resolve(error) : error, ok: 'safe' },
    });
    expect(result.data).toEqual({ bad: null, ok: 'safe' });
    expect(result.errors?.[0].path).toEqual(['bad']);
    expect(result.errors?.[0].originalError).toBe(failure);
  },
);
