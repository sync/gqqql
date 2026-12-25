import { deferredPromise } from '../../../../verification/helpers/deferred';
import { expect, test, vi } from 'vitest';
import {
  buildSchema,
  execute,
  executeSync,
  experimentalExecuteIncrementally,
  GraphQLList,
  parse,
  responsePathAsArray,
  type GraphQLAbstractType,
  type GraphQLInterfaceType,
  type GraphQLObjectType,
  type GraphQLResolveInfo,
} from '../index';

test('binds only hooks reachable through the selected operation and fragment conditions', () => {
  const unrelated = Array.from({ length: 64 }, (_, index) => 'Other' + index);
  const schema = buildSchema(`
    type Query { node: Node other: Other }
    interface Node { id: Int }
    type Item implements Node { id: Int }
    type Hidden implements Node { id: Int }
    interface Other { id: Int }
    ${unrelated.map(name => `type ${name} implements Other { id: Int }`).join('\n')}
  `);
  const document = parse(`
    query Current { node { ...Selected } }
    fragment Selected on Node { ... on Item { id } }
    query Other { other { id } }
  `);
  let reads = 0;
  const probe = {
    get() {
      reads++;
      return undefined;
    },
  };
  Object.defineProperty(schema.getType('Other'), 'resolveType', probe);
  for (const name of ['Hidden', ...unrelated]) {
    const fields = (schema.getType(name) as GraphQLObjectType).getFields();
    Object.defineProperty(fields.id, 'resolve', probe);
  }
  const rootValue = { node: { __typename: 'Item', id: 3 } };
  const request = { schema, document, rootValue, operationName: 'Current' };
  for (let run = 0; run < 2; run++) {
    expect(executeSync(request)).toEqual({ data: { node: { id: 3 } } });
    expect(reads).toBe(0);
  }
});

test.each(['resolveType', 'isTypeOf'])(
  'overlapping executions retain their %s hooks, directive values and aliased paths',
  async hook => {
    const schema = buildSchema(`
    type Query { nodes: [Node] }
    interface Node { id: String }
    type A implements Node { id: String }
    type B implements Node { id: String }
  `);
    const document = parse(`query ($first: Boolean!) {
    list: nodes { one: id @include(if: $first) two: id @skip(if: $first) }
  }`);
    const node = schema.getType('Node') as GraphQLInterfaceType;
    const paths: GraphQLResolveInfo['path'][] = [];
    function run(first: boolean) {
      const name = first ? 'A' : 'B';
      if (hook === 'resolveType') node.resolveType = () => name;
      else
        for (const type of schema.getPossibleTypes(node)) type.isTypeOf = () => type.name === name;
      return execute({
        schema,
        document,
        variableValues: { first },
        rootValue: { nodes: Promise.resolve([{}]) },
        fieldResolver(source, _args, _context, info) {
          if (info.fieldName === 'nodes') return source.nodes;
          paths.push(info.path);
          return info.path.typename;
        },
      });
    }
    expect(await Promise.all([run(true), run(false)])).toEqual([
      { data: { list: [{ one: 'A' }] } },
      { data: { list: [{ two: 'B' }] } },
    ]);
    expect(paths).toHaveLength(2);
    for (const path of paths) {
      expect(path.key).toBe(path.typename === 'A' ? 'one' : 'two');
      expect(path.prev).toEqual({
        key: 0,
        typename: undefined,
        prev: { key: 'list', typename: 'Query', prev: undefined },
      });
    }
    expect(paths[0].prev).not.toBe(paths[1].prev);
  },
);

test('reads the method once and binds it to the current root on each execution', () => {
  const schema = buildSchema('type Query { row(id: ID!): Row } type Row { label: String }');
  const document = parse('query($id: ID!) { item: row(id: $id) { label } }');
  for (const id of [1, 2, 3, 4]) {
    let reads = 0;
    const contextValue = { id };
    const rootValue = {
      get row() {
        reads++;
        return function (
          this: unknown,
          args: { id: string },
          context: unknown,
          info: GraphQLResolveInfo,
        ) {
          expect(this).toBe(rootValue);
          expect(args).toEqual({ id: String(id) });
          expect(context).toBe(contextValue);
          expect(info.rootValue).toBe(rootValue);
          expect(info.variableValues.coerced.id).toBe(String(id));
          return { label: args.id };
        };
      },
    };
    expect(
      executeSync({ schema, document, rootValue, contextValue, variableValues: { id } }),
    ).toEqual({ data: { item: { label: String(id) } } });
    expect(reads).toBe(1);
  }
});

