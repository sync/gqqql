import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { Kind } from '@gqqql/ast';
import { parse } from '@gqqql/query-parser';
import { schemaFromSDL } from '@gqqql/schema';
import { parseSchema } from '@gqqql/schema-parser';
import { expect, it, vi } from 'vitest';
import {
  execute,
  fieldFailure,
  lazy,
  plan,
  subscribe,
  type BatchResolver,
  type PlainFieldResolver,
  type ResolverField,
  type ResponsePath,
} from '../index';
import {
  collectFields,
  collectIncrementalFields,
  directScopeFields,
  streamSuppressed,
} from '../plan';
import { operationCost, subscriptionEventDeadline } from '../integration';
import { operationDeadline } from '../deadline';

const schema = buildTestSchema(`
  type Query { items: [Item], item: Item }
  type Mutation { first: Item, second: Boolean! }
  type Subscription { item: Item }
  type Item { id: ID!, required: Boolean!, label(prefix: String = "!"): String, waiting: String, nested: Item }
`);

it('builds independent plans and collects conditional fields with request variables', () => {
  const document = parse(`
    query Read($show: Boolean!) { items { id ...Labels @include(if: $show) } }
    fragment Labels on Item { label }
  `);
  const field = vi.fn(
    (parent: unknown, args: Readonly<Record<string, unknown>>) =>
      `${args.prefix}${(parent as { id: number }).id}`,
  );
  const request = {
    schema,
    document,
    root: { items: [{ id: 1 }, { id: 2 }] },
    resolvers: { 'Item.label': field },
  };
  expect(plan(schema, document)).not.toBe(plan(schema, document, 'Read'));
  expect(execute({ ...request, variables: { show: false } })).toEqual({
    data: { items: [{ id: '1' }, { id: '2' }] },
  });
  expect(field).not.toHaveBeenCalled();
  expect(execute({ ...request, variables: { show: true } })).toEqual({
    data: {
      items: [
        { id: '1', label: '!1' },
        { id: '2', label: '!2' },
      ],
    },
  });
  expect(execute({ ...request, variables: { show: false } })).toEqual({
    data: { items: [{ id: '1' }, { id: '2' }] },
  });
  expect(field).toHaveBeenCalledTimes(2);
});

it('collects ordered breadth groups per request with merged fragments, live arguments and errors', async () => {
  const document = parse(`
    query Read($prefix: String) {
      item {
        first: label(prefix: $prefix)
        branch: nested { id }
        ...Details
        last: waiting @include(if: true)
        ...Details
      }
    }
    fragment Details on Item {
      branch: nested { shown: label(prefix: $prefix) }
      ... on Item { middle: waiting }
    }
  `);
  const operation = plan(schema, document);
  const [item] = collectFields(operation, operation.root, operation.rootType, {});
  const scope = item.children!;
  const type = item.namedReturnType;
  if (type?.kind !== Kind.ObjectType) throw Error('Expected an object type');
  const scheduled = collectFields(operation, scope, type, {});
  expect(scheduled.map(field => field.responseKey)).toEqual(['first', 'branch', 'middle', 'last']);
  expect(scheduled[1].mergedNodes).toHaveLength(2);
  const staged = collectIncrementalFields(operation, scope, type, {});
  expect(streamSuppressed(staged.fields[1])).toBe(true);
  expect(streamSuppressed(scheduled[1])).toBeUndefined();

  const root = { item: { nested: { id: 'n' } } };
  for (const prefix of ['one', 'two']) {
    const result = await execute({
      schema,
      document,
      root,
      variables: { prefix },
      resolvers: {
        'Item.label': (_parent, args) => args.prefix,
        'Item.waiting': () => {
          throw Error('waiting failed');
        },
      },
    });
    expect(JSON.stringify(result.data)).toBe(
      JSON.stringify({
        item: { first: prefix, branch: { id: 'n', shown: prefix }, middle: null, last: null },
      }),
    );
    expect(result.errors?.map(error => error.path)).toEqual([
      ['item', 'middle'],
      ['item', 'last'],
    ]);
  }
});

it('keeps the public plan and lazily exposed scope view on their original shapes', async () => {
  const document = parse(`
    { a: item { ...Part } b: item { ...Part } }
    fragment Part on Item { nested { id } }
  `);
  const publicPlan = plan(schema, document);
  expect(publicPlan.scopes.rest.get(publicPlan.operation.selectionSet)?.scope).toBe(
    publicPlan.root,
  );
  expect(Object.keys(publicPlan.root)).toEqual(['sets', 'concrete']);

  const views: NonNullable<ResolverField['children']>[] = [];
  const info: ResolverField[] = [];
  const result = await execute({
    schema,
    document,
    root: { item: { nested: { id: 'i' } } },
    resolvers: {
      'Item.nested': (parent, _, _context, field) => {
        info.push(field);
        return (parent as { nested: unknown }).nested;
      },
    },
  });
  expect(JSON.stringify(result.data)).toBe('{"a":{"nested":{"id":"i"}},"b":{"nested":{"id":"i"}}}');
  for (const field of info) views.push(field.children!);
  expect(views).toHaveLength(2);
  expect(views[0]).toBe(views[1]);
  expect(Object.getPrototypeOf(views[0])).toBe(Object.prototype);
  expect(Object.keys(views[0])).toEqual(['sets', 'concrete']);
  expect(views[0].concrete).toBeInstanceOf(WeakMap);
  expect(info[0].path()).toEqual(['a', 'nested']);
  expect(info[1].path()).toEqual(['b', 'nested']);
});

it('reuses a direct group on fallback while keeping the public selection records', () => {
  const operation = plan(schema, parse('{ a: item { id } b: item { id } }'));
  const { root, rootType } = operation;
  const direct = directScopeFields(operation, root, rootType)!;
  expect(collectFields(operation, root, rootType, {})).toBe(direct);
  const sets = root.concrete.get(rootType)!;
  expect(sets.get(root.sets[0])).toEqual(direct.map(field => ({ field, directives: [] })));
  expect(collectFields(operation, root, rootType, {})).toBe(direct);
});

it('uses the costed root group once and charges every selected alias before a mutation writes', () => {
  const schema = buildTestSchema('type Query { value: Int } type Mutation { write: Int }');
  const document = parse('mutation($last: Boolean!) { a: write b: write @include(if: $last) }');
  const write = vi.fn(() => 1);
  const request = {
    schema,
    document,
    plainResolvers: { 'Mutation.write': write },
    [operationCost]: 1,
  };
  expect(execute({ ...request, variables: { last: true } })).toMatchObject({
    errors: [{ extensions: { code: 'OPERATION_LIMIT_EXCEEDED' } }],
  });
  expect(write).not.toHaveBeenCalled();
  expect(execute({ ...request, variables: { last: false } })).toEqual({ data: { a: 1 } });
  expect(write).toHaveBeenCalledOnce();
});

it('bounds policy preparation over cyclic fragments in an unvalidated document', () => {
  const schema = schemaFromSDL(parseSchema('type Query { q: Query n(ids: [ID]): Int }'), {
    fieldPolicies: { 'Query.n': { bulkIds: { argument: 'ids' } } },
  });
  const document = parse('{ q { ...F } } fragment F on Query { n q { ...F } }');
  const unbounded = { schema, document, root: {}, [operationCost]: Infinity };
  const bounded = { ...unbounded, [operationCost]: 100 };
  expect(execute(unbounded)).toEqual({ data: { q: null } });
  expect(execute(bounded)).toMatchObject({
    errors: [{ extensions: { code: 'OPERATION_LIMIT_EXCEEDED' } }],
  });
});

it('shares field metadata only for the same schema and concrete field', () => {
  const first = buildTestSchema('type Query { value: String }');
  const second = buildTestSchema('type Query { value: Int! }');
  for (const [current, expectedType, nullable, value] of [
    [first, 'String', true, 'first'],
    [second, 'Int', false, 42],
    [first, 'String', true, 'again'],
  ] as const) {
    const resolve = vi.fn((_parent, _args, _context, field: ResolverField) => {
      expect(field.coordinate).toBe('Query.value');
      expect(field.namedReturnType).toBe(current.types.get(expectedType));
      expect(field.nullable).toBe(nullable);
      return value;
    });
    expect(
      execute({
        schema: current,
        document: parse('{ alias: value kind: __typename }'),
        resolvers: { 'Query.value': resolve },
      }),
    ).toEqual({ data: { alias: value, kind: 'Query' } });
    expect(resolve).toHaveBeenCalledOnce();
  }
});

it('keeps live root bindings and resumes a prepared leaf column without rereading it', async () => {
  const schema = buildTestSchema(`
    type Query { touch: Int!, card: Card!, rows(limit: Int!): [Row!]! }
    type Card { value: Int! }
    type Row { value: Int!, title: String! }
  `);
  const document = parse(
    'query Read($n: Int!) { touch card { value } roster: rows(limit: $n) { value title } }',
  );
  const trace: string[] = [];
  function title(this: unknown, _args: unknown, _context: unknown, info: ResolverField) {
    expect(this).toBe(first);
    expect(info.path()).toEqual(['roster', 0, 'title']);
    trace.push('method');
    return 'first';
  }
  const first = {
    value: Promise.resolve(7),
    get title() {
      trace.push('read method');
      return title;
    },
  };
  function staleRows(): unknown {
    throw Error('stale root binding');
  }
  function rows(_parent: unknown, args: Readonly<Record<string, unknown>>): unknown {
    trace.push('rows:' + args.limit);
    return [first, { value: 8, title: 'second' }];
  }
  const request = {
    schema,
    document,
    variables: { n: 2 },
    root: {},
    plainResolvers: {
      'Query.touch': () => {
        trace.push('touch');
        request.plainResolvers['Query.rows'] = rows;
        return 1;
      },
      'Query.card': () => ({ value: 9 }),
      'Query.rows': rows,
      get 'Row.value'() {
        trace.push('lookup');
        return (row: unknown) => {
          trace.push('value');
          return (row as { value: unknown }).value;
        };
      },
    },
  };
  for (let i = 0; i < 3; i++) {
    trace.length = 0;
    request.plainResolvers['Query.rows'] = staleRows;
    expect(await execute(request)).toEqual({
      data: {
        touch: 1,
        card: { value: 9 },
        roster: [
          { value: 7, title: 'first' },
          { value: 8, title: 'second' },
        ],
      },
    });
    expect(trace).toEqual(['touch', 'rows:2', 'lookup', 'value', 'value', 'read method', 'method']);
  }
});

it('keeps strict subscription root collection separate from ordinary schedules', () => {
  const document = parse('subscription { item { id } missing }');
  const operation = plan(schema, document);
  for (let request = 0; request < 3; request++) {
    expect(
      collectFields(operation, operation.root, operation.rootType, {}).map(field => field.name),
    ).toEqual(['item']);
  }
  expect(() => collectFields(operation, operation.root, operation.rootType, {}, true)).toThrow(
    expect.objectContaining({
      message: 'Undefined subscription root field "Subscription.missing".',
    }),
  );
});

it('reports the response and input paths for a mixed argument on plan reuse', () => {
  const argumentSchema = buildTestSchema('type Query { value(items: [Int!]): Int }');
  const document = parse('query($n: Int) { alias: value(items: [$n, false]) }');
  const resolver = vi.fn(() => 1);
  const request = { schema: argumentSchema, document, resolvers: { 'Query.value': resolver } };
  for (const [variables, message, inputPath] of [
    [{ n: 1 }, 'Expected an input value of type "Int".', ['items', 1]],
    [{ n: null }, 'Expected a non-null input value.', ['items', 0]],
  ] as const) {
    expect(execute({ ...request, variables })).toEqual({
      data: { alias: null },
      errors: [{ message, path: ['alias'], extensions: { inputPath, coordinate: 'Query.value' } }],
    });
  }
  expect(resolver).not.toHaveBeenCalled();
});

it('keeps wide root schedules ordered and reads argument variables and resolvers on each request', () => {
  const schema = buildTestSchema('type Query { value(n: Int!): Int }');
  const names = ['__proto__', ...Array.from({ length: 15 }, (_, index) => 'row' + index)];
  const document = parse(
    'query($n: Int!) { ' + names.map(name => name + ': value(n: $n)').join(' ') + ' }',
  );
  for (const n of [1, 2, 3]) {
    const result = execute({
      schema,
      document,
      variables: { n },
      resolvers: { 'Query.value': (_parent, args) => Number(args.n) + n },
    });
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        data: Object.fromEntries(names.map(name => [name, n * 2])),
      }),
    );
  }
});