test('keeps returned errors local when replacing a resolver on a reused list query', () => {
  const schema = buildSchema(
    'type Query { rows: [Row] } type Row { child: Child } type Child { message: String }',
  );
  const document = parse('{ list: rows { entry: child { message } } }');
  const child = (schema.getType('Row') as GraphQLObjectType).getFields().child;
  const request = { schema, document, rootValue: { rows: [{ child: { message: 'ok' } }] } };
  const success = { data: { list: [{ entry: { message: 'ok' } }] } };
  for (let run = 0; run < 2; run++) expect(executeSync(request)).toEqual(success);
  for (const cause of [new Error('first'), new Error('second')]) {
    child.resolve = () => cause;
    const result = executeSync(request);
    expect(result.data).toEqual({ list: [{ entry: null }] });
    expect(result.errors).toMatchObject([{ path: ['list', 0, 'entry'] }]);
    expect(result.errors![0].originalError).toBe(cause);
  }
  delete child.resolve;
  expect(executeSync(request)).toEqual(success);
});

test('leaves document validation to the caller at both execution entries', async () => {
  const schema = buildSchema('type Query { value: Int }');
  const request = { schema, document: parse('{ value unknown }'), rootValue: { value: 1 } };
  expect(await execute(request)).toEqual({ data: { value: 1 } });
  expect(await experimentalExecuteIncrementally(request)).toEqual({ data: { value: 1 } });
});

test('keeps staged and ordinary binding separate on the same readonly document', async () => {
  const schema = buildSchema('type Query { a: Int b: Int }');
  const document = parse('{ a ... @defer { b } }');
  const request = { schema, document, rootValue: { a: 1, b: 2 } };
  expect(executeSync(request)).toEqual({ data: { a: 1, b: 2 } });
  const delivery = await experimentalExecuteIncrementally(request);
  if (!('subsequentResults' in delivery)) throw new Error('Expected staged delivery');
  expect(delivery.initialResult.data).toEqual({ a: 1 });
  expect((await delivery.subsequentResults.next()).value).toMatchObject({
    incremental: [{ data: { b: 2 } }],
  });
  expect(executeSync(request)).toEqual({ data: { a: 1, b: 2 } });
});

test('finishes adapted arrays in the initial payload when the stream prefix covers them', async () => {
  const schema = buildSchema('enum Color { RED } type Query { colors: [Color] }');
  for (const colors of [[], ['RED']]) {
    const document = parse('{ colors @stream(initialCount: ' + colors.length + ') }');
    expect(
      await experimentalExecuteIncrementally({ schema, document, rootValue: { colors } }),
    ).toEqual({ data: { colors } });
  }
});

test('retains lazy scalar info and fresh writable arguments for rest parameter resolvers', () => {
  const schema = buildSchema('type Query { rows: [Row] } type Row { n: Int }');
  const document = parse('{ rows { alias: n } }');
  const field = (schema.getType('Row') as GraphQLObjectType).getFields().n;
  const retained: GraphQLResolveInfo[] = [];
  const args = new Set();
  field.resolve = (...call) => {
    const [source, values, context, info] = call;
    expect(context).toBe(retained);
    expect(Object.getPrototypeOf(values)).toBeNull();
    Object.assign(values, { writable: true });
    args.add(values);
    retained.push(info);
    return source;
  };
  const request = { schema, document, contextValue: retained, rootValue: { rows: [1, 2] } };
  for (let i = 0; i < 3; i++) {
    expect(executeSync(request)).toEqual({ data: { rows: [{ alias: 1 }, { alias: 2 }] } });
  }
  expect(args.size).toBe(6);
  retained.forEach((info, index) => {
    expect(info.returnType).toBe(field.type);
    expect(info.path.prev?.key).toBe(index % 2);
    expect(info.path.key).toBe('alias');
    expect(info.fieldNodes).toBe(info.fieldNodes);
    const signal = info.getAbortSignal;
    expect(signal()).toBe(info.getAbortSignal());
    expect(info.returnType).toBe(field.type);
  });
});

test('adapts single list arguments without probing omitted wrapper accessors', () => {
  const schema = buildSchema('type Query { f(xs: [[Int!]!]): Int }');
  const field = schema.getQueryType()!.getFields().f;
  const argument = field.args[0];
  const type = argument.type;
  let reads = 0;
  field.resolve = (_, args) => (Object.hasOwn(args, 'xs') ? args.xs[0][0] : 0);
  const document = parse('{ a: f b: f(xs: [[2]]) c: f }');
  const expected = { data: { a: 0, b: 2, c: 0 } };
  expect(executeSync({ schema, document })).toEqual(expected);
  if (!(type instanceof GraphQLList)) throw new Error('Expected a list');
  const item = type.ofType;
  Object.defineProperty(type, 'ofType', {
    get() {
      reads++;
      return item;
    },
  });
  expect(executeSync({ schema, document })).toEqual(expected);
  expect(reads).toBe(1);
});

test('keeps in-flight bindings stable while reading each live hook once per request', async () => {
  const schema = buildSchema('type Query { row: Row } type Row { id: Int n: Int }');
  const document = parse('{ row { id n } }');
  const fields = (schema.getType('Row') as GraphQLObjectType).getFields();
  let reads = 0;
  let hook = () => 1;
  Object.defineProperty(fields.n, 'resolve', {
    get() {
      reads++;
      return hook;
    },
  });
  const request = { schema, document, rootValue: { row: Promise.resolve({ id: 3 }) } };
  const first = execute(request);
  const second = execute(request);
  hook = () => 2;
  const third = execute(request);
  const fallback = execute({
    ...request,
    fieldResolver: (source, _, __, info) => (info.fieldName === 'id' ? 4 : source[info.fieldName]),
  });
  const expected = (n: number, id = 3) => ({ data: { row: { id, n } } });
  expect(await Promise.all([first, second, third, fallback, execute(request)])).toEqual([
    expected(1),
    expected(1),
    expected(2),
    expected(2, 4),
    expected(2),
  ]);
  expect(reads).toBe(5);
});

test('cancels a retained scalar signal first read after suspension', async () => {
  const schema = buildSchema('type Query { rows: [Row] } type Row { slow: Int required: Int! }');
  const fields = (schema.getType('Row') as GraphQLObjectType).getFields();
  const slow = deferredPromise<number>();
  const required = deferredPromise<number | null>();
  let retained!: GraphQLResolveInfo;
  fields.slow.resolve = (_, __, ___, info) => {
    retained = info;
    return slow.promise;
  };
  fields.required.resolve = () => required.promise;
  const result = execute({
    schema,
    document: parse('{ rows { slow required } }'),
    rootValue: { rows: [{}] },
  });
  const signal = retained.getAbortSignal();
  expect(signal?.aborted).toBe(false);
  required.resolve(null);
  expect(await result).toMatchObject({
    data: { rows: [null] },
    errors: [{ path: ['rows', 0, 'required'] }],
  });
  expect(signal?.aborted).toBe(true);
  slow.resolve(1);
});

test.each([0, 1])('skips resolveType when the iterator aborts before row %i', at => {
  const schema = buildSchema(
    'type Query { rows: [Item] } interface Item { n: Int } type A implements Item { n: Int }',
  );
  const controller = new AbortController();
  const seen: string[] = [];
  const rows = [{ n: 1 }, { n: 2 }];
  rows[Symbol.iterator] = function* (): Generator<(typeof rows)[number], undefined> {
    try {
      if (at === 1) yield rows[0];
      controller.abort();
      yield rows[at];
      seen.push('resumed');
    } finally {
      seen.push('closed');
    }
  };
  const item = schema.getType('Item') as GraphQLInterfaceType;
  item.resolveType = () => {
    seen.push('resolve');
    return 'A';
  };
  const result = executeSync({
    schema,
    document: parse('{ rows { n } }'),
    rootValue: { rows },
    abortSignal: controller.signal,
  });
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
  expect(seen).toEqual(at === 0 ? ['closed'] : ['resolve', 'closed']);
});

test('reads the default abstract discriminator once and respects explicit type resolvers', () => {
  const schema = buildSchema(`
    type Query { node: Node }
    interface Node { id: Int }
    type A implements Node { id: Int }
    type B implements Node { id: Int }
  `);
  const document = parse('{ node { __typename } }');
  let reads = 0;
  let name: unknown = 'A';
  const rootValue = {
    node: {
      get __typename() {
        reads++;
        return name;
      },
    },
  };
  const request = { schema, document, rootValue };
  const a = { data: { node: { __typename: 'A' } } };
  const b = { data: { node: { __typename: 'B' } } };
  expect(executeSync(request)).toEqual(a);
  expect(executeSync({ ...request, typeResolver: () => 'B' })).toEqual(b);
  const node = schema.getType('Node') as GraphQLInterfaceType;
  node.resolveType = () => 'A';
  expect(executeSync({ ...request, typeResolver: () => 'B' })).toEqual(a);
  expect(reads).toBe(1);
  node.resolveType = undefined;
  name = 42;
  (schema.getType('B') as GraphQLObjectType).isTypeOf = () => true;
  expect(executeSync(request)).toEqual(b);
  expect(reads).toBe(2);
});