it('dispatches each merged wide root key once before and after recipe admission', async () => {
  const names = ['__proto__', ...Array.from({ length: 16 }, (_, i) => 'q' + i)];
  const document = parse(
    '{' + names.map(name => name + ': item { id }').join(' ') + ' q0: item { label } }',
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    const seen: string[] = [];
    const result = await execute({
      schema,
      document,
      resolvers: {
        'Query.item': (_, __, ___, field) => {
          seen.push(field.responseKey);
          return Promise.resolve({ id: String(attempt), label: 'extra' });
        },
      },
    });
    expect(seen).toEqual(names);
    expect(Object.keys(result.data!)).toEqual(names);
    expect(result.data!.q0).toEqual({ id: String(attempt), label: 'extra' });
    expect(result.data!.__proto__).toEqual({ id: String(attempt) });
  }
});

it('reevaluates directives and merges repeated response keys at a wide root', () => {
  const fields = Array.from({ length: 16 }, (_, index) => 'row' + index + ': item { id }');
  const document = parse(
    'query($show: Boolean!) { ' +
      fields.join(' ') +
      ' row0: item { label } conditional: item @include(if: $show) { id } }',
  );
  const root = { item: { id: 'x', label: 'merged' } };
  for (const show of [false, true, false]) {
    const result = execute({ schema, document, root, variables: { show } });
    expect(result).toEqual({
      data: {
        ...Object.fromEntries(fields.map((_, index) => ['row' + index, { id: 'x' }])),
        row0: { id: 'x', label: 'merged' },
        ...(show ? { conditional: { id: 'x' } } : {}),
      },
    });
  }
});

it('reevaluates a nested variable selection after the root field schedule warms', () => {
  const document = parse(`
    query($show: Boolean!) {
      item { id ...Details }
      other: item { id }
    }
    fragment Details on Item {
      label @include(if: $show)
    }
  `);
  const root = { item: { id: 'item', label: 'visible' } };
  for (const show of [false, true, false, true]) {
    expect(execute({ schema, document, root, variables: { show } })).toEqual({
      data: {
        item: { id: 'item', ...(show ? { label: 'visible' } : {}) },
        other: { id: 'item' },
      },
    });
  }
});

it('keeps concrete argument defaults separate for a shared selection node', () => {
  const schema = buildTestSchema(`
    type Query { items: [Item!]! }
    interface Item { value(n: Int = 0): Int }
    type First implements Item { value(n: Int = 1): Int }
    type Second implements Item { value(n: Int = 2): Int }
  `);
  const document = parse('{ items { value } }');
  const resolve = (_parent: unknown, args: Readonly<Record<string, unknown>>) => args.n;
  const request = {
    schema,
    document,
    resolvers: { 'First.value': resolve, 'Second.value': resolve },
  };
  for (const types of [
    ['First', 'Second'],
    ['Second', 'First'],
  ]) {
    expect(
      execute({ ...request, root: { items: types.map(__typename => ({ __typename })) } }),
    ).toEqual({
      data: { items: types.map(type => ({ value: type === 'First' ? 1 : 2 })) },
    });
  }
});

it('completes a metadata-free leaf root once across sync, async and failure outcomes', async () => {
  const rootSchema = buildTestSchema('type Query { value: Int! }');
  const document = parse('{ __proto__: value }');
  const parent = { id: 'root' };
  const context = { user: 'viewer' };
  const resolver = vi.fn<() => unknown>();
  const request = {
    schema: rootSchema,
    document,
    root: parent,
    context,
    plainResolvers: { 'Query.value': resolver },
  };

  resolver.mockReturnValueOnce(3);
  const sync = execute(request);
  expect(JSON.stringify(sync)).toBe('{"data":{"__proto__":3}}');
  expect(Object.getPrototypeOf((sync as { data: object }).data)).toBeNull();
  expect(resolver).toHaveBeenLastCalledWith(parent, expect.anything(), context);

  resolver.mockReturnValueOnce(Promise.resolve(4));
  expect(JSON.stringify(await execute(request))).toBe('{"data":{"__proto__":4}}');
  resolver.mockReturnValueOnce(lazy(() => [5], 0));
  expect(JSON.stringify(await execute(request))).toBe('{"data":{"__proto__":5}}');

  resolver.mockImplementationOnce(() => {
    throw Error('failed');
  });
  expect(await execute(request)).toEqual({
    data: null,
    errors: [{ message: 'failed', path: ['__proto__'], extensions: { coordinate: 'Query.value' } }],
  });
  expect(resolver).toHaveBeenCalledTimes(4);
});

it('reads the live plain resolver registry on a prepared root entry', async () => {
  const schema = buildTestSchema('type Query { value: Int! }');
  const document = parse('{ value }');
  const resolver = vi.fn(
    (_root: unknown, _args: Readonly<Record<string, unknown>>, context: number) => context,
  );
  const load = vi.fn<() => PlainFieldResolver<unknown, Record<string, unknown>, number>>(
    () => resolver,
  );
  const plainResolvers = {
    get 'Query.value'() {
      return load();
    },
  };
  expect(execute({ schema, document, plainResolvers, context: 1 })).toEqual({ data: { value: 1 } });
  const replacement = vi.fn(() => Promise.resolve(2));
  load.mockReturnValueOnce(replacement);
  expect(await execute({ schema, document, plainResolvers, context: 3 })).toEqual({
    data: { value: 2 },
  });
  expect(load).toHaveBeenCalledTimes(2);
  expect(resolver).toHaveBeenCalledTimes(1);
  expect(replacement).toHaveBeenCalledTimes(1);
  expect(
    execute({ schema, document, plainResolvers, resolvers: { 'Query.value': () => 4 } }),
  ).toEqual({ data: { value: 4 } });
});

it('checks each replacement document and validation mode independently of a cached plan', () => {
  const schema = buildTestSchema('type Query { value: Int }');
  const first = { schema, document: { ...parse('query First { value }') }, root: { value: 1 } };
  for (let i = 0; i < 2; i++) expect(execute(first)).toEqual({ data: { value: 1 } });
  expect(execute({ ...first, operationName: 'Second' })).toEqual({
    errors: [{ message: 'Unknown operation.' }],
  });

  const second = { ...first, document: { ...parse('query Second { alias: value }') } };
  expect(execute(second)).toEqual({ data: { alias: 1 } });
  expect(execute({ ...second, operationName: 'First' })).toEqual({
    errors: [{ message: 'Unknown operation.' }],
  });

  const third = { ...first, document: { ...parse('query Third { absent }') } };
  expect(execute(third)).toEqual({ data: {} });
  expect(execute({ ...third, validate: true })).toMatchObject({ errors: [expect.any(Object)] });

  const definitions = [
    ...third.document.definitions,
    ...parseSchema('type Extra { value: Int }').definitions,
  ];
  expect(
    execute({ ...first, document: { kind: Kind.Document, definitions }, operationName: 'First' }),
  ).toEqual({
    errors: [{ message: 'A request document may contain only executable definitions.' }],
  });
});

it('keeps variable and scalar coercion on the prepared entry boundary', () => {
  const schema = buildTestSchema('scalar Value type Query { value: Value! }');
  const document = parse('{ value }');
  const plainResolvers = { 'Query.value': vi.fn(() => 1) };
  const custom = (value: string) => new Map([['Value', { coerceResult: () => value }]]);
  expect(execute({ schema, document, plainResolvers })).toMatchObject({
    data: null,
    errors: [{ path: ['value'] }],
  });
  expect(execute({ schema, document, plainResolvers, scalars: custom('first') })).toEqual({
    data: { value: 'first' },
  });
  expect(execute({ schema, document, plainResolvers, scalars: custom('second') })).toEqual({
    data: { value: 'second' },
  });
  const required = parse('query($required: Int!) { value }');
  expect(execute({ schema, document: required, plainResolvers })).toMatchObject({
    errors: [{ extensions: { inputPath: ['required'] } }],
  });
  expect(plainResolvers['Query.value']).toHaveBeenCalledTimes(3);
});

it('skips scalar lookups for a plain built-in root across registry changes', () => {
  const schema = buildTestSchema('scalar Date type Query { id: ID! }');
  const document = parse('{ id }');
  const plainResolvers = { 'Query.id': vi.fn(() => 12n) };
  for (const names of [[], ['Date'], ['ID']]) {
    const scalars = new Map(names.map(name => [name, { coerceResult: () => 'ignored' }]));
    const get = vi.spyOn(scalars, 'get');
    expect(execute({ schema, document, plainResolvers, scalars })).toEqual({ data: { id: '12' } });
    expect(get).not.toHaveBeenCalled();
  }
  expect(plainResolvers['Query.id']).toHaveBeenCalledTimes(3);
});

it('hands a captured plain thenable to breadth and suppresses later scalar hooks', async () => {
  const schema = buildTestSchema(`
    scalar Token
    type Query { rows: [Row!] }
    type Row { a: Token!, b: Token! }
  `);
  const trace: string[] = [];
  const result = execute({
    schema,
    document: parse('{ rows { a b } }'),
    root: { rows: [0, 1, 2, 3] },
    scalars: new Map([
      [
        'Token',
        {
          coerceResult(value: unknown) {
            trace.push('coerce ' + value);
            if (value === 'a2') throw Error('invalid token');
            return value;
          },
        },
      ],
    ]),
    plainResolvers: {
      get 'Row.a'() {
        return (row: unknown) => {
          trace.push('a ' + row);
          if (row === 1) {
            return {
              get then() {
                return (_resolve: (value: unknown) => void, reject: (error: Error) => void) => {
                  trace.push('subscribe');
                  reject(Error('suppressed'));
                };
              },
            };
          }
          return 'a' + row;
        };
      },
      'Row.b': () => {
        trace.push('b');
        return 'b0';
      },
    },
  });
  expect(await result).toEqual({
    data: { rows: null },
    errors: [
      {
        message: 'Scalar "Token" rejected the value.',
        path: ['rows', 2, 'a'],
        extensions: { coordinate: 'Row.a' },
      },
    ],
  });
  expect(trace).toEqual(['a 0', 'coerce a0', 'a 1', 'a 2', 'coerce a2', 'subscribe']);
});

it('honors cancellation and selected resolver precedence for a plain scalar root', async () => {
  const schema = buildTestSchema('type Query { value: Int other: Int }');
  const controller = new AbortController();
  const waiting = deferredPromise<number>();
  const plain = vi.fn(() => waiting.promise);
  const request = {
    schema,
    document: parse('{ value }'),
    signal: controller.signal,
    plainResolvers: { 'Query.value': plain },
    root: { value: 99 },
    resolvers: { 'Query.other': () => 98 },
  };
  const result = execute(request);
  controller.abort();
  expect(await result).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  waiting.reject(new Error('late result'));
  expect(plain).toHaveBeenCalledTimes(1);
  expect(execute(request)).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect(
    execute({ ...request, document: parse('query($required: Int!) { value }') }),
  ).toMatchObject({
    errors: [{ extensions: { inputPath: ['required'] } }],
  });
  expect(plain).toHaveBeenCalledTimes(1);

  const explicit = vi.fn(() => 7);
  const batch = vi.fn(() => [8]);
  const live = { ...request, signal: undefined, resolvers: { 'Query.value': explicit } };
  expect(execute(live)).toEqual({ data: { value: 7 } });
  expect(execute({ ...live, batchResolvers: { 'Query.value': batch } })).toEqual({
    data: { value: 8 },
  });
  expect(explicit).toHaveBeenCalledTimes(1);
  expect(batch).toHaveBeenCalledTimes(1);
  expect(plain).toHaveBeenCalledTimes(1);
});

it('keeps nullable values, indexed errors and live siblings in a resumed plain column', async () => {
  const schema = buildTestSchema('type Query { rows: [Row] } type Row { value: Int other: Int }');
  const waiting = deferredPromise<number[]>();
  const value = vi.fn((parent: unknown) => {
    if (parent === 1) return null;
    if (parent === 2) throw Error('Invalid row');
    return parent;
  });
  const result = execute({
    schema,
    document: parse('{ rows { value other } }'),
    root: { rows: waiting.promise },
    plainResolvers: { 'Row.value': value, 'Row.other': parent => parent },
  });
  waiting.resolve([0, 1, 2, 3]);
  expect(await result).toMatchObject({
    data: {
      rows: [
        { value: 0, other: 0 },
        { value: null, other: 1 },
        { value: null, other: 2 },
        { value: 3, other: 3 },
      ],
    },
    errors: [{ message: 'Invalid row', path: ['rows', 2, 'value'] }],
  });
  expect(value.mock.calls).toEqual([
    [0, {}, undefined],
    [1, {}, undefined],
    [2, {}, undefined],
    [3, {}, undefined],
  ]);
});

it('keeps retained field paths and signals usable after returning the result', async () => {
  const views: ResolverField[] = [];
  const result = await execute({
    schema,
    document: parse('{ alias: items { label } }'),
    root: { items: [{ label: 'first' }, { label: 'second' }] },
    resolvers: {
      'Item.label': (parent, _args, _context, field) => {
        views.push(field);
        return Promise.resolve((parent as { label: string }).label);
      },
    },
  });
  expect(result).toEqual({ data: { alias: [{ label: 'first' }, { label: 'second' }] } });
  const [first, second] = views;
  expect(first).not.toBe(second);
  expect(first.path()).toEqual(['alias', 0, 'label']);
  expect(second.path()).toEqual(['alias', 1, 'label']);
  expect(first.signalAt(0)).toBe(first.signal);
  expect(first.signal).not.toBe(second.signal);
  expect(first.signal.aborted).toBe(false);
});

it('shares inherited field info and keeps signal reads tied to the receiver', () => {
  const views: ResolverField[] = [];
  execute({
    schema,
    document: parse('{ items { caption: label } }'),
    root: { items: [{ label: 'first' }, { label: 'second' }] },
    resolvers: {
      'Item.label': (parent, _args, _context, field) => {
        views.push(field);
        return (parent as { label: string }).label;
      },
    },
  });
  const [first, second] = views;
  expect(first.responseKey).toBe('caption');
  expect(Object.getPrototypeOf(first)).toBe(Object.getPrototypeOf(second));
  expect(first.path).toBe(second.path);
  expect(first.path.call(second)).toEqual(['items', 1, 'caption']);
  expect(first.signalAt.call(second, 0)).toBe(second.signal);
  expect(Reflect.ownKeys(first)).toEqual([]);
  expect({ ...first }).toEqual({});
  expect(Reflect.set(first, 'responseKey', 'changed')).toBe(false);
  expect(first.responseKey).toBe('caption');
  expect(() => Reflect.apply(first.path, undefined, [])).toThrow(TypeError);
  expect(() => Reflect.apply(first.signalAt, Object.create(first), [0])).toThrow(TypeError);
  const original = first.signal;
  expect(first.signalAt(0)).toBe(original);
  const replacement = new AbortController().signal;
  first.signalAt = () => replacement;
  expect(first.signal).toBe(replacement);
  expect(second.signal).not.toBe(replacement);
});

it('batches synchronous lazy values and treats application objects as ordinary fields', () => {
  const load = vi.fn((ids: readonly unknown[]) => ids.map(id => 'Item ' + id));
  const result = execute({
    schema,
    document: parse('{ items { id label } }'),
    root: { items: [{ id: '1' }, { id: '2', typeName: '__Type', read: () => 'wrong' }] },
    batchResolvers: {
      'Item.label': (field, parents) => {
        expect(Object.keys(field)).toEqual([]);
        expect(field.path(1)).toEqual(['items', 1, 'label']);
        return parents.map(parent => lazy(load, (parent as { id: string }).id));
      },
    },
  });
  expect(result).toEqual({
    data: {
      items: [
        { id: '1', label: 'Item 1' },
        { id: '2', label: 'Item 2' },
      ],
    },
  });
  expect(load).toHaveBeenCalledExactlyOnceWith(['1', '2'], undefined, expect.any(AbortSignal));
});

it('invokes a default method once with its receiver and field metadata', () => {
  const context = { name: 'ctx' };
  const item = {
    id: 'first',
    get label() {
      return function (
        this: { id: string },
        args: Readonly<Record<string, unknown>>,
        actual: unknown,
        field: ResolverField,
      ) {
        calls++;
        expect(actual).toBe(context);
        expect(field.path()).toEqual(['items', 0, 'label']);
        expect(() => field.path(1)).toThrow(RangeError);
        expect(field.signal).toBe(field.signalAt(0));
        expect(field.signalAt(-1)).toBe(field.signalAt(-1));
        expect(field.signalAt(-1)).not.toBe(field.signal);
        return String(args.prefix) + this.id;
      };
    },
  };
  let calls = 0;
  const unreadable = {
    get label(): string {
      throw Error('unreadable');
    },
  };
  expect(
    execute({
      schema,
      document: parse('{ items { label } }'),
      root: { items: [item, unreadable] },
      context,
    }),
  ).toEqual({
    data: { items: [{ label: '!first' }, { label: null }] },
    errors: [
      {
        message: 'unreadable',
        path: ['items', 1, 'label'],
        extensions: { coordinate: 'Item.label' },
      },
    ],
  });
  expect(calls).toBe(1);
});

it('keeps root resolver metadata usable after publishing a default subtree', () => {
  const views: ResolverField[] = [];
  const resolvers = {
    'Query.items': (_parent: unknown, _args: unknown, _context: unknown, field: ResolverField) => {
      views.push(field);
      return [{ id: 'first' }, { id: 'second' }];
    },
  };
  const request = {
    schema,
    document: parse('{ alias: items { id } }'),
    resolvers,
  };

  expect(execute(request)).toEqual({ data: { alias: [{ id: 'first' }, { id: 'second' }] } });
  expect(views).toHaveLength(1);
  const [view] = views;
  expect(view.path()).toEqual(['alias']);
  expect(view.signalAt(0)).toBe(view.signal);
  expect(view.signal.aborted).toBe(false);
});

it('completes a solitary object returned by a default method with one invocation', async () => {
  const schema = buildTestSchema(`
    type Query { row: Row! }
    type Row { child: Child! }
    type Child { value: Int! }
  `);
  const document = parse('{ row { child { alias: value } } }');
  const data = { child: { value: 7 } };
  const row = vi.fn(() => data);
  expect(execute({ schema, document, root: { row } })).toEqual({
    data: { row: { child: { alias: 7 } } },
  });
  expect(row).toHaveBeenCalledTimes(1);

  const then = vi.fn((resolve: (value: unknown) => void) => resolve(data.child));
  const suspended = vi.fn(() => Promise.resolve({ child: { then } }));
  expect(await execute({ schema, document, root: { row: suspended } })).toEqual({
    data: { row: { child: { alias: 7 } } },
  });
  expect(suspended).toHaveBeenCalledTimes(1);
  expect(then).toHaveBeenCalledTimes(1);
});

it('merges repeated response keys in a short child selection', () => {
  const schema = buildTestSchema(`
    type Query { parent: Parent! }
    type Parent { branch: Branch! }
    type Branch { first: Int!, second: Int! }
  `);
  const views: ResolverField[] = [];
  const branch = vi.fn(
    (_parent: unknown, _args: unknown, _context: unknown, field: ResolverField) => {
      views.push(field);
      return { first: 1, second: 2 };
    },
  );
  const result = execute({
    schema,
    document: parse('{ parent { alias: branch { first } alias: branch { second } } }'),
    root: { parent: {} },
    resolvers: { 'Parent.branch': branch },
  });
  expect(result).toEqual({ data: { parent: { alias: { first: 1, second: 2 } } } });
  expect(branch).toHaveBeenCalledTimes(1);
  expect(views[0].path()).toEqual(['parent', 'alias']);
});

it.each([4, 5, 8, 9])('keeps response order and merges selections at width %i', width => {
  const schema = buildTestSchema(`
    type Query { row: Row! }
    type Row { value: Int!, child: Child! }
    type Child { first: Int!, second: Int! }
  `);
  const aliases = [
    '__proto__',
    ...Array.from({ length: width - 2 }, (_, index) => 'value' + index),
  ];
  const fields = aliases.map(key => key + ': value').join(' ');
  const merged = 'branch: child { first second }';
  const direct = '{ row { ' + fields + ' ' + merged + ' } }';
  const directive =
    '{ row { ' + fields.replace(': value', ': value @include(if: true)') + ' ' + merged + ' } }';
  const fragment =
    '{ row { ' +
    fields +
    ' branch: child { first } ...Other } } ' +
    'fragment Other on Row { branch: child { second } }';
  const expected = {
    data: {
      row: { ...Object.fromEntries(aliases.map(key => [key, 3])), branch: { first: 1, second: 2 } },
    },
  };
  const child = vi.fn(() => ({ first: 1, second: 2 }));
  for (const query of [direct, directive, fragment]) {
    const result = execute({
      schema,
      document: parse(query),
      root: { row: {} },
      resolvers: { 'Row.value': () => 3, 'Row.child': child },
    });
    expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
    expect(Object.getPrototypeOf((result as { data: { row: object } }).data.row)).toBeNull();
  }
  expect(child).toHaveBeenCalledTimes(3);
});

it('publishes the shallower failure when a solitary object projection bails', () => {
  const schema = buildTestSchema(`
    type Query { row: Row! }
    type Row { child: Child!, side: Int! }
    type Child { value: Int! }
  `);
  const result = execute({
    schema,
    document: parse('{ row { child { value } side } }'),
    root: { row: { child: { value: 'invalid child' }, side: 'invalid sibling' } },
  });
  expect(result).toMatchObject({ data: null, errors: [{ path: ['row', 'side'] }] });
});

it('preserves root response order and reads a pending list field once per execution', async () => {
  const schema = buildTestSchema(`
    type Query { viewer: User! roster: [User!]! broken: [Entry!] }
    type User { name: String! }
    type Entry { id: ID! }
  `);
  const document = parse('{ person: viewer { name } roster { name } broken { key: id } }');
  const id = vi.fn(() => Promise.resolve(null));
  const readId = vi.fn(() => id);
  const viewer = vi.fn(() => ({ name: 'Ada' }));
  const executeRequest = () =>
    execute({
      schema,
      document,
      root: {
        viewer,
        roster: [{ name: 'Grace' }],
        broken: [
          {
            get id() {
              return readId();
            },
          },
        ],
      },
    });
  for (let run = 0; run < 2; run++) {
    const result = await executeRequest();
    expect(result).toMatchObject({
      data: { person: { name: 'Ada' }, roster: [{ name: 'Grace' }], broken: null },
      errors: [{ path: ['broken', 0, 'key'] }],
    });
    expect(Object.keys(result.data!)).toEqual(['person', 'roster', 'broken']);
  }
  expect(viewer).toHaveBeenCalledTimes(2);
  expect(readId).toHaveBeenCalledTimes(2);
  expect(id).toHaveBeenCalledTimes(2);
});

it('keeps deeply selected resolver coordinates on breadth', () => {
  const schema = buildTestSchema(`
    type Query { rows: [Row!]! }
    type Row { child: Child! }
    type Child { value: Int! }
  `);
  const resolve = vi.fn(() => 7);
  const resolvers = { 'Child.value': resolve };
  const result = execute({
    schema,
    document: parse('{ rows { child { alias: value } } }'),
    root: { rows: [{ child: { value: 1 } }] },
    resolvers,
  });
  expect(result).toEqual({ data: { rows: [{ child: { alias: 7 } }] } });
  expect(resolve).toHaveBeenCalledTimes(1);
});

it('keeps nested scalar failures in breadth order and suppresses dead rows', () => {
  const nullable = buildTestSchema(`
    type Query { rows: [Row] }
    type Row { child: Child }
    type Child { a: Int b: Int }
  `);
  const required = buildTestSchema(`
    type Query { rows: [Row!] }
    type Row { child: Child! }
    type Child { a: Int! b: Int! }
  `);
  const document = parse('{ rows { child { a b } } }');
  const rows = [{ child: { a: 1, b: 'bad' } }, { child: { a: 'bad', b: 2 } }];
  const first = { path: ['rows', 1, 'child', 'a'], extensions: { coordinate: 'Child.a' } };
  const second = { path: ['rows', 0, 'child', 'b'], extensions: { coordinate: 'Child.b' } };

  expect(execute({ schema: nullable, document, root: { rows } })).toMatchObject({
    data: { rows: [{ child: { a: 1, b: null } }, { child: { a: null, b: 2 } }] },
    errors: [first, second],
  });
  expect(execute({ schema: required, document, root: { rows } })).toMatchObject({
    data: { rows: null },
    errors: [first],
  });
});