test('retains concrete and runtime ancestors across merged and shared fragments', () => {
  const schema = buildSchema(`
    type Query { rows: [Row] node: Node }
    interface Node { child: Child }
    type Row implements Node { child: Child }
    type Child { leaf: Leaf }
    type Leaf { value: Int }
  `);
  const document = parse(`
    { a: rows { ...Shared ... on Row { x: child { leaf { value } } } }
      b: rows { ...Shared }
      node { ...Shared } }
    fragment Shared on Row { x: child { leaf { value } } }
  `);
  const retained: GraphQLResolveInfo[] = [];
  (schema.getType('Leaf') as GraphQLObjectType).getFields().value.resolve = (
    _,
    _args,
    _context,
    info,
  ) => {
    retained.push(info);
    return 1;
  };
  const row = { __typename: 'Row', child: { leaf: {} } };
  const result = executeSync({ schema, document, rootValue: { rows: [row], node: row } });
  const item = { x: { leaf: { value: 1 } } };
  expect(result).toEqual({ data: { a: [item], b: [item], node: item } });
  const roots = retained.map(({ path }) => {
    expect(path.typename).toBe('Leaf');
    expect(path.prev).toMatchObject({
      key: 'leaf',
      typename: 'Child',
      prev: { key: 'x', typename: 'Row' },
    });
    const ancestor = path.prev!.prev!.prev!;
    const root = ancestor.key === 0 ? ancestor.prev! : ancestor;
    expect(root.typename).toBe('Query');
    return root.key;
  });
  expect(roots.sort()).toEqual(['a', 'b', 'node']);
});

test('retains the mutation root type through a named fragment', () => {
  const schema = buildSchema(`
    schema { query: Read mutation: Write }
    type Read { id: Int }
    type Write { save: Row }
    type Row { root: String }
  `);
  const document = parse('mutation { saved: save { ...Root } } fragment Root on Row { root }');
  (schema.getType('Row') as GraphQLObjectType).getFields().root.resolve = (
    _,
    _args,
    _context,
    info,
  ) => info.path.prev?.typename;
  expect(executeSync({ schema, document, rootValue: { save: {} } })).toEqual({
    data: { saved: { root: 'Write' } },
  });
});

test('bounds routing through nested fragment diamonds even when no rows resolve', () => {
  const schema = buildSchema('type Query { row: Row } type Row { next: Row id: Int }');
  const fragments = Array.from(
    { length: 25 },
    (_, i) =>
      'fragment F' +
      i +
      ' on Row { a: next { ...F' +
      (i + 1) +
      ' } b: next { ...F' +
      (i + 1) +
      ' } }',
  );
  const document = parse(
    '{ row { ...F0 } } ' + fragments.join(' ') + ' fragment F25 on Row { id }',
  );
  expect(executeSync({ schema, document })).toEqual({ data: { row: null } });
});

test('uses the selected parent for conflicting aliases in unchecked execution', () => {
  const schema = buildSchema(
    'type Query { a: A b: B } type A { child: Leaf } type B { child: Leaf } type Leaf { parent: String }',
  );
  const document = parse(`
    query ($first: Boolean!) {
      x: a @include(if: $first) { child { parent } }
      x: b @skip(if: $first) { child { parent } }
    }
  `);
  (schema.getType('Leaf') as GraphQLObjectType).getFields().parent.resolve = (
    _,
    _args,
    _context,
    info,
  ) => info.path.prev?.typename;
  const rootValue = { a: { child: {} }, b: { child: {} } };
  for (const first of [true, false]) {
    expect(executeSync({ schema, document, rootValue, variableValues: { first } })).toEqual({
      data: { x: { child: { parent: first ? 'A' : 'B' } } },
    });
  }
});