it('invokes a callable default field only on the breadth path', () => {
  const schema = buildTestSchema('type Query { items: [Item] } type Item { id: ID! }');
  const calls: ResponsePath[] = [];
  const item = {
    id(_args: unknown, _context: unknown, info: ResolverField) {
      calls.push(info.path());
      return 'value';
    },
  };
  expect(execute({ schema, document: parse('{ items { id } }'), root: { items: [item] } })).toEqual(
    {
      data: { items: [{ id: 'value' }] },
    },
  );
  expect(calls).toEqual([['items', 0, 'id']]);
});

it('consumes a custom iterator in a default subtree only on fallback', () => {
  const schema = buildTestSchema(`
    type Query { rows: [Row] }
    type Row { items: [Item] }
    type Item { id: ID! }
  `);
  let iterations = 0;
  const items = [{ id: 'unused' }];
  items[Symbol.iterator] = function* (): Generator<{ id: string }, undefined, unknown> {
    iterations++;
    yield { id: 'from iterator' };
    return undefined;
  };
  expect(
    execute({ schema, document: parse('{ rows { items { id } } }'), root: { rows: [{ items }] } }),
  ).toEqual({
    data: { rows: [{ items: [{ id: 'from iterator' }] }] },
  });
  expect(iterations).toBe(1);
});

it('uses current selected resolver bindings when a document is reused', () => {
  const schema = buildTestSchema('type Query { items: [Item] } type Item { id: ID! }');
  const resolve = vi.fn(() => 'from resolver');
  const resolvers: Record<string, (() => string) | undefined> = {
    'Item.other': () => 'unselected',
  };
  const request = {
    schema,
    document: parse('{ items { id } }'),
    root: { items: [{ id: 'stored' }] },
    resolvers,
  };
  expect(execute(request)).toEqual({ data: { items: [{ id: 'stored' }] } });
  resolvers['Item.id'] = resolve;
  expect(execute(request)).toEqual({ data: { items: [{ id: 'from resolver' }] } });
  expect(resolve).toHaveBeenCalledTimes(1);
});

it('completes primitive leaf properties alongside pending values', async () => {
  const schema = buildTestSchema(`
    scalar Token
    type Query { items: [TokenItem]! }
    type TokenItem { token: Token! }
  `);
  const later = deferredPromise<string>();
  const trace: string[] = [];
  const item = (token: unknown) => ({ token });
  const result = execute({
    schema,
    document: parse('{ items { alias: token } }'),
    root: { items: [item('first'), item(later.promise), item('bad'), item('last')] },
    scalars: new Map([
      [
        'Token',
        {
          coerceResult(value) {
            trace.push('coerce ' + String(value));
            if (value === 'bad') throw new Error('Invalid token.');
            return String(value).toUpperCase();
          },
        },
      ],
    ]),
  });
  expect(trace).toEqual(['coerce first', 'coerce bad', 'coerce last']);
  later.resolve('later');
  expect(await result).toEqual({
    data: { items: [{ alias: 'FIRST' }, { alias: 'LATER' }, null, { alias: 'LAST' }] },
    errors: [
      {
        message: 'Scalar "Token" rejected the value.',
        path: ['items', 2, 'alias'],
        extensions: { coordinate: 'TokenItem.token' },
      },
    ],
  });
  expect(trace.at(-1)).toBe('coerce later');
});

it('preserves scalar property columns across coercion, methods and pending values', async () => {
  const schema = buildTestSchema(`
    type Query { rows: [Row] }
    type Row { id: ID!, name: String, score: Int, active: Boolean }
  `);
  const document = parse('{ rows { id __proto__: name score active } }');
  const reads: string[] = [];
  const rows = Array.from({ length: 8 }, (_, index) => ({
    get id() {
      if (index === 3) return '\udc00';
      if (index === 1) return 1n;
      return index;
    },
    get name() {
      if (index === 4) return '\ud800';
      if (index === 5)
        return function (this: unknown) {
          expect(this).toBe(rows[5]);
          reads.push('method:5');
          return 'method 😀';
        };
      if (index === 6) return Promise.resolve('later');
      return index === 7 ? null : 'name' + index;
    },
    get score() {
      return index === 1 ? 2147483648 : index;
    },
    get active() {
      return index === 2 ? 1 : true;
    },
  }));

  rows[Symbol.iterator] = () => rows.values();
  expect(await execute({ schema, document, root: { rows } })).toEqual({
    data: {
      rows: [
        { id: '0', ['__proto__']: 'name0', score: 0, active: true },
        { id: '1', ['__proto__']: 'name1', score: null, active: true },
        { id: '2', ['__proto__']: 'name2', score: 2, active: null },
        null,
        { id: '4', ['__proto__']: null, score: 4, active: true },
        { id: '5', ['__proto__']: 'method 😀', score: 5, active: true },
        { id: '6', ['__proto__']: 'later', score: 6, active: true },
        { id: '7', ['__proto__']: null, score: 7, active: true },
      ],
    },
    errors: [
      {
        message: 'Expected a result value of type "ID".',
        path: ['rows', 3, 'id'],
        extensions: { coordinate: 'Row.id' },
      },
      {
        message: 'Expected a result value of type "String".',
        path: ['rows', 4, '__proto__'],
        extensions: { coordinate: 'Row.name' },
      },
      {
        message: 'Expected a result value of type "Int".',
        path: ['rows', 1, 'score'],
        extensions: { coordinate: 'Row.score' },
      },
      {
        message: 'Expected a result value of type "Boolean".',
        path: ['rows', 2, 'active'],
        extensions: { coordinate: 'Row.active' },
      },
    ],
  });
  expect(reads).toEqual(['method:5']);
});

it.each(['rich', 'resumed plain'] as const)(
  'preserves callback scalar failure order and null bubbling for %s resolvers',
  async mode => {
    const schema = buildTestSchema('type Query { rows: [Row] } type Row { id: ID! score: Int }');
    const rows = [0, 1, 2];
    const id = vi.fn((parent: unknown) =>
      parent === 0 ? Promise.resolve(0) : parent === 1 ? 1.5 : 2n,
    );
    const score = vi.fn((parent: unknown) => (parent === 0 ? 2147483648 : 2));
    const callbacks = { 'Row.id': id, 'Row.score': score };
    const options = mode === 'rich' ? { resolvers: callbacks } : { plainResolvers: callbacks };
    expect(
      await execute({
        schema,
        document: parse('{ rows { key: id points: score } }'),
        root: { rows },
        ...options,
      }),
    ).toEqual({
      data: { rows: [{ key: '0', points: null }, null, { key: '2', points: 2 }] },
      errors: [
        {
          message: 'Expected a result value of type "ID".',
          path: ['rows', 1, 'key'],
          extensions: { coordinate: 'Row.id' },
        },
        {
          message: 'Expected a result value of type "Int".',
          path: ['rows', 0, 'points'],
          extensions: { coordinate: 'Row.score' },
        },
      ],
    });
    expect(id.mock.calls.map(([parent]) => parent)).toEqual([0, 1, 2]);
    expect(score.mock.calls.map(([parent]) => parent)).toEqual([0, 2]);
  },
);

it('keeps aliased String errors and sibling nulling after projected completion bails', () => {
  const schema = buildTestSchema(
    'type Query { rows: [Row]! } type Row { marker: Int! name: String! score: Int }',
  );
  const result = execute({
    schema,
    document: parse('{ rows { marker __proto__: name score } }'),
    root: {
      rows: [
        { marker: 1, name: '\ud800', score: 1 },
        { marker: 2, name: 'valid', score: 2147483648 },
      ],
    },
  });
  expect(result).toEqual({
    data: { rows: [null, { marker: 2, ['__proto__']: 'valid', score: null }] },
    errors: [
      {
        message: 'Expected a result value of type "String".',
        path: ['rows', 0, '__proto__'],
        extensions: { coordinate: 'Row.name' },
      },
      {
        message: 'Expected a result value of type "Int".',
        path: ['rows', 1, 'score'],
        extensions: { coordinate: 'Row.score' },
      },
    ],
  });
});

it('resumes ordinary completion for promised built-in scalar properties', async () => {
  const schema = buildTestSchema('type Query { row: Row! } type Row { id: ID! active: Boolean! }');
  const result = await execute({
    schema,
    document: parse('{ row { key: id active } }'),
    root: { row: { id: Promise.resolve(7), active: Promise.resolve(true) } },
  });
  expect(result).toEqual({ data: { row: { key: '7', active: true } } });
});

it('uses current scalar hooks only for custom leaves beside built-in property columns', () => {
  const schema = buildTestSchema(`
    scalar Date
    type Query { rows: [Row!]! }
    type Row { id: ID! count: Int date: Date! }
  `);
  const document = parse('{ rows { id count date } }');
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: BigInt(i), count: i, date: i }));
  rows[0].count = 2147483648;
  for (const size of [8, 8, 8, 1]) {
    const coerceResult = vi.fn((value: unknown) => `day ${size}.${value}`);
    const scalars = new Map([
      ['Date', { coerceResult }],
      ['Int', { coerceResult }],
    ]);
    const get = vi.spyOn(scalars, 'get');
    const root = { rows: rows.slice(0, size) };
    expect(execute({ schema, document, root, scalars })).toEqual({
      data: {
        rows: root.rows.map((_, i) => ({
          id: String(i),
          count: i === 0 ? null : i,
          date: `day ${size}.${i}`,
        })),
      },
      errors: [
        {
          message: 'Expected a result value of type "Int".',
          path: ['rows', 0, 'count'],
          extensions: { coordinate: 'Row.count' },
        },
      ],
    });
    expect(get.mock.calls).toEqual([['Date']]);
    expect(coerceResult).toHaveBeenCalledTimes(size);
  }
});

it('uses finite Float, enum and custom result coercion across property columns', async () => {
  const schema = buildTestSchema(`
    type Query { rows: [Row!]! }
    type Row { value: Float tag: Tag code: Code }
    enum Tag { ON OFF }
    scalar Code
  `);
  const document = parse('{ rows { number: value, tag, code } }');
  const floatValues = [1.5, Infinity, NaN, -0, -Infinity, '2.5', undefined, Promise.resolve(2.5)];
  const rows = floatValues.map((value, index) => ({
    value,
    tag: index === 2 ? 'INVALID' : 'ON',
    code: index,
  }));
  const expectedErrors = (message: string, indices: number[], alias: string, coordinate: string) =>
    indices.map(index => ({ message, path: ['rows', index, alias], extensions: { coordinate } }));
  const expectedFloatAndEnumErrors = [
    ...expectedErrors(
      'Expected a result value of type "Float".',
      [1, 2, 4, 5],
      'number',
      'Row.value',
    ),
    ...expectedErrors('Expected a result enum value of type "Tag".', [2], 'tag', 'Row.tag'),
  ];
  const floatResults = [1.5, null, null, -0, null, null, null, 2.5];
  const expectedData = (code: (index: number) => string | null) => ({
    rows: floatResults.map((number, index) => ({
      number,
      tag: index === 2 ? null : 'ON',
      code: code(index),
    })),
  });
  const request = { schema, document, root: { rows } };
  expect(await execute(request)).toEqual({
    data: expectedData(() => null),
    errors: [
      ...expectedFloatAndEnumErrors,
      ...expectedErrors(
        'Scalar "Code" has no result coercion hook.',
        rows.map((_, index) => index),
        'code',
        'Row.code',
      ),
    ],
  });
  const scalars = new Map([
    [
      'Code',
      {
        coerceResult(value: unknown) {
          if (value === 3) throw new Error('Bad code.');
          return 'code:' + value;
        },
      },
    ],
  ]);
  expect(await execute({ ...request, scalars })).toEqual({
    data: expectedData(index => (index === 3 ? null : 'code:' + index)),
    errors: [
      ...expectedFloatAndEnumErrors,
      ...expectedErrors('Scalar "Code" rejected the value.', [3], 'code', 'Row.code'),
    ],
  });
});

it('stops scalar property reads when a required list item invalidates the list', () => {
  const schema = buildTestSchema(
    'type Query { rows: [Row!] ok: Boolean } type Row { score: Int! active: Boolean }',
  );
  const reads: string[] = [];
  const rows = Array.from({ length: 8 }, (_, index) => ({
    get score() {
      reads.push('score:' + index);
      if (index === 2) throw Error('Unreadable score.');
      return index;
    },
    get active() {
      reads.push('active:' + index);
      return true;
    },
  }));
  expect(
    execute({ schema, document: parse('{ rows { score active } ok }'), root: { rows, ok: true } }),
  ).toEqual({
    data: { rows: null, ok: true },
    errors: [
      {
        message: 'Unreadable score.',
        path: ['rows', 2, 'score'],
        extensions: { coordinate: 'Row.score' },
      },
    ],
  });
  expect(reads).toEqual(['score:0', 'score:1', 'score:2']);
});

it('keeps a reused selection in separate batches at different response depths', () => {
  const item = (label: string) => ({ nested: { label } });
  const batches: string[][] = [];
  const result = execute({
    schema,
    document: parse(
      '{ items { ...Labels } item { ...Labels } } fragment Labels on Item { nested { label } }',
    ),
    root: { items: [item('first'), item('second')], item: item('shallow') },
    batchResolvers: {
      'Item.label': (_field, parents) => {
        const labels = parents.map(parent => (parent as { label: string }).label);
        batches.push(labels);
        return labels;
      },
    },
  });
  expect(batches).toEqual([['shallow'], ['first', 'second']]);
  expect(result).toEqual({
    data: { items: [item('first'), item('second')], item: item('shallow') },
  });
});

it('keeps ordered own response keys on null-prototype records', async () => {
  const schema = buildTestSchema('type Query { items: [Item!]! } type Item { name: String! }');
  const result = await execute({
    schema,
    document: parse('{ items { __proto__: name first: name } }'),
    root: { items: [{ name: 'value' }] },
  });
  const data = result.data!;
  const items = data.items as Record<string, unknown>[];
  expect(Object.getPrototypeOf(data)).toBeNull();
  expect(Object.getPrototypeOf(items[0])).toBeNull();
  expect(Object.getOwnPropertyDescriptor(items[0], '__proto__')).toEqual({
    value: 'value',
    writable: true,
    enumerable: true,
    configurable: true,
  });
  expect(JSON.stringify(result)).toBe('{"data":{"items":[{"__proto__":"value","first":"value"}]}}');
});

it('ignores inherited setters and read-only properties when writing response aliases', async () => {
  const schema = buildTestSchema('type Query { items: [Item!]! } type Item { name: String! }');
  const document = parse(
    '{ items { __proto__: name constructor: name responseSetter: name responseReadOnly: name } }',
  );
  const root = { items: [{ name: 'value' }] };
  const setter = vi.fn();
  Object.defineProperties(Object.prototype, {
    responseSetter: { set: setter, configurable: true },
    responseReadOnly: { value: null, configurable: true },
  });
  try {
    for (const resolvers of [undefined, { 'Item.name': () => 'value' }]) {
      const result = await execute({ schema, document, root, resolvers });
      const items = result.data!.items as Record<string, unknown>[];
      expect(Object.getPrototypeOf(items[0])).toBeNull();
      expect(JSON.stringify(result)).toBe(
        '{"data":{"items":[{"__proto__":"value","constructor":"value","responseSetter":"value","responseReadOnly":"value"}]}}',
      );
    }
    expect(setter).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(Object.prototype, 'responseSetter');
    Reflect.deleteProperty(Object.prototype, 'responseReadOnly');
  }
});

it('keeps failed and pending resolver keys in dispatch order', async () => {
  const pending = deferredPromise<string>();
  const order: string[] = [];
  const result = execute({
    schema,
    document: parse('{ items { later: waiting __proto__: label } }'),
    root: { items: [{ id: 'first' }, { id: 'second' }] },
    resolvers: {
      'Item.waiting': (_parent, _args, _context, field) => {
        const path = field.path();
        order.push(path.join('/'));
        if (path[1] === 0) throw Error('unavailable');
        return pending.promise;
      },
      'Item.label': (_parent, _args, _context, field) => {
        order.push(field.path().join('/'));
        return 'ready';
      },
    },
  });

  expect(order).toEqual([
    'items/0/later',
    'items/1/later',
    'items/0/__proto__',
    'items/1/__proto__',
  ]);
  pending.resolve('settled');
  const response = await result;
  expect(response.errors?.map(error => error.path)).toEqual([['items', 0, 'later']]);
  const items = response.data!.items as Record<string, unknown>[];
  expect(items.map(item => Object.keys(item))).toEqual([
    ['later', '__proto__'],
    ['later', '__proto__'],
  ]);
  expect(items.map(item => [item.later, item.__proto__])).toEqual([
    [null, 'ready'],
    ['settled', 'ready'],
  ]);
});

it('merges a repeated alias before reading a default list field', () => {
  const read = vi.fn(() => 'item');
  expect(
    execute({
      schema,
      document: parse('{ items { alias: id alias: id } }'),
      root: {
        items: [
          {
            get id() {
              return read();
            },
          },
        ],
      },
    }),
  ).toEqual({ data: { items: [{ alias: 'item' }] } });
  expect(read).toHaveBeenCalledTimes(1);
});

it('drains lazy root values before the next ready depth', () => {
  const schema = buildTestSchema(
    'type Query { child: Child, label: String } type Child { name: String }',
  );
  const calls: string[] = [];
  const load = (keys: readonly string[]) => {
    calls.push('load');
    return keys;
  };
  const result = execute({
    schema,
    document: parse('{ child { name } label }'),
    root: {
      child: {
        get name() {
          calls.push('child');
          return 'item';
        },
      },
      label: lazy(load, 'ready'),
    },
  });
  expect(result).toEqual({ data: { child: { name: 'item' }, label: 'ready' } });
  expect(calls).toEqual(['load', 'child']);
});

it('completes a wide property column through a failure and a thenable', async () => {
  const items = Array.from({ length: 12 }, (_, index) => ({
    get id() {
      if (index === 1) throw new Error('Unreadable ID');
      return index === 3 ? Promise.resolve(index) : index;
    },
  }));
  items[Symbol.iterator] = () => items.values();
  const result = await execute({
    schema,
    document: parse('{ items { alias: id } }'),
    root: { items },
  });
  expect(result).toMatchObject({
    data: { items: items.map((_, index) => (index === 1 ? null : { alias: String(index) })) },
    errors: [{ message: 'Unreadable ID', path: ['items', 1, 'alias'] }],
  });
});

it('uses the value supplied by a proxied default field', () => {
  const schema = buildTestSchema('type Query { items: [Item] } type Item { id: ID }');
  const item = new Proxy(
    { id: 'stored' },
    {
      get: (target, key, receiver) =>
        key === 'id' ? 'observed' : Reflect.get(target, key, receiver),
    },
  );
  expect(execute({ schema, document: parse('{ items { id } }'), root: { items: [item] } })).toEqual(
    {
      data: { items: [{ id: 'observed' }] },
    },
  );
});

it('uses a proxied array’s custom iterator without reading its length', () => {
  const schema = buildTestSchema('type Query { items: [Item!] } type Item { id: ID! }');
  const items: ({ id: string } | null)[] = [{ id: 'ignored' }];
  const trace: string[] = [];
  items[Symbol.iterator] = function* (): Generator<{ id: string } | null, undefined> {
    try {
      yield { id: 'queued' };
      yield null;
      yield { id: 'unreachable' };
    } finally {
      trace.push('closed');
    }
    return undefined;
  };
  const proxied = new Proxy(items, {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('Unexpected input length read');
      return Reflect.get(target, key, receiver);
    },
  });
  const resolve = vi.fn(() => 'dispatched');
  expect(
    execute({
      schema,
      document: parse('{ items { id } }'),
      root: { items: proxied },
      plainResolvers: { 'Item.id': resolve },
    }),
  ).toEqual({
    data: { items: null },
    errors: [
      {
        message: 'Cannot return null for non-nullable field Query.items.',
        path: ['items', 1],
        extensions: { coordinate: 'Query.items' },
      },
    ],
  });
  expect(trace).toEqual(['closed']);
  expect(resolve).not.toHaveBeenCalled();
});

it('completes leaf arrays with thenables, sparse slots and indexed errors', async () => {
  const schema = buildTestSchema('type Query { values: [Int] }');
  const then = vi.fn((resolve: (value: number) => void) => resolve(2));
  const values = [1, { then }, , 'invalid', lazy(() => [4], 'key')];
  const result = await execute({ schema, document: parse('{ values }'), root: { values } });
  expect(result.data).toEqual({ values: [1, 2, null, null, 4] });
  expect(result.errors).toMatchObject([
    { path: ['values', 3], extensions: { coordinate: 'Query.values' } },
  ]);
  expect(then).toHaveBeenCalledTimes(1);
});

it('keeps concrete array slots and iterator order across synchronous and pending items', async () => {
  const delayed = Promise.resolve({ id: 'pending' });
  const items: unknown[] = [];
  items[Symbol.iterator] = function* (): Generator<unknown, undefined> {
    yield { id: 'first' };
    yield delayed;
    yield {
      get then() {
        throw new Error('Unreadable then');
      },
    };
    yield null;
    yield { id: 'last' };
    return undefined;
  };
  const batches: ResponsePath[][] = [];
  const result = await execute({
    schema,
    document: parse('{ items { alias: id } }'),
    root: { items },
    batchResolvers: {
      'Item.id': (field, parents) => {
        batches.push(parents.map((_, index) => field.path(index)));
        return parents.map(parent => (parent as { id: string }).id);
      },
    },
  });
  expect(batches).toEqual([
    [
      ['items', 0, 'alias'],
      ['items', 4, 'alias'],
    ],
    [['items', 1, 'alias']],
  ]);
  expect(result).toEqual({
    data: { items: [{ alias: 'first' }, { alias: 'pending' }, null, null, { alias: 'last' }] },
    errors: [
      { message: 'Unreadable then', path: ['items', 2], extensions: { coordinate: 'Query.items' } },
    ],
  });
});

it('dispatches sibling scopes and their concrete types in insertion order', () => {
  const schema = buildTestSchema(`
    type Query { items: [Entry] }
    interface Entry { label: String }
    type First implements Entry { label: String }
    type Second implements Entry { label: String }
  `);
  const items = [
    { __typename: 'First', label: 'one' },
    { __typename: 'Second', label: 'two' },
    { __typename: 'First', label: 'three' },
  ];
  const batches: ResponsePath[][] = [];
  const label: BatchResolver = (field, parents) => {
    batches.push(parents.map((_, index) => field.path(index)));
    return parents.map(parent => (parent as { label: string }).label);
  };
  const result = execute({
    schema,
    document: parse('{ left: items { label } right: items { label } }'),
    root: { items },
    batchResolvers: { 'First.label': label, 'Second.label': label },
  });
  expect(batches).toEqual([
    [
      ['left', 0, 'label'],
      ['left', 2, 'label'],
    ],
    [['left', 1, 'label']],
    [
      ['right', 0, 'label'],
      ['right', 2, 'label'],
    ],
    [['right', 1, 'label']],
  ]);
  const labels = items.map(({ label }) => ({ label }));
  expect(result).toEqual({ data: { left: labels, right: labels } });
});

it('dispatches late completions of the same group in a fresh wave', async () => {
  const late = deferredPromise<{ id: string; label: string }>();
  const batches: string[][] = [];
  const result = execute({
    schema,
    document: parse('{ items { label id } }'),
    root: { items: [{ id: '1', label: 'first' }, late.promise, { id: '3', label: 'third' }] },
    batchResolvers: {
      'Item.label': (_field, parents) => {
        const labels = parents.map(parent => (parent as { label: string }).label);
        batches.push(labels);
        return labels;
      },
    },
  });
  expect(batches).toEqual([['first', 'third']]);
  late.resolve({ id: '2', label: 'second' });
  expect(JSON.stringify(await result)).toBe(
    '{"data":{"items":[{"label":"first","id":"1"},{"label":"second","id":"2"},{"label":"third","id":"3"}]}}',
  );
  expect(batches).toEqual([['first', 'third'], ['second']]);
});