test('preserves sparse paths, returned errors, signals and retained info in direct columnar batches', () => {
  const schema = buildSchema(`
    scalar Tag
    type Query { items: [Item!]! }
    type Item { id: Int! next: Node }
    type Node { label: Tag! }
  `);
  const tag = schema.getType('Tag') as { coerceOutputValue?: (value: unknown) => unknown };
  tag.coerceOutputValue = value => {
    if (value === 'bad') throw new Error('bad tag');
    return '#' + String(value);
  };
  const retained: { info: Record<string, unknown>; path: unknown }[] = [];
  const itemFields = (schema.getType('Item') as GraphQLObjectType).getFields();
  itemFields.id.resolve = (row: { id: number }) => row.id;
  itemFields.next.resolve = (row: { next: unknown }) => row.next;
  const nodeFields = (schema.getType('Node') as GraphQLObjectType).getFields();
  nodeFields.label.resolve = (row: { label: unknown }, args, _ctx, info) => {
    (args as Record<string, unknown>).mutated = true;
    if (row.label === 'err') return new Error('returned boom');
    if (row.label === 'throw') throw new Error('thrown boom');
    const signal = info.getAbortSignal?.();
    expect(signal?.aborted).toBe(false);
    retained.push({ info: info as unknown as Record<string, unknown>, path: info.path });
    return row.label;
  };

  const document = parse('{ items { id next { label } } }');
  const rootValue = {
    items: [
      { id: 0, next: { label: 'a' } },
      { id: 1, next: null },
      { id: 2, next: { label: 'bad' } },
      { id: 3, next: { label: 'err' } },
      { id: 4, next: { label: 'throw' } },
      { id: 5, next: { label: 'z' } },
    ],
  };

  const result = executeSync({ schema, document, rootValue });
  expect(result.data).toEqual({
    items: [
      { id: 0, next: { label: '#a' } },
      { id: 1, next: null },
      { id: 2, next: null },
      { id: 3, next: null },
      { id: 4, next: null },
      { id: 5, next: { label: '#z' } },
    ],
  });
  expect(result.errors?.map(e => ({ message: e.message, path: e.path }))).toEqual([
    { message: 'Scalar "Tag" rejected the value.', path: ['items', 2, 'next', 'label'] },
    { message: 'returned boom', path: ['items', 3, 'next', 'label'] },
    { message: 'thrown boom', path: ['items', 4, 'next', 'label'] },
  ]);
  expect((result.errors?.[0].cause as { cause?: Error } | undefined)?.cause?.message).toBe(
    'bad tag',
  );

  expect(retained).toHaveLength(3);
  const pathList = (p: any) => {
    const out = [];
    for (let cur = p; cur; cur = cur.prev) out.push(cur.key);
    return out.reverse();
  };
  expect(pathList(retained[0].path)).toEqual(['items', 0, 'next', 'label']);
  expect(pathList(retained[2].path)).toEqual(['items', 5, 'next', 'label']);

  const spread = { ...retained[2].info };
  expect(spread.fieldName).toBe('label');
  expect(Object.hasOwn(retained[2].info, 'fieldName')).toBe(true);
  retained[2].info.fieldName = 'changed';
  expect(retained[2].info.fieldName).toBe('changed');
});

test('reconstructs retained paths, fieldNodes, variableValues and signals in reverse order for direct scalar and object batches', () => {
  const schema = buildSchema(`
    type Query { items: [Item]! }
    type Item { label: String next: Node required: String! }
    type Node { tag: String }
  `);
  interface RetainedEntry {
    readonly info: GraphQLResolveInfo;
    readonly getSig: GraphQLResolveInfo['getAbortSignal'];
  }
  const labelEntries: RetainedEntry[] = [];
  const nextEntries: RetainedEntry[] = [];
  const tagEntries: RetainedEntry[] = [];

  const itemFields = (schema.getType('Item') as GraphQLObjectType).getFields();
  itemFields.label.resolve = (row: { label: string }, _args, _ctx, info) => {
    labelEntries.push({ info, getSig: info.getAbortSignal });
    return row.label;
  };
  itemFields.next.resolve = (row: { next: unknown }, _args, _ctx, info) => {
    nextEntries.push({ info, getSig: info.getAbortSignal });
    return row.next;
  };
  itemFields.required.resolve = (row: { required: string | null }) => {
    if (row.required === null) throw new Error('row 1 failed');
    return row.required;
  };
  const nodeFields = (schema.getType('Node') as GraphQLObjectType).getFields();
  nodeFields.tag.resolve = (row: { tag: string }, _args, _ctx, info) => {
    tagEntries.push({ info, getSig: info.getAbortSignal });
    return row.tag;
  };

  const document = parse(`
    query ($v: String) {
      items {
        label
        ... on Item { label }
        next { tag }
        required
      }
    }
  `);
  const rootValue = {
    items: [
      { label: 'a', next: { tag: 't0' }, required: 'ok0' },
      { label: 'b', next: null, required: null },
      { label: 'c', next: { tag: 't2' }, required: 'ok2' },
    ],
  };

  const result = executeSync({ schema, document, rootValue, variableValues: { v: 'hello' } });
  expect(result.data).toEqual({
    items: [
      { label: 'a', next: { tag: 't0' }, required: 'ok0' },
      null,
      { label: 'c', next: { tag: 't2' }, required: 'ok2' },
    ],
  });
  expect(result.errors?.map(e => ({ message: e.message, path: e.path }))).toEqual([
    { message: 'row 1 failed', path: ['items', 1, 'required'] },
  ]);

  expect(labelEntries).toHaveLength(3);
  expect(nextEntries).toHaveLength(3);
  expect(tagEntries).toHaveLength(2);

  const labelSignals: (AbortSignal | undefined)[] = [];
  const nextSignals: (AbortSignal | undefined)[] = [];
  for (const row of [2, 1, 0]) {
    const labelEntry = labelEntries[row];
    expect(responsePathAsArray(labelEntry.info.path)).toEqual(['items', row, 'label']);
    expect(labelEntry.info.path.typename).toBe('Item');
    const labelSig = labelEntry.getSig();
    expect(labelSig).toBe(labelEntry.info.getAbortSignal());
    expect(labelSig?.aborted).toBe(row === 1);
    labelSignals[row] = labelSig;
    expect(labelEntry.info.fieldNodes.map(node => node.name.value)).toEqual(['label', 'label']);
    expect(labelEntry.info.fieldNodes).toBe(labelEntry.info.fieldNodes);
    expect(labelEntry.info.variableValues.coerced).toEqual({ v: 'hello' });

    const nextEntry = nextEntries[row];
    expect(responsePathAsArray(nextEntry.info.path)).toEqual(['items', row, 'next']);
    expect(nextEntry.info.path.typename).toBe('Item');
    const nextSig = nextEntry.getSig();
    expect(nextSig).toBe(nextEntry.info.getAbortSignal());
    expect(nextSig?.aborted).toBe(row === 1);
    nextSignals[row] = nextSig;
    expect(nextEntry.info.fieldNodes.map(node => node.name.value)).toEqual(['next']);
    expect(nextEntry.info.fieldNodes).toBe(nextEntry.info.fieldNodes);
    expect(nextEntry.info.variableValues.coerced).toEqual({ v: 'hello' });
  }
  expect(new Set(labelSignals).size).toBe(3);
  expect(new Set(nextSignals).size).toBe(3);

  const tagSignals: (AbortSignal | undefined)[] = [];
  for (const [entryIndex, itemIndex] of [
    [1, 2],
    [0, 0],
  ] as const) {
    const tagEntry = tagEntries[entryIndex];
    expect(responsePathAsArray(tagEntry.info.path)).toEqual(['items', itemIndex, 'next', 'tag']);
    expect(tagEntry.info.path.typename).toBe('Node');
    expect(tagEntry.info.path.prev?.typename).toBe('Item');
    const tagSig = tagEntry.getSig();
    expect(tagSig).toBe(tagEntry.info.getAbortSignal());
    expect(tagSig?.aborted).toBe(false);
    tagSignals[entryIndex] = tagSig;
    expect(tagEntry.info.fieldNodes.map(node => node.name.value)).toEqual(['tag']);
    expect(tagEntry.info.variableValues.coerced).toEqual({ v: 'hello' });
  }
  expect(tagSignals[0]).not.toBe(tagSignals[1]);
});

test('reads retained direct-batch info asynchronously inside Promise callbacks', async () => {
  const schema = buildSchema(`
    type Query { items: [Item!]! }
    type Item { label: String next: Node }
    type Node { tag: String }
  `);
  const labelGates = [deferredPromise<void>(), deferredPromise<void>(), deferredPromise<void>()];
  const nextGates = [deferredPromise<void>(), deferredPromise<void>(), deferredPromise<void>()];
  const signals: (AbortSignal | undefined)[] = [];

  const itemFields = (schema.getType('Item') as GraphQLObjectType).getFields();
  itemFields.label.resolve = (row: { index: number }, _args, _ctx, info) =>
    labelGates[row.index].promise.then(() => {
      const sig = info.getAbortSignal();
      expect(sig).toBe(info.getAbortSignal());
      expect(sig?.aborted).toBe(false);
      signals.push(sig);
      expect(info.fieldNodes.map(node => node.name.value)).toEqual(['label']);
      expect(info.variableValues.coerced).toEqual({ v: 'async' });
      return responsePathAsArray(info.path).join('.');
    });
  itemFields.next.resolve = (row: { index: number; next: unknown }, _args, _ctx, info) =>
    nextGates[row.index].promise.then(() => {
      expect(responsePathAsArray(info.path)).toEqual(['items', row.index, 'next']);
      expect(info.getAbortSignal()?.aborted).toBe(false);
      return row.next;
    });
  const nodeFields = (schema.getType('Node') as GraphQLObjectType).getFields();
  nodeFields.tag.resolve = (_row: unknown, _args, _ctx, info) =>
    Promise.resolve().then(() => {
      expect(info.getAbortSignal()?.aborted).toBe(false);
      return responsePathAsArray(info.path).join('.');
    });

  const document = parse('query ($v: String) { items { label next { tag } } }');
  const rootValue = {
    items: [
      { index: 0, next: {} },
      { index: 1, next: null },
      { index: 2, next: {} },
    ],
  };

  const pendingResult = execute({ schema, document, rootValue, variableValues: { v: 'async' } });
  for (const index of [2, 1, 0]) {
    labelGates[index].resolve();
    nextGates[index].resolve();
  }

  expect(await pendingResult).toEqual({
    data: {
      items: [
        { label: 'items.0.label', next: { tag: 'items.0.next.tag' } },
        { label: 'items.1.label', next: null },
        { label: 'items.2.label', next: { tag: 'items.2.next.tag' } },
      ],
    },
  });
  expect(new Set(signals).size).toBe(3);
});