it('cancels pending work under a nulled item and keeps errors on live siblings', async () => {
  const failing = deferredPromise<unknown>();
  const abandoned = deferredPromise<unknown>();
  const started = deferredPromise<AbortSignal>();
  const result = execute({
    schema,
    document: parse('{ items { waiting required } }'),
    root: { items: [{ id: 1 }, { id: 2 }] },
    resolvers: {
      'Item.waiting': (parent, _args, _context, field) => {
        if ((parent as { id: number }).id === 2) return fieldFailure('sibling');
        started.resolve(field.signal);
        return abandoned.promise;
      },
    },
    batchResolvers: { 'Item.required': () => [failing.promise, true] },
  });
  const signal = await started.promise;
  failing.reject(new Error('required'));
  expect(await result).toEqual({
    data: { items: [null, { waiting: null, required: true }] },
    errors: [
      {
        message: 'sibling',
        path: ['items', 1, 'waiting'],
        extensions: { coordinate: 'Item.waiting' },
      },
      {
        message: 'required',
        path: ['items', 0, 'required'],
        extensions: { coordinate: 'Item.required' },
      },
    ],
  });
  expect(signal.aborted).toBe(true);
  abandoned.reject(new Error('late'));
});

it('skips dead list descendants and still dispatches the next column on live items', () => {
  const label = vi.fn((parent: unknown) => String((parent as { id: number }).id));
  const root = {
    items: [
      { id: 1, required: null },
      { id: 2, required: true },
    ],
  };
  expect(
    execute({
      schema,
      document: parse('{ items { required label } }'),
      root,
      resolvers: { 'Item.label': label },
    }),
  ).toEqual({
    data: { items: [null, { required: true, label: '2' }] },
    errors: [
      {
        message: 'Cannot return null for non-nullable field Item.required.',
        path: ['items', 0, 'required'],
        extensions: { coordinate: 'Item.required' },
      },
    ],
  });
  expect(label).toHaveBeenCalledTimes(1);
  expect(label.mock.calls[0][0]).toBe(root.items[1]);
});

it('reports an unreadable asynchronous batch result at the affected position', async () => {
  const values = ['ok', ''];
  Object.defineProperty(values, 1, {
    get() {
      throw new Error('unreadable');
    },
  });
  expect(
    await execute({
      schema,
      document: parse('{ items { label } }'),
      root: { items: [{}, {}] },
      batchResolvers: { 'Item.label': async () => values },
    }),
  ).toEqual({
    data: { items: [{ label: 'ok' }, { label: null }] },
    errors: [
      {
        message: 'unreadable',
        path: ['items', 1, 'label'],
        extensions: { coordinate: 'Item.label' },
      },
    ],
  });
});

it('cancels disjoint pending items in failure order while a shared batch remains live', async () => {
  const waiting = Array.from({ length: 4 }, () => deferredPromise<string>());
  const labels = deferredPromise<string[]>();
  const events: string[] = [];
  const result = execute({
    schema,
    document: parse('{ items { waiting label required } }'),
    root: { items: waiting.map((_, index) => ({ index })) },
    resolvers: {
      'Item.waiting': (parent, _args, _context, field) => {
        const { index } = parent as { index: number };
        if (index !== 3)
          field.signal.addEventListener('abort', () => events.push('abort ' + index));
        return waiting[index].promise;
      },
      'Item.required': parent => {
        const { index } = parent as { index: number };
        events.push('required ' + index);
        return index === 3 ? true : fieldFailure('failed ' + index);
      },
    },
    batchResolvers: { 'Item.label': () => labels.promise },
  });
  expect(events).toEqual([
    'required 0',
    'abort 0',
    'required 1',
    'abort 1',
    'required 2',
    'abort 2',
    'required 3',
  ]);
  labels.resolve(['zero', 'one', 'two', 'three']);
  waiting[3].resolve('live');
  expect(await result).toEqual({
    data: { items: [null, null, null, { waiting: 'live', label: 'three', required: true }] },
    errors: [0, 1, 2].map(index => ({
      message: 'failed ' + index,
      path: ['items', index, 'required'],
      extensions: { coordinate: 'Item.required' },
    })),
  });
});

it('dispatches ready descendants and cancels individual positions in a large pending column', async () => {
  const rows = Array.from({ length: 80 }, (_, index) => ({ index }));
  const waiting = rows.map(() => deferredPromise<string>());
  const childStarted = deferredPromise<void>();
  const events: string[] = [];
  const cancelled = [64, 65, 66];
  const result = execute({
    schema,
    document: parse('{ items { waiting required nested { label } } }'),
    root: { items: rows },
    resolvers: {
      'Item.waiting': (parent, _args, _context, field) => {
        const { index } = parent as { index: number };
        if (cancelled.includes(index))
          field.signal.addEventListener('abort', () => events.push('abort ' + index));
        return waiting[index].promise;
      },
      'Item.required': parent => {
        const { index } = parent as { index: number };
        if (!cancelled.includes(index)) return true;
        events.push('required ' + index);
        return fieldFailure('failed ' + index);
      },
      'Item.nested': parent =>
        (parent as { index: number }).index === 79 ? Promise.resolve({}) : null,
      'Item.label': () => {
        childStarted.resolve();
        return 'ready';
      },
    },
  });
  expect(events).toEqual(cancelled.flatMap(index => ['required ' + index, 'abort ' + index]));
  await childStarted.promise;
  for (const { index } of rows) {
    if (index === 78) waiting[index].reject(new Error('live rejection'));
    else if (!cancelled.includes(index)) waiting[index].resolve('live');
  }
  expect(await result).toEqual({
    data: {
      items: rows.map(({ index }) =>
        cancelled.includes(index)
          ? null
          : {
              waiting: index === 78 ? null : 'live',
              required: true,
              nested: index === 79 ? { label: 'ready' } : null,
            },
      ),
    },
    errors: [
      ...cancelled.map(index => ({
        message: 'failed ' + index,
        path: ['items', index, 'required'],
        extensions: { coordinate: 'Item.required' },
      })),
      {
        message: 'live rejection',
        path: ['items', 78, 'waiting'],
        extensions: { coordinate: 'Item.waiting' },
      },
    ],
  });
  for (const index of cancelled) waiting[index].reject(new Error('late ' + index));
});

it('suppresses default property reads when a pending parent is cancelled', async () => {
  const schema = buildTestSchema('type Query { tag: Int rows: [Row!]! } type Row { value: Int! }');
  const controller = new AbortController();
  const parent = deferredPromise<object[]>();
  const read = vi.fn(() => 1);
  const rows = Array.from({ length: 8 }, () => Object.defineProperty({}, 'value', { get: read }));
  const result = execute({
    schema,
    document: parse('{ tag rows { value } }'),
    signal: controller.signal,
    root: { rows: parent.promise },
  });

  controller.abort();
  parent.resolve(rows);
  expect(await result).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect(read).not.toHaveBeenCalled();
});

it('aborts a grouped column without waiting for abandoned thenables', async () => {
  const controller = new AbortController();
  const waiting = Array.from({ length: 80 }, () => deferredPromise<string>());
  let groupedSignal: AbortSignal | undefined;
  const result = execute({
    schema,
    document: parse('{ items { label } }'),
    root: { items: waiting.map((_, index) => ({ index })) },
    signal: controller.signal,
    resolvers: {
      'Item.label': (parent, _args, _context, field) => {
        const { index } = parent as { index: number };
        if (index === 79) groupedSignal = field.signal;
        return waiting[index].promise;
      },
    },
  });
  expect(groupedSignal?.aborted).toBe(false);
  controller.abort();
  expect(groupedSignal?.aborted).toBe(true);
  expect(await result).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  for (const item of waiting) item.reject(new Error('late'));
});

it('finishes a mutation subtree before starting the next root field', async () => {
  const leaf = deferredPromise<string>();
  const started = deferredPromise<void>();
  const second = vi.fn(() => true);
  const result = execute({
    schema,
    document: parse('mutation { first { label } second }'),
    root: { first: {} },
    resolvers: {
      'Item.label': () => {
        started.resolve();
        return leaf.promise;
      },
      'Mutation.second': second,
    },
  });
  await started.promise;
  expect(second).not.toHaveBeenCalled();
  leaf.resolve('first');
  expect(await result).toEqual({ data: { first: { label: 'first' }, second: true } });
  expect(second).toHaveBeenCalledTimes(1);
});

it('executes subscription events concurrently and delivers in source order', async () => {
  const first = deferredPromise<string>();
  const secondStarted = deferredPromise<void>();
  const context = Object.freeze({});
  const stream = await subscribe({
    context,
    schema,
    document: parse('subscription { item { label } }'),
    subscribeResolvers: {
      'Subscription.item': async function* (_source, _args, current, field) {
        expect(current).toBe(context);
        expect(Object.keys(field)).toEqual([]);
        const readPath = field.path;
        expect(readPath()).toEqual(['item']);
        expect(field.signalAt(0)).toBe(field.signal);
        yield { item: { first: true } };
        yield { item: {} };
      },
    },
    resolvers: {
      'Item.label': (parent, _args, current) => {
        expect(current).toBe(context);
        if ((parent as { first?: boolean }).first) return first.promise;
        secondStarted.resolve();
        return 'second';
      },
    },
  });
  if (!('next' in stream)) throw new Error('Expected a subscription stream');
  const a = stream.next();
  const b = stream.next();
  await secondStarted.promise;
  first.resolve('first');
  expect(await a).toEqual({ done: false, value: { data: { item: { label: 'first' } } } });
  expect(await b).toEqual({ done: false, value: { data: { item: { label: 'second' } } } });
  expect(await stream.next()).toEqual({ done: true, value: undefined });
});

it('keeps standard native propagation for a similarly named application directive', async () => {
  const stream = await subscribe({
    schema: buildTestSchema(`
      directive @experimental_disableErrorPropagation on SUBSCRIPTION
      type Query { n: Int }
      type Subscription { n: Int! }
    `),
    document: parse('subscription @experimental_disableErrorPropagation { n }'),
    subscribeResolvers: {
      'Subscription.n': async function* () {
        yield { n: null };
      },
    },
  });
  if (!('next' in stream)) throw new Error('Expected a subscription stream');
  expect((await stream.next()).value).toMatchObject({ data: null, errors: [{ path: ['n'] }] });
  await stream.return?.();
});

it('collects subscription fields separately for streams with different variables', async () => {
  const document = parse(
    'subscription ($show: Boolean!) { item { id label @include(if: $show) } }',
  );
  const request = {
    schema,
    document,
    subscribeResolvers: {
      'Subscription.item': async function* () {
        yield { item: { id: '1', label: 'first' } };
        yield { item: { id: '2', label: 'second' } };
      },
    },
  };
  const shown = await subscribe({ ...request, variables: { show: true } });
  const hidden = await subscribe({ ...request, variables: { show: false } });
  if (!('next' in shown) || !('next' in hidden)) throw new Error('Expected subscription streams');
  const firstShown = shown.next();
  const secondShown = shown.next();
  expect(await hidden.next()).toEqual({ done: false, value: { data: { item: { id: '1' } } } });
  expect(await firstShown).toEqual({
    done: false,
    value: { data: { item: { id: '1', label: 'first' } } },
  });
  expect(await secondShown).toEqual({
    done: false,
    value: { data: { item: { id: '2', label: 'second' } } },
  });
  expect(await hidden.next()).toEqual({ done: false, value: { data: { item: { id: '2' } } } });
  expect(await shown.next()).toEqual({ done: true, value: undefined });
  expect(await hidden.next()).toEqual({ done: true, value: undefined });
});