test('aborts direct-batch info signals cleanly when external AbortController fires mid-flight', async () => {
  const schema = buildSchema('type Query { items: [Item!]! } type Item { label: String }');
  const controller = new AbortController();
  const gates = [deferredPromise<string>(), deferredPromise<string>(), deferredPromise<string>()];
  const infos: GraphQLResolveInfo[] = [];
  const abortEvents: number[] = [];

  (schema.getType('Item') as GraphQLObjectType).getFields().label.resolve = (
    row: { index: number },
    _args,
    _ctx,
    info,
  ) => {
    infos.push(info);
    if (row.index < 2) {
      const sig = info.getAbortSignal()!;
      expect(sig.aborted).toBe(false);
      sig.addEventListener('abort', () => {
        abortEvents.push(row.index);
      });
    }
    return gates[row.index].promise;
  };

  const pendingResult = execute({
    schema,
    document: parse('{ items { label } }'),
    rootValue: { items: [{ index: 0 }, { index: 1 }, { index: 2 }] },
    abortSignal: controller.signal,
  });

  expect(infos).toHaveLength(3);
  expect(abortEvents).toEqual([]);

  controller.abort();

  expect(abortEvents).toEqual([0, 1]);
  for (const row of [2, 1, 0]) {
    const sig = infos[row].getAbortSignal();
    expect(sig?.aborted).toBe(true);
    expect(sig).toBe(infos[row].getAbortSignal());
    expect(responsePathAsArray(infos[row].path)).toEqual(['items', row, 'label']);
  }

  for (let i = 0; i < gates.length; i++) gates[i].resolve('late-' + i);
  const result = await pendingResult;
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
});

test('isolates writable null-prototype args across direct-batch rows and preserves Proxy contracts on retained info', () => {
  const schema = buildSchema('type Query { items: [Item!]! } type Item { label: String }');
  const seenArgs: Record<string, unknown>[] = [];
  const retained: GraphQLResolveInfo[] = [];

  (schema.getType('Item') as GraphQLObjectType).getFields().label.resolve = (
    row: { index: number },
    args,
    _ctx,
    info,
  ) => {
    expect(Object.getPrototypeOf(args)).toBeNull();
    expect(Object.keys(args)).toEqual([]);
    expect(Object.hasOwn(args, 'x')).toBe(false);
    (args as Record<string, unknown>).x = row.index;
    seenArgs.push(args as Record<string, unknown>);
    retained.push(info);
    return String(row.index);
  };

  const result = executeSync({
    schema,
    document: parse('query ($v: Int) { items { label } }'),
    rootValue: { items: [{ index: 0 }, { index: 1 }, { index: 2 }] },
    variableValues: { v: 42 },
  });
  expect(result).toEqual({ data: { items: [{ label: '0' }, { label: '1' }, { label: '2' }] } });

  expect(new Set(seenArgs).size).toBe(3);
  expect(seenArgs.map(args => args.x)).toEqual([0, 1, 2]);
  expect(retained).toHaveLength(3);

  expect(Object.keys(retained[0])).toEqual([
    'fieldName',
    'fieldNodes',
    'returnType',
    'parentType',
    'path',
    'schema',
    'fragments',
    'rootValue',
    'operation',
    'variableValues',
    'getAbortSignal',
    'getAsyncHelpers',
  ]);
  expect(Object.hasOwn(retained[0], 'path')).toBe(true);
  expect(Object.hasOwn(retained[0], 'missing')).toBe(false);

  const spread = { ...retained[0] };
  expect(spread.fieldName).toBe('label');
  expect(responsePathAsArray(spread.path)).toEqual(['items', 0, 'label']);
  expect(spread.fieldNodes.map(node => node.name.value)).toEqual(['label']);
  expect(spread.variableValues.coerced).toEqual({ v: 42 });
  expect(spread.getAbortSignal()).toBe(retained[0].getAbortSignal());
  expect(spread.getAbortSignal()?.aborted).toBe(false);

  const mutable = retained[1] as unknown as Record<string, unknown>;
  mutable.fieldName = 'edited';
  mutable.extra = 123;
  expect(retained[1].fieldName).toBe('edited');
  expect(mutable.extra).toBe(123);
  expect(Object.hasOwn(retained[1], 'extra')).toBe(true);
  expect(retained[2].fieldName).toBe('label');
  expect(responsePathAsArray(retained[1].path)).toEqual(['items', 1, 'label']);
  expect(retained[1].getAbortSignal()?.aborted).toBe(false);
  expect(retained[1].variableValues.coerced).toEqual({ v: 42 });
  delete mutable.path;
  expect(Object.hasOwn(retained[1], 'path')).toBe(false);
  expect(retained[1].path).toBeUndefined();

  const deletable = retained[2] as unknown as Record<string, unknown>;
  expect(Object.hasOwn(retained[2], 'path')).toBe(true);
  delete deletable.fieldName;
  expect(Object.hasOwn(retained[2], 'fieldName')).toBe(false);
  expect(responsePathAsArray(retained[2].path)).toEqual(['items', 2, 'label']);
  expect(retained[2].getAbortSignal()?.aborted).toBe(false);
});

const abstractResolutionModes = ['__typename', 'resolveType', 'typeResolver', 'predicate'];

test.each(abstractResolutionModes)(
  'bubbles a synchronous object check failure through a required abstract field via %s',
  mode => {
    const schema = buildSchema('type Query { item: Item! } union Item = Row type Row { id: Int }');
    const row = schema.getType('Row') as GraphQLObjectType;
    const check = vi.fn(() => false);
    if (mode === 'predicate') check.mockReturnValueOnce(true);
    row.isTypeOf = check;
    const resolve = () => 'Row';
    if (mode === 'resolveType') {
      (schema.getType('Item') as GraphQLAbstractType).resolveType = resolve;
    }
    const read = vi.fn();
    const result = executeSync({
      schema,
      document: parse('{ item { ... on Row { id } } }'),
      rootValue: { item: { __typename: mode === '__typename' ? 'Row' : undefined, id: read } },
      typeResolver: mode === 'typeResolver' ? resolve : undefined,
    });
    expect(result.data).toBeNull();
    expect(result.errors?.map(error => error.path)).toEqual([['item']]);
    expect(check).toHaveBeenCalledTimes(mode === 'predicate' ? 2 : 1);
    for (const receiver of check.mock.contexts) expect(receiver).toBe(row);
    expect(read).not.toHaveBeenCalled();
  },
);

test.each(abstractResolutionModes)(
  'checks the resolved object before completing abstract list items via %s',
  async mode => {
    const schema = buildSchema(`
      type Query { nodes: [Node] results: [Result] }
      interface Node { secret: String }
      union Result = Secret
      type Secret implements Node { secret: String }
    `);
    const secret = schema.getType('Secret') as GraphQLObjectType;
    const calls: string[] = [];
    secret.isTypeOf = async function (value, context, info) {
      const first = !calls.includes(info.fieldName);
      calls.push(info.fieldName);
      return (mode === 'predicate' && first) || value.owner === context.user;
    };
    const resolve = async () => 'Secret';
    if (mode === 'resolveType') {
      for (const name of ['Node', 'Result']) {
        (schema.getType(name) as GraphQLAbstractType).resolveType = resolve;
      }
    }
    const read = vi.fn();
    const rows = [
      { __typename: mode === '__typename' ? 'Secret' : undefined, owner: 'other', secret: read },
    ];
    const result = execute({
      schema,
      document: parse('{ nodes { secret } results { ... on Secret { secret } } }'),
      rootValue: { nodes: rows, results: rows },
      contextValue: { user: 'viewer' },
      typeResolver: mode === 'typeResolver' ? resolve : undefined,
    });
    secret.isTypeOf = () => true;
    const { data, errors } = await result;
    expect(data).toEqual({ nodes: [null], results: [null] });
    expect(errors?.map(error => error.path)).toEqual([
      ['nodes', 0],
      ['results', 0],
    ]);
    expect(calls).toEqual(
      mode === 'predicate' ? ['nodes', 'results', 'nodes', 'results'] : ['nodes', 'results'],
    );
    expect(read).not.toHaveBeenCalled();
  },
);

test('keeps an empty predicate snapshot when hooks are installed during execution', async () => {
  const schema = buildSchema('type Query { item: Result } union Result = A type A { id: Int }');
  const document = parse('{ item { __typename } }');
  const request = { schema, document, rootValue: { item: Promise.resolve({}) } };
  const pending = execute(request);
  const a = schema.getType('A') as GraphQLObjectType;
  a.isTypeOf = () => true;
  expect(await pending).toMatchObject({ data: { item: null }, errors: [{ path: ['item'] }] });
  expect(await execute(request)).toEqual({ data: { item: { __typename: 'A' } } });
});

test('promiseAll rejects immediately but tracks the remaining inputs until settlement', async () => {
  const schema = buildSchema('type Query { value: Int }');
  const pending = deferredPromise<number>();
  const finished = deferredPromise<void>();
  const notify = vi.fn(() => finished.resolve());
  const failure = new Error('failed');
  schema.getQueryType()!.getFields().value.resolve = (_source, _args, _context, info) =>
    info.getAsyncHelpers().promiseAll([Promise.reject(failure), pending.promise]);
  const result = await execute({
    schema,
    document: parse('{ value }'),
    hooks: { asyncWorkFinished: notify },
  });
  expect(result.errors?.[0].originalError).toBe(failure);
  expect(notify).not.toHaveBeenCalled();
  pending.reject(new Error('late'));
  await finished.promise;
  expect(notify).toHaveBeenCalledTimes(1);
});