it('unsubscribes during a pending pull and aborts the event in flight', async () => {
  const pulling = deferredPromise<void>();
  const event = deferredPromise<AbortSignal>();
  const next = deferredPromise<IteratorResult<unknown>>();
  const sourceReturn = vi.fn(async () => ({ done: true, value: undefined }));
  let yielded = false;
  const source: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (!yielded) {
            yielded = true;
            return Promise.resolve({ done: false, value: { item: {} } });
          }
          pulling.resolve();
          return next.promise;
        },
        return: sourceReturn,
      };
    },
  };
  const stream = await subscribe({
    schema,
    document: parse('subscription { item { label } }'),
    subscribeResolvers: { 'Subscription.item': () => source },
    resolvers: {
      'Item.label': (_parent, _args, _context, field) => {
        event.resolve(field.signal);
        return deferredPromise<string>().promise;
      },
    },
  });
  if (!('next' in stream)) throw new Error('Expected a subscription stream');
  const a = stream.next();
  const b = stream.next();
  await pulling.promise;
  const signal = await event.promise;
  await stream.return!();
  await stream.return!();
  expect(signal.aborted).toBe(true);
  expect(sourceReturn).toHaveBeenCalledTimes(1);
  next.resolve({ done: false, value: { item: {} } });
  expect(await a).toEqual({ done: true, value: undefined });
  expect(await b).toEqual({ done: true, value: undefined });
});

it('propagates a failed subscription pull without making another source request', async () => {
  const failure = new Error('source failed');
  const next = vi.fn(async () => {
    throw failure;
  });
  const sourceReturn = vi.fn(async () => ({ done: true, value: undefined }));
  const stream = await subscribe({
    schema,
    document: parse('subscription { item { label } }'),
    subscribeResolvers: {
      'Subscription.item': () => ({
        [Symbol.asyncIterator]: () => ({ next, return: sourceReturn }),
      }),
    },
  });
  if (!('next' in stream)) throw new Error('Expected a subscription stream');
  const a = stream.next();
  const b = stream.next();
  await expect(a).rejects.toBe(failure);
  expect(await b).toEqual({ done: true, value: undefined });
  expect(next).toHaveBeenCalledTimes(1);
  expect(sourceReturn).toHaveBeenCalledTimes(1);
});

it('lets plain resolvers skip field metadata while retaining dispatch precedence', async () => {
  const id = vi.fn(async (parent: unknown) => (parent as { id: number }).id);
  const shadowed = vi.fn(() => 'shadowed');
  const explicit = vi.fn((_parent, _args, _context, field: ResolverField) =>
    field.path().join('.'),
  );
  const context = { reader: 1 };
  const result = execute({
    schema,
    document: parse('{ item { id label waiting } }'),
    root: { item: { id: 7 } },
    context,
    plainResolvers: { 'Item.id': id, 'Item.label': shadowed, 'Item.waiting': shadowed },
    resolvers: { 'Item.label': explicit },
    batchResolvers: { 'Item.waiting': () => ['batch'] },
  });
  expect(await result).toEqual({
    data: { item: { id: '7', label: 'item.label', waiting: 'batch' } },
  });
  expect(id).toHaveBeenCalledExactlyOnceWith({ id: 7 }, {}, context);
  expect(shadowed).not.toHaveBeenCalled();
});

it('locates errors thrown by plain resolvers', () => {
  expect(
    execute({
      schema,
      document: parse('{ item { label } }'),
      root: { item: {} },
      plainResolvers: {
        'Item.label': () => {
          throw new Error('Broken');
        },
      },
    }),
  ).toEqual({
    data: { item: { label: null } },
    errors: [
      { message: 'Broken', path: ['item', 'label'], extensions: { coordinate: 'Item.label' } },
    ],
  });
});

it('keeps per-object field views bound while sibling resolvers overlap', async () => {
  const release = deferredPromise<void>();
  const views: ResolverField[] = [];
  const result = execute({
    schema,
    document: parse('{ items { label } }'),
    root: { items: [{}, {}] },
    resolvers: {
      async 'Item.label'(_parent, _args, _context, field) {
        views.push(field);
        await release.promise;
        return field.path().join('.');
      },
    },
  });
  expect(views).toHaveLength(2);
  expect(views[0]).not.toBe(views[1]);
  expect(Object.hasOwn(views[0], 'signal')).toBe(false);
  release.resolve();
  expect(await result).toEqual({
    data: { items: [{ label: 'items.0.label' }, { label: 'items.1.label' }] },
  });
});

it('settles implicit and hooked abstract names independently and validates possible types', async () => {
  const schema = buildTestSchema(`
    type Query { rows: [Row] }
    interface Row { id: Int }
    type Item implements Row { id: Int }
    type Unrelated { id: Int }
  `);
  const document = parse('{ rows { id } }');
  for (const hooked of [false, true]) {
    const late = deferredPromise<string>();
    const lateChild = deferredPromise<void>();
    const subscribe = vi.fn();
    const thenable: PromiseLike<string> = {
      then(onFulfilled, onRejected) {
        subscribe();
        return late.promise.then(onFulfilled, onRejected);
      },
    };
    const names = ['Item', thenable, 'Unrelated'];
    const rows = names.map((name, id) => ({ id, __typename: hooked ? 'Unrelated' : name }));
    const hook = vi.fn((value: unknown, _context: unknown, field: ResolverField) => {
      expect(Object.keys(field)).toEqual([]);
      return names[(value as { id: number }).id];
    });
    const child = vi.fn((value: unknown) => {
      const { id } = value as { id: number };
      if (id === 1) lateChild.resolve();
      return id;
    });
    const result = execute({
      schema,
      document,
      root: { rows },
      abstractResolvers: hooked ? { Row: hook } : undefined,
      resolvers: { 'Item.id': child },
    });
    expect(child).toHaveBeenCalledTimes(1);
    late.resolve('Item');
    await lateChild.promise;
    expect(await result).toEqual({
      data: { rows: [{ id: 0 }, { id: 1 }, null] },
      errors: [
        {
          message: 'Abstract type Row must resolve to one of its possible object types.',
          path: ['rows', 2],
          extensions: { coordinate: 'Query.rows' },
        },
      ],
    });
    expect(hook).toHaveBeenCalledTimes(hooked ? 3 : 0);
    expect(subscribe).toHaveBeenCalledTimes(1);
  }
});

it('reindexes a foreign schema at each standalone entry', () => {
  const base = buildTestSchema('type Query { old: Int }');
  const query = base.types.get('Query');
  if (query?.kind !== Kind.ObjectType) throw new Error('Expected Query');
  const field = { ...query.fields[0], name: 'current' };
  const schema = {
    ...base,
    types: new Map(base.types).set('Query', { ...query, fields: [field] }),
  };
  const document = parse('{ current }');
  const graph = plan(schema, document).schema;
  expect(graph).not.toBe(schema);
  expect(plan(schema, document).schema).not.toBe(graph);
  expect(plan(graph, document).schema).toBe(graph);
  expect(execute({ schema, document, root: { current: 42 }, validate: true })).toEqual({
    data: { current: 42 },
  });
});

it('binds nested constants once per combined execution with the current scalar implementation', () => {
  const schema = buildTestSchema(
    'scalar Opaque input Box { items: [[Opaque]] } type Query { read(box: Box): Int }',
  );
  const document = parse('{ read(box: { items: [null, ["a", null, "b"], "c"] }) }');
  for (const n of [1, 2, 3, 4]) {
    const tokens = [{ n }, Symbol(), null];
    let next = 0;
    const coerceLiteral = vi.fn(() => tokens[next++]);
    const read = vi.fn((_args: { box: { items: unknown[][] } }) => n);
    const scalars = new Map([['Opaque', { coerceLiteral }]]);
    expect(execute({ schema, document, validate: true, scalars, root: { read } })).toEqual({
      data: { read: n },
    });
    const { items } = read.mock.calls[0][0].box;
    expect(items).toEqual([null, [tokens[0], null, tokens[1]], [null]]);
    expect(items[1][0]).toBe(tokens[0]);
    expect(Object.isFrozen(tokens[0])).toBe(false);
    expect(coerceLiteral).toHaveBeenCalledTimes(3);
  }
});

it('keeps OneOf post-coercion checks when a validated scalar returns null', () => {
  const schema = buildTestSchema(
    'scalar Token input Pick @oneOf { key: Token } type Query { read(by: Pick): Int }',
  );
  const read = vi.fn(() => 1);
  const scalars = new Map([['Token', { coerceLiteral: () => null }]]);
  const document = parse('{ read(by: {key: "null"}) }');
  expect(execute({ schema, document, validate: true, scalars, root: { read } })).toMatchObject({
    errors: [{ extensions: { inputPath: ['by', 'key'] } }],
  });
  expect(read).not.toHaveBeenCalled();
});

it('checks returned Errors before native object, list and scalar completion in development', async () => {
  const development = process.env.NODE_ENV === 'development';
  const schema = buildTestSchema(
    'scalar Domain type Query { item: Thing items: [Thing] raw: Domain } type Thing { message: String }',
  );
  const value = new Error('ordinary');
  const root = { item: value, items: [value, Promise.resolve(value)], raw: value };
  const document = parse('{ item { message } }');
  for (let index = 0; index < 3; index++) {
    expect(await execute({ schema, root, document })).toMatchObject(
      development
        ? { data: { item: null }, errors: [{ message: expect.stringContaining('fieldFailure') }] }
        : { data: { item: { message: 'ordinary' } } },
    );
  }
  const coerceResult = vi.fn((actual: unknown) => (actual === value ? 'same' : 'other'));
  expect(
    await execute({
      schema,
      root,
      document: parse('{ items { message } raw }'),
      scalars: new Map([['Domain', { coerceResult }]]),
    }),
  ).toMatchObject(
    development
      ? {
          data: { items: [null, null], raw: null },
          errors: expect.arrayContaining([
            expect.objectContaining({
              path: ['raw'],
              message: expect.stringContaining('fieldFailure'),
            }),
          ]),
        }
      : { data: { items: [{ message: 'ordinary' }, { message: 'ordinary' }], raw: 'same' } },
  );
  expect(coerceResult).toHaveBeenCalledTimes(development ? 0 : 1);
});

it('opens native subscription sources without inspecting their prototype', async () => {
  const getPrototypeOf = vi.fn(() => {
    throw new Error('unexpected prototype lookup');
  });
  const source = new Proxy(
    {
      async *[Symbol.asyncIterator]() {
        yield { item: Object.assign(new Error('ordinary'), { id: 7 }) };
      },
    },
    { getPrototypeOf },
  );
  const result = await subscribe({
    schema,
    document: parse('subscription { item { id } }'),
    subscribeResolvers: { 'Subscription.item': () => source },
  });
  if (!('next' in result)) throw new Error('Expected a subscription.');
  expect((await result.next()).value).toMatchObject(
    process.env.NODE_ENV === 'development'
      ? { data: { item: null }, errors: [{ message: expect.stringContaining('fieldFailure') }] }
      : { data: { item: { id: '7' } } },
  );
  await result.return?.();
  expect(getPrototypeOf).not.toHaveBeenCalled();
});

it.each([8, 9])('binds %i arguments independently for aliases across requests', async count => {
  const names = Array.from({ length: count }, (_, i) => 'n' + i);
  const schema = buildTestSchema(
    'type Query { echo(' + names.map(n => n + ':Int = 7').join(' ') + '): Int }',
  );
  const fixed = names
    .slice(1)
    .map(n => n + ':1')
    .join(' ');
  const document = parse('query($x:Int){ a:echo(n0:3 ' + fixed + ') b:echo(' + fixed + ' n0:$x) }');
  for (const x of [4, undefined, null, 6]) {
    const variables = x === undefined ? {} : { x };
    const result = await execute({
      schema,
      document,
      variables,
      plainResolvers: { 'Query.echo': (_, args) => args.n0 },
    });
    expect(result).toEqual({ data: { a: 3, b: x === undefined ? 7 : x } });
  }
});

it('uses the current custom scalar input hook for every alias', async () => {
  const schema = buildTestSchema('scalar Token type Query { echo(input: Token): String }');
  const document = parse('{ a:echo(input:"a") b:echo(input:"b") }');
  for (const prefix of ['first', 'next', 'last']) {
    const result = await execute({
      schema,
      document,
      scalars: new Map([
        [
          'Token',
          { coerceLiteral: node => prefix + (node.kind === Kind.String ? node.value : '') },
        ],
      ]),
      plainResolvers: { 'Query.echo': (_, args) => args.input },
    });
    expect(result).toEqual({ data: { a: prefix + 'a', b: prefix + 'b' } });
  }
});

it('leaves unreachable nested inputs uncompiled for repeated aliases', async () => {
  const inputs = Array.from(
    { length: 1500 },
    (_, i) => 'input I' + i + ' { next: ' + (i === 1499 ? 'Int' : 'I' + (i + 1)) + ' }',
  );
  const schema = buildTestSchema('type Query { f(arg: I0): Int }\n' + inputs.join('\n'));
  const document = parse('{ a:f b:f c:f(arg: {}) }');
  expect(await execute({ schema, document, validate: true, root: { f: 7 } })).toEqual({
    data: { a: 7, b: 7, c: 7 },
  });
});

it('coerces singleton lists and deep defaults without compiling omitted alias slots recursively', async () => {
  const count = 7000;
  const list = '['.repeat(count) + 'Int' + ']'.repeat(count);
  const inputs = Array.from(
    { length: count },
    (_, i) => 'input I' + i + ' { next: I' + (i + 1) + ' = {} }',
  );
  const schema = buildTestSchema(
    'type Query { f(arg: ' +
      list +
      ', obj: I0): Int } input I' +
      count +
      ' { n: Int = 7 } ' +
      inputs.join(' '),
  );
  const document = parse('{ a:f b:f c:f(arg: 3 obj: {}) }');
  const result = await execute({
    schema,
    document,
    validate: true,
    plainResolvers: {
      'Query.f': (_, args) => {
        if (!args.arg) return 0;
        let n = args.arg;
        let node = args.obj;
        for (let i = 0; i < count; i++) {
          n = (n as unknown[])[0]!;
          node = (node as { next: unknown }).next;
        }
        return Number(n) + (node as { n: number }).n;
      },
    },
  });
  expect(result).toEqual({ data: { a: 0, b: 0, c: 10 } });
});

it.each([undefined, 10])(
  'starts each event independently of setup with budget %s',
  async budget => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const stream = await subscribe(
        Object.freeze({
          schema,
          document: parse('subscription { item { id } }'),
          [operationDeadline]: 5,
          [subscriptionEventDeadline]: budget,
          subscribeResolvers: {
            'Subscription.item': async function* () {
              yield { item: { id: 'first' } };
              yield { item: { id: 'second' } };
            },
          },
          plainResolvers: {
            'Item.id': (parent: unknown) => {
              const { id } = parent as { id: string };
              if (id === 'second') clock.mockReturnValue(50);
              return id;
            },
          },
        }),
      );
      if (!('next' in stream)) throw new Error('Expected a subscription stream');
      clock.mockReturnValue(20);
      expect((await stream.next()).value).toEqual({ data: { item: { id: 'first' } } });
      clock.mockReturnValue(40);
      expect((await stream.next()).value).toMatchObject(
        budget === undefined
          ? { data: { item: { id: 'second' } } }
          : {
              data: { item: { id: 'second' } },
              errors: [{ extensions: { code: 'OPERATION_TIMEOUT' } }],
            },
      );
      expect((await stream.next()).done).toBe(true);
    } finally {
      clock.mockRestore();
    }
  },
);

it('keeps detached abstract resolver metadata and releases synchronous signals before cancellation', async () => {
  const schema = buildTestSchema(
    'type Query { rows: [Node] } interface Node { id: Int } type Row implements Node { id: Int }',
  );
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const result = execute({
    schema,
    document: parse('{ rows { id } }'),
    root: { rows: [{}, {}] },
    signal: controller.signal,
    abstractResolvers: {
      Node: (_value, _context, field) => {
        const { path, signalAt } = field;
        expect(Reflect.ownKeys(field)).toEqual([]);
        expect(path).toBe(field.path);
        expect(path()).toEqual(['rows', signals.length]);
        expect(signalAt).toBe(field.signalAt);
        expect(signalAt(0)).toBe(field.signal);
        expect(signalAt(-1)).toBe(signalAt(-1));
        expect(signalAt(-1)).not.toBe(field.signal);
        expect(() => path(1)).toThrow(RangeError);
        expect(() => signalAt(1)).toThrow(RangeError);
        signals.push(field.signal);
        return signals.length === 1 ? 'Row' : new Promise<never>(() => {});
      },
    },
  });
  controller.abort();
  expect(await result).toMatchObject({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
  expect(signals.map(signal => signal.aborted)).toEqual([false, true]);
});

it.each(['plain', 'rich', 'method'])('skips result coercion after a %s callback aborts', kind => {
  const schema = buildTestSchema(
    'scalar Token type Query { rows: [Row] } type Row { token: Token }',
  );
  const document = parse('{ rows { token } }');
  const coerceResult = vi.fn(() => 'late');
  const scalars = new Map([['Token', { coerceResult }]]);
  for (const size of [1, 2, 1]) {
    const controller = new AbortController();
    const abort = vi.fn(() => {
      controller.abort();
      return 'ignored';
    });
    const result = execute({
      schema,
      document,
      scalars,
      signal: controller.signal,
      root: { rows: Array.from({ length: size }, () => ({ token: abort })) },
      plainResolvers: kind === 'plain' ? { 'Row.token': abort } : undefined,
      resolvers: kind === 'rich' ? { 'Row.token': abort } : undefined,
    });
    expect(result).toMatchObject({ data: null, errors: [{ message: 'Execution was aborted.' }] });
    expect(abort).toHaveBeenCalledOnce();
    expect(coerceResult).not.toHaveBeenCalled();
  }
});

it('resumes introspection leaf reads once and reports the original list path', async () => {
  const reads = [
    vi.fn(() => 'first'),
    vi.fn(() => {
      throw new Error('unavailable');
    }),
    vi.fn(() => Promise.resolve('last')),
  ];
  const result = await execute({
    schema,
    document: parse('{ meta: __type(name: "Item") { fields { text: description } } }'),
    resolvers: { '__Type.fields': () => reads.map(read => ({ typeName: '__Field', read })) },
  });
  expect(result).toMatchObject({
    data: { meta: { fields: [{ text: 'first' }, { text: null }, { text: 'last' }] } },
    errors: [{ message: 'unavailable', path: ['meta', 'fields', 1, 'text'] }],
  });
  for (const read of reads) expect(read).toHaveBeenCalledOnce();
});

it('resumes a scalar column at the same resolver position without replay', async () => {
  const views: ResolverField[] = [];
  const signals: AbortSignal[] = [];
  const controller = new AbortController();
  const result = execute({
    schema,
    document: parse('{ items { caption: label } }'),
    signal: controller.signal,
    root: { items: [{}, {}, {}] },
    resolvers: {
      'Item.label': (_parent, _args, _context, field) => {
        views.push(field);
        if (views.length === 1) return 'first';
        signals.push(field.signal);
        if (views.length === 2) return new Promise<never>(() => {});
        return 'last';
      },
    },
  });
  expect(views.map(view => view.path())).toEqual([0, 1, 2].map(i => ['items', i, 'caption']));
  controller.abort();
  expect(await result).toMatchObject({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
  expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
});

it('completes sparse leaf arrays across the capacity limit and honors custom iteration', async () => {
  const schema = buildTestSchema('type Query { values: [Int] tags: [Tag] } enum Tag { A B }');
  const values = new Array<unknown>(65538);
  values[1] = Promise.resolve(2);
  values[65537] = 7;
  const tags = Object.assign(['A'], {
    *[Symbol.iterator]() {
      yield 'B';
      yield null;
      yield 'A';
    },
  });
  const result = await execute({
    schema,
    document: parse('{ values tags }'),
    root: { values, tags },
  });
  const expected = new Array<number | null>(values.length).fill(null);
  expected[1] = 2;
  expected[65537] = 7;
  expect(result).toEqual({ data: { values: expected, tags: ['B', null, 'A'] } });
});

it('keeps nullable leaf array slots and reports primitive failures in response order', () => {
  const schema = buildTestSchema('type Query { numbers: [Int] tags: [Tag] } enum Tag { A B }');
  const numbers = [1, 'bad', null, undefined, 4.5];
  numbers[6] = 7;
  const request = {
    schema,
    document: parse('{ items: numbers tags }'),
    root: { numbers, tags: ['A', 'X', 'B'] },
  };
  const invalid = 'Expected a result value of type "Int".';
  expect(execute(request)).toEqual({
    data: { items: [1, null, null, null, null, null, 7], tags: ['A', null, 'B'] },
    errors: [
      { message: invalid, path: ['items', 1], extensions: { coordinate: 'Query.numbers' } },
      { message: invalid, path: ['items', 4], extensions: { coordinate: 'Query.numbers' } },
      {
        message: 'Expected a result enum value of type "Tag".',
        path: ['tags', 1],
        extensions: { coordinate: 'Query.tags' },
      },
    ],
  });
});

it.each(['invalid', 'null', 'undefined', 'hole'])(
  'stops a non-null leaf array at a mid-array %s',
  failure => {
    const schema = buildTestSchema('type Query { before: Int numbers: [Int!] after: Int }');
    const numbers: unknown[] = [1];
    if (failure !== 'hole')
      numbers.push(failure === 'invalid' ? 'bad' : failure === 'null' ? null : undefined);
    numbers[2] = 'later';
    const root = { before: 1, numbers, after: 2 };
    const message =
      failure === 'invalid'
        ? 'Expected a result value of type "Int".'
        : 'Cannot return null for non-nullable field Query.numbers.';
    expect(execute({ schema, document: parse('{ before numbers after }'), root })).toEqual({
      data: { before: 1, numbers: null, after: 2 },
      errors: [{ message, path: ['numbers', 1], extensions: { coordinate: 'Query.numbers' } }],
    });
  },
);

it('shares the active schema and named fragments with rich and batch resolvers', () => {
  const document = parse('{ item { ...Details } } fragment Details on Item { id }');
  const seen: ResolverField[] = [];
  const result = execute({
    schema,
    document,
    resolvers: {
      'Query.item': (_parent, _args, _context, field) => {
        seen.push(field);
        return {};
      },
    },
    batchResolvers: {
      'Item.id': field => {
        seen.push(field);
        return ['id'];
      },
    },
  });
  expect(result).toEqual({ data: { item: { id: 'id' } } });
  expect(seen).toHaveLength(2);
  for (const field of seen) {
    expect(field.schema).toBe(schema);
    expect(field.fragments.get('Details')).toBe(document.definitions[1]);
  }
  expect(seen[0].fragments).toBe(seen[1].fragments);
});

// @ref LLP 0009#executor
it('selects a plain resolver once per column and reads it again for the next alias', async () => {
  const schema = buildTestSchema('type Query { rows: [Row] } type Row { values: [Int] }');
  let reads = 0;
  const result = await execute({
    schema,
    document: parse('{ rows { first: values second: values } }'),
    root: { rows: [{}, {}] },
    plainResolvers: {
      get 'Row.values'() {
        const value = ++reads;
        return () => [value];
      },
    },
  });
  expect(reads).toBe(2);
  expect(result).toEqual({
    data: {
      rows: [
        { first: [1], second: [2] },
        { first: [1], second: [2] },
      ],
    },
  });
});

// @ref LLP 0009#executor
it('coerces boxed scalars once and keeps lazy, pending and failed rows separate', async () => {
  const schema = buildTestSchema('scalar Box type Query { rows: [Row] } type Row { value: Box }');
  const probe = vi.fn(() => undefined);
  const coerceResult = vi.fn((value: unknown) => {
    const n = (value as { n: number }).n;
    if (n === 4) throw new Error('invalid box');
    return n;
  });
  const values = [
    {
      n: 1,
      get then() {
        return probe();
      },
    },
    Promise.resolve({ n: 2 }),
    lazy(() => [{ n: 3 }], 'key'),
    { n: 4 },
    fieldFailure(new Error('no box')),
    null,
    { n: 7 },
  ];
  const result = await execute({
    schema,
    document: parse('{ rows { value } }'),
    root: { rows: values.map(value => ({ value })) },
    scalars: new Map([['Box', { coerceResult }]]),
  });
  expect(result.data).toEqual({ rows: [1, 2, 3, null, null, null, 7].map(value => ({ value })) });
  expect(result.errors?.map(error => error.path)).toEqual([
    ['rows', 3, 'value'],
    ['rows', 4, 'value'],
  ]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(coerceResult).toHaveBeenCalledTimes(5);
});
