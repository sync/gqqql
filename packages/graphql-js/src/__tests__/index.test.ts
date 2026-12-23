import { expect, test, vi } from 'vitest';
import { fragmentArgumentsOption, resolveFeatures } from '@gqqql/ast/internal';
import { withIncrementalDirectives, withSchemaProfile } from '@gqqql/schema/internal';
import {
  FieldsOnCorrectTypeRule,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLList,
  GraphQLError,
  GraphQLID,
  GraphQLInt,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  MaxIntrospectionDepthRule,
  Source,
  TypeInfo,
  buildSchema,
  execute,
  executeSync,
  experimentalExecuteIncrementally,
  getOperationAST,
  getVariableValues,
  graphqlSync,
  lexicographicSortSchema,
  parse,
  parseValue,
  responsePathAsArray,
  specifiedRules,
  subscribe,
  validate,
  visit,
  visitWithTypeInfo,
  toNativeDocument,
  toNativeNode,
  type GraphQLResolveInfo,
} from '../index';
import { syntaxError as nativeSyntaxError } from '@gqqql/errors';
import { fromErrorRecord } from '../error';
import { validateExecutionArgs } from '../execution';
import { toNativeSchema, wrapSchema } from '../schema/index';
import * as stock from 'graphql';

test('applies the pinned introspection depth rule by default and supports explicit rule replacement', () => {
  const sdl = 'type Query { name: String }';
  const query = `
    { probe: __schema { types { ...F } } }
    fragment F on __Type { fields { type { ...G } } }
    fragment G on __Type { fields { type { fields { name } } } }
  `;
  const schema = buildSchema(sdl);
  const document = parse(query);
  const expected = stock
    .validate(stock.buildSchema(sdl), stock.parse(query))
    .map(({ message }) => ({ message, extensions: { coordinate: 'Query.__schema' } }));
  expect(expected).toHaveLength(1);
  expect(specifiedRules.at(-1)).toBe(MaxIntrospectionDepthRule);
  expect(validate(schema, document).map(error => error.toJSON())).toEqual(expected);
  expect(validate(schema, document, [...specifiedRules]).map(error => error.toJSON())).toEqual(
    expected,
  );
  expect(
    validate(schema, document, [MaxIntrospectionDepthRule]).map(error => error.toJSON()),
  ).toEqual(expected);
  expect(validate(schema, document, [])).toEqual([]);
});

test('uses independent conversions for visitor replacements and keeps original resolver nodes', () => {
  const schema = buildSchema(
    'type Query { parent(value: Int!): Parent! } type Parent { a: Int! b: Int! }',
  );
  const document = structuredClone(
    parse(`
    query Example($value: Int = 1) {
      parent(value: $value) { a @include(if: true) ...First }
    }
    fragment First on Parent { b }
    fragment Second on Parent { alternate: b }
  `),
  );
  const infos: GraphQLResolveInfo[] = [];
  schema.getQueryType()!.getFields().parent.resolve = (_, args, __, info) => {
    infos.push(info);
    return { a: args.value, b: Number(args.value) * 2 };
  };
  const run = (input: typeof document) => executeSync({ schema, document: input });
  expect(run(document)).toEqual({ data: { parent: { a: 1, b: 2 } } });
  const changed = visit(document, {
    IntValue: node => ({ ...node, value: '3' }),
    BooleanValue: node => ({ ...node, value: false }),
    FragmentSpread: node => ({ ...node, name: { ...node.name, value: 'Second' } }),
  });
  expect(toNativeDocument(changed)).not.toBe(toNativeDocument(document));
  expect(run(changed)).toEqual({ data: { parent: { alternate: 6 } } });
  const literal = visit(changed, {
    Argument: node =>
      node.name.value === 'value' ? { ...node, value: { kind: Kind.INT, value: '5' } } : undefined,
  });
  expect(run(literal)).toEqual({ data: { parent: { alternate: 10 } } });
  expect(run(document)).toEqual({ data: { parent: { a: 1, b: 2 } } });
  for (const [index, input] of [document, changed, literal, document].entries()) {
    const operation = getOperationAST(input)!;
    expect(infos[index].operation).toBe(operation);
    expect(infos[index].fieldNodes[0]).toBe(operation.selectionSet.selections[0]);
  }
  expect(infos[0].fieldNodes[0].arguments?.[0].value.kind).toBe(Kind.VARIABLE);
  expect(infos[2].fieldNodes[0].arguments?.[0].value).toMatchObject({ kind: Kind.INT, value: '5' });
});

test('keeps foreign conversions local to each call and exposes original resolver nodes', () => {
  const schema = buildSchema('type Query { first: Int! }');
  const read = vi.fn(() => 'first');
  const field = {
    kind: Kind.FIELD,
    name: {
      kind: Kind.NAME,
      get value() {
        return read();
      },
    },
  } as const;
  const document = {
    kind: Kind.DOCUMENT,
    definitions: [
      {
        kind: Kind.OPERATION_DEFINITION,
        operation: 'query',
        selectionSet: { kind: Kind.SELECTION_SET, selections: [field] },
      },
    ],
  } as const;
  expect(validate(schema, document, [FieldsOnCorrectTypeRule])).toEqual([]);
  const native = toNativeDocument(document);
  expect(toNativeNode(document)).not.toBe(native);
  read.mockClear();
  const infos: GraphQLResolveInfo[] = [];
  schema.getQueryType()!.getFields().first.resolve = (_, __, ___, info) => {
    infos.push(info);
    return 1;
  };
  for (let i = 0; i < 3; i++) {
    expect(executeSync({ schema, document })).toEqual({ data: { first: 1 } });
    expect(infos[i].operation).toBe(document.definitions[0]);
    expect(infos[i].fieldNodes[0]).toBe(field);
  }
  expect(read).toHaveBeenCalledTimes(3);
});

test('preserves supplied locations and extension metadata on merged foreign fields', () => {
  const schema = buildSchema('type Query { first: Int! }');
  const metadata = { trace: true };
  const document = visit(
    stock.parse('{ alias: first ...F } fragment F on Query { alias: first }'),
    {
      Field: field => ({ ...field, metadata }),
    },
  );
  const [operation, fragment] = document.definitions;
  if (operation.kind !== Kind.OPERATION_DEFINITION || fragment.kind !== Kind.FRAGMENT_DEFINITION)
    throw new Error('Expected definitions');
  const fields = [operation.selectionSet.selections[0], fragment.selectionSet.selections[0]];
  const infos: GraphQLResolveInfo[] = [];
  schema.getQueryType()!.getFields().first.resolve = (_, __, ___, info) => {
    infos.push(info);
    return 1;
  };
  expect(validate(schema, document)).toEqual([]);
  expect(executeSync({ schema, document })).toEqual({ data: { alias: 1 } });
  const info = infos[0];
  expect(info.operation).toBe(operation);
  expect(info.fragments.F).toBe(fragment);
  expect(info.fieldNodes).toHaveLength(2);
  for (const [index, node] of info.fieldNodes.entries()) {
    expect(node).toBe(fields[index]);
    expect(node.loc).toBe(fields[index].loc);
    expect(node.loc?.start).toBe(index === 0 ? 2 : 44);
    expect(Reflect.get(node, 'metadata')).toBe(metadata);
  }
});

test('keeps deferred work on the original document across visitor replacements', async () => {
  const schema = buildSchema('type Query { first: Int! second: Int! }');
  const document = structuredClone(parse('{ ... @defer { first } }'));
  const args = { schema, document, rootValue: { first: 1, second: 2 } };
  const first = await experimentalExecuteIncrementally(args);
  if (!('subsequentResults' in first)) throw new Error('Expected incremental results');
  const replacement = visit(document, {
    Field: node => ({ ...node, name: { ...node.name, value: 'second' } }),
  });
  const second = await experimentalExecuteIncrementally({ ...args, document: replacement });
  if (!('subsequentResults' in second)) throw new Error('Expected incremental results');
  expect((await first.subsequentResults.next()).value?.incremental).toEqual([
    { id: '0', data: { first: 1 } },
  ]);
  expect((await second.subsequentResults.next()).value?.incremental).toEqual([
    { id: '0', data: { second: 2 } },
  ]);
});

test('preserves nested list projection and opaque scalar values across response publication', async () => {
  const opaque = Object.freeze(['custom scalar']);
  const scalar = new GraphQLScalarType({
    name: 'Opaque',
    coerceOutputValue: value => value,
  });
  const itemType = new GraphQLObjectType({
    name: 'Item',
    fields: { value: { type: new GraphQLNonNull(GraphQLString) }, opaque: { type: scalar } },
  });
  const source = [[{ value: 'ok', opaque }, { value: null }], null];
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        rows: {
          type: new GraphQLList(new GraphQLList(itemType)),
          resolve: () => Promise.resolve(source),
        },
      },
    }),
  });
  const result = await execute({ schema, document: parse('{ nested: rows { value opaque } }') });
  expect(result).toMatchObject({
    data: { nested: [[{ value: 'ok', opaque }, null], null] },
    errors: [{ path: ['nested', 0, 1, 'value'] }],
  });
  const nested = result.data?.nested as ({ opaque: unknown } | null)[][];
  expect(nested[0][0]?.opaque).toBe(opaque);
  expect(nested).not.toBe(source);
  expect(source[0]).toHaveLength(2);
});

test('keeps isolated scalar resolver info and hook snapshots per execution', async () => {
  const schema = buildSchema('type Query { value: String!, other: String }');
  const definition = schema.getQueryType()!.getFields().value;
  const document = parse('query Single { alias: value }');
  const held: GraphQLResolveInfo[] = [];
  let resolveOld: ((value: string) => void) | undefined;
  const rootValue = { value: 'root' };
  definition.resolve = (root, args, context, info) => {
    expect(root).toBe(rootValue);
    expect(context).toBe('first');
    expect(Object.getPrototypeOf(args)).toBeNull();
    held.push(info);
    return new Promise<string>(resolve => {
      resolveOld = resolve;
    });
  };
  const pending = execute({ schema, document, rootValue, contextValue: 'first' });
  definition.resolve = (_root, _args, _context, ...[info]) => {
    held.push(info);
    return 'new';
  };
  expect(executeSync({ schema, document })).toEqual({ data: { alias: 'new' } });
  resolveOld?.('old');
  expect(await pending).toEqual({ data: { alias: 'old' } });
  const [first, second] = held;
  expect(first.path).toEqual({ prev: undefined, key: 'alias', typename: 'Query' });
  expect(first.path).toBe(first.path);
  expect(first.path).not.toBe(second.path);
  expect(first.getAbortSignal()).toBe(first.getAbortSignal());
  expect(first.getAbortSignal()).not.toBe(second.getAbortSignal());
  expect(first.getAbortSignal()?.aborted).toBe(false);
  expect(first.fieldNodes[0].alias?.value).toBe('alias');
  expect(first.operation.name?.value).toBe('Single');
  expect(first.operation).toBe(document.definitions[0]);
  expect(first.rootValue).toBe(rootValue);
  expect(first.fieldNodes).not.toBe(second.fieldNodes);
  expect(first.fragments).not.toBe(second.fragments);
  expect(first.variableValues).toEqual({ sources: {}, coerced: {} });
  expect(first.variableValues.coerced).not.toBe(second.variableValues.coerced);
  expect(Object.keys(first)).toEqual(Object.keys(second));

  definition.resolve = () => {
    throw new Error('resolver failure');
  };
  expect(executeSync({ schema, document })).toMatchObject({
    data: null,
    errors: [{ message: 'resolver failure', path: ['alias'] }],
  });

  const controller = new AbortController();
  let resolverSignal: AbortSignal | undefined;
  let standardInfo: GraphQLResolveInfo | undefined;
  definition.resolve = (_root, _args, _context, info) => {
    standardInfo = info;
    resolverSignal = info.getAbortSignal();
    return new Promise(() => {});
  };
  const aborted = execute({ schema, document, abortSignal: controller.signal });
  expect(standardInfo?.path).toEqual(first.path);
  expect(standardInfo?.fieldNodes).toEqual(first.fieldNodes);
  expect(standardInfo?.operation).toBe(first.operation);
  expect(resolverSignal?.aborted).toBe(false);
  controller.abort();
  expect(await aborted).toMatchObject({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
  expect(resolverSignal?.aborted).toBe(true);

  const lateRead = new AbortController();
  let readAfterAbort: GraphQLResolveInfo['getAbortSignal'] | undefined;
  definition.resolve = (_root, _args, _context, info) => {
    readAfterAbort = info.getAbortSignal;
    return new Promise(() => {});
  };
  const interrupted = execute({ schema, document, abortSignal: lateRead.signal });
  lateRead.abort();
  await interrupted;
  expect(readAfterAbort?.()?.aborted).toBe(true);

  const completed = new AbortController();
  definition.resolve = (_root, _args, _context, info) => {
    resolverSignal = info.getAbortSignal();
    return 'finished';
  };
  expect(executeSync({ schema, document, abortSignal: completed.signal })).toEqual({
    data: { alias: 'finished' },
  });
  completed.abort();
  expect(resolverSignal?.aborted).toBe(false);

  definition.resolve = undefined;
  const methodRoot = {
    value(_args: unknown, _context: unknown, info: GraphQLResolveInfo) {
      expect(this).toBe(methodRoot);
      return String(info.path.key);
    },
  };
  expect(executeSync({ schema, document, rootValue: methodRoot })).toEqual({
    data: { alias: 'alias' },
  });
  expect(
    executeSync({ schema, document, rootValue: methodRoot, fieldResolver: () => 'fallback' }),
  ).toEqual({ data: { alias: 'fallback' } });
});

test('keeps fragment locals separate across aliases and cached shim executions', () => {
  const schema = buildSchema('type Query { value(n: Int!): Int! }');
  schema.getQueryType()!.getFields().value.resolve = (_source, args) => args.n;
  const source = `
    query ($input: Int!) { ...Left(n: $input) ...Right(n: 4) }
    fragment Left($n: Int!) on Query { left: value(n: $n) }
    fragment Right($n: Int!) on Query { right: value(n: $n) }
  `;
  expect(() => parse(source)).toThrow();
  const document = parse(source, { [fragmentArgumentsOption]: true });
  expect(validate(schema, document)).toEqual([]);
  for (const input of [2, 3]) {
    expect(executeSync({ schema, document, variableValues: { input } })).toEqual({
      data: { left: input, right: 4 },
    });
  }
});

test('executes fragment arguments on an unbound schema with declared delivery directives', () => {
  const schema = buildSchema(`
    directive @defer(label: String, if: Boolean = true) on FRAGMENT_SPREAD | INLINE_FRAGMENT
    directive @stream(label: String, initialCount: Int = 0, if: Boolean = true) on FIELD
    type Query { value(n: Int!): Int! }
  `);
  const document = parse('{ ...F(n: 4) } fragment F($n: Int!) on Query { value(n: $n) }', {
    [fragmentArgumentsOption]: true,
  });
  expect(validate(schema, document)).toEqual([]);
  expect(
    executeSync({ schema, document, rootValue: { value: ({ n }: { n: number }) => n } }),
  ).toEqual({ data: { value: 4 } });
});

test('preserves native argument keys when the public argument layout is reordered', () => {
  const schema = buildSchema(
    'type Query { value(first: Int, absent: Int, last: Int = 5): String! }',
  );
  const definition = schema.getQueryType()!.getFields().value;
  definition.resolve = (_source, args) => JSON.stringify(args);
  const document = parse('{ a: value(first: 1) b: value(first: 2, last: null) }');
  const expected = { data: { a: '{"first":1,"last":5}', b: '{"first":2,"last":null}' } };
  expect(executeSync({ schema, document })).toEqual(expected);
  const readType = vi.fn(() => {
    throw new Error('Omitted argument type was read');
  });
  Object.defineProperty(definition.args[1], 'type', { get: readType });
  expect(executeSync({ schema, document })).toEqual(expected);
  expect(readType).not.toHaveBeenCalled();
  Object.assign(definition, { args: [...definition.args].reverse() });
  expect(executeSync({ schema, document })).toEqual(expected);
});

test('shares coerced variable inputs and separates outer arguments and executions', () => {
  const schema = buildSchema(`
    input Config { nums: [Int!]! = [3] }
    type Query { value(input: Config!, other: [Int!]!): Int! }
  `);
  const document = parse(`query($input: Config!, $other: [Int!]!) {
    a: value(input: $input, other: $other)
    b: value(input: $input, other: $other)
  }`);
  const argumentsSeen: Array<{ input: { nums: number[] }; other: number[] }> = [];
  schema.getQueryType()!.getFields().value.resolve = (_root, args, _context, info) => {
    const typed = args as { input: { nums: number[] }; other: number[] };
    argumentsSeen.push(typed);
    expect(info.variableValues.coerced.input).toBe(typed.input);
    return typed.input.nums.length + typed.other.length;
  };
  const variableValues = { input: {}, other: [2] };
  for (let index = 0; index < 2; index++) {
    expect(executeSync({ schema, document, variableValues })).toEqual({ data: { a: 2, b: 2 } });
  }
  const [first, second, next, last] = argumentsSeen;
  expect(first).not.toBe(second);
  expect(first.input).toBe(second.input);
  expect(first.other).toBe(second.other);
  expect(first.other).not.toBe(variableValues.other);
  expect(next.input).toBe(last.input);
  expect(first.input).not.toBe(next.input);
  expect(first.input.nums).toBe(next.input.nums);
  expect(Object.isFrozen(first.input.nums)).toBe(process.env.NODE_ENV === 'development');
  expect(first.other).not.toBe(next.other);
});

test('keeps fragment input bindings distinct from operation variables', () => {
  const schema = buildSchema('input Config { n: Int! } type Query { value(input: Config!): Int! }');
  const document = parse(
    `
    query($input: Config!) {
      ...Root(input: $input)
      ...Local(input: { n: 2 })
    }
    fragment Root($input: Config!) on Query { a: value(input: $input) }
    fragment Local($input: Config!) on Query { b: value(input: $input) }
  `,
    { [fragmentArgumentsOption]: true },
  );
  const inputs: unknown[] = [];
  schema.getQueryType()!.getFields().value.resolve = (_root, { input }) => {
    inputs.push(input);
    return input.n;
  };
  expect(executeSync({ schema, document, variableValues: { input: { n: 1 } } })).toEqual({
    data: { a: 1, b: 2 },
  });
  expect(inputs[0]).not.toBe(inputs[1]);
});

test('keeps supplied OneOf paths and identity enum mappings live across mutation aliases', () => {
  const schema = buildSchema(`
    enum Color { RED }
    input Choice @oneOf { code: String color: Color unused: Color }
    input Config { choice: Choice! nums: [Int!]! = [3] }
    type Query { noop: Int }
    type Mutation { set(config: Config!): String! }
  `);
  const red = (schema.getType('Color') as GraphQLEnumType).getValue('RED')!;
  const fields = (schema.getType('Choice') as GraphQLInputObjectType).getFields();
  Object.defineProperty(fields.unused, 'type', {
    get() {
      throw new Error('Omitted field');
    },
  });
  const document = parse(`mutation($a: Config!, $b: Config!) {
    first: set(config: $a) second: set(config: $a) third: set(config: $b) last: set(config: $b)
  }`);
  schema.getMutationType()!.getFields().set.resolve = (_, args) => {
    const { choice, nums } = args.config;
    args.config = null;
    if (choice.color) red.value = 'changed';
    return (choice.code ?? choice.color) + nums[0];
  };
  const code = { choice: { code: 'plain' } };
  const color = { choice: { color: 'RED' } };
  for (const a of [code, color]) {
    red.value = 'RED';
    const result = executeSync({ schema, document, variableValues: { a, b: color } });
    expect(result.data).toEqual(
      a === code
        ? { first: 'plain3', second: 'plain3', third: 'RED3', last: 'changed3' }
        : { first: 'RED3', second: 'changed3', third: 'changed3', last: 'changed3' },
    );
  }
});

test('reads supplied input field type getters on each alias', () => {
  const schema = buildSchema('input Config { n: Int } type Query { value(input: Config): Int }');
  const field = (schema.getType('Config') as GraphQLInputObjectType).getFields().n;
  const get = vi.fn(() => GraphQLInt);
  Object.defineProperty(field, 'type', { get });
  const document = parse('query($v: Config) { a: value(input: $v) b: value(input: $v) }');
  schema.getQueryType()!.getFields().value.resolve = (_, { input }) => input.n;
  expect(executeSync({ schema, document, variableValues: { v: { n: 3 } } })).toEqual({
    data: { a: 3, b: 3 },
  });
  expect(get).toHaveBeenCalledTimes(2);
});

test('falls back when a supplied input field rejects descriptor inspection', () => {
  const schema = buildSchema('input Config { n: Int } type Query { value(input: Config): Int }');
  const fields = (schema.getType('Config') as GraphQLInputObjectType).getFields();
  fields.n = new Proxy(fields.n, {
    getOwnPropertyDescriptor() {
      throw new Error('Unexpected descriptor inspection');
    },
  });
  schema.getQueryType()!.getFields().value.resolve = (_, { input }) => input.n;
  const document = parse('query($v: Config) { a: value(input: $v) b: value(input: $v) }');
  expect(executeSync({ schema, document, variableValues: { v: { n: 3 } } })).toEqual({
    data: { a: 3, b: 3 },
  });
});

test.each(['RED', 'mapped'])(
  'uses the supplied field type read when a proxy hides an enum initially mapped to %s',
  initial => {
    const schema = buildSchema(
      'enum Color { RED } input Config { n: String } type Query { value(input: Config): String }',
    );
    const color = schema.getType('Color') as GraphQLEnumType;
    const red = color.getValue('RED')!;
    red.value = initial;
    const fields = (schema.getType('Config') as GraphQLInputObjectType).getFields();
    fields.n = new Proxy(fields.n, {
      get(target, key, receiver) {
        return key === 'type' ? color : Reflect.get(target, key, receiver);
      },
    });
    schema.getQueryType()!.getFields().value.resolve = (_, { input }) => {
      red.value = 'changed';
      return input.n;
    };
    const document = parse('query($v: Config) { a: value(input: $v) b: value(input: $v) }');
    expect(executeSync({ schema, document, variableValues: { v: { n: 'RED' } } })).toEqual({
      data: { a: initial, b: 'changed' },
    });
  },
);

test('projects variable enums after all raw source getters for one or several enum variables', () => {
  const schema = buildSchema('enum Color { RED } type Query { value: Int }');
  const red = (schema.getType('Color') as GraphQLEnumType).getValue('RED')!;
  for (const extra of ['', ', $b: Color = RED']) {
    const document = parse('query($a: Color!, $n: Int!' + extra + ') { value }');
    const definitions = getOperationAST(document)!.variableDefinitions!;
    let reads = 0;
    const inputs = {
      a: 'RED',
      get n() {
        red.value = ++reads;
        return reads;
      },
    };
    const variables = getVariableValues(schema, definitions, inputs).variableValues!;
    expect(variables.coerced).toEqual(extra ? { a: 2, n: 1, b: 2 } : { a: 2, n: 1 });
    expect(variables.sources.n.value).toBe(2);
  }
});

test('reads live enum internals in otherwise shareable variable inputs', () => {
  const schema = buildSchema(`
    enum Choice { FIRST }
    input Config { choice: Choice! nums: [Int!]! }
    type Query { value(input: Config!): String! }
  `);
  const choice = schema.getType('Choice') as GraphQLEnumType;
  const member = choice.getValue('FIRST')!;
  member.value = 1;
  schema.getQueryType()!.getFields().value.resolve = (_root, { input }) => {
    const result = `${input.choice}:${input.nums.join(',')}`;
    member.value = 2;
    return result;
  };
  const variableValues = { value: { choice: 'FIRST', nums: [3] } };
  expect(
    executeSync({
      schema,
      document: parse('query($value: Config!) { a: value(input: $value) b: value(input: $value) }'),
      variableValues,
    }),
  ).toEqual({ data: { a: '1:3', b: '2:3' } });
  expect(variableValues.value.nums).toEqual([3]);
});

test('projects only changed branches of recursive inputs with live enum defaults', () => {
  const schema = buildSchema(`
    scalar Opaque
    enum Choice { FIRST }
    input Config { nested: [Config!] choice: Choice = FIRST unused: Choice opaque: Opaque nums: [Int!] }
    type Query { value(input: Config!): Boolean! }
  `);
  const member = (schema.getType('Choice') as GraphQLEnumType).getValue('FIRST')!;
  const opaque = {
    get value() {
      throw new Error('Unexpected scalar access');
    },
  };
  (schema.getType('Opaque') as GraphQLScalarType).coerceInputValue = () => opaque;
  const unused = (schema.getType('Config') as GraphQLInputObjectType).getFields().unused;
  Object.defineProperty(unused, 'type', {
    get() {
      throw new Error('Unexpected type access');
    },
  });
  const mapped = Symbol('mapped');
  const seen: Array<{ nested: { choice: unknown; opaque: unknown; nums: number[] }[] }> = [];
  schema.getQueryType()!.getFields().value.resolve = (_root, { input }, _context, info) => {
    if (!seen.length) expect(input).toBe(info.variableValues.coerced.v);
    seen.push(input);
    member.value = mapped;
    return true;
  };
  expect(
    executeSync({
      schema,
      document: parse('query($v: Config!) { a: value(input: $v) b: value(input: $v) }'),
      variableValues: {
        v: { choice: null, nested: [{ opaque: true, nums: [1] }, { choice: null }] },
      },
    }),
  ).toEqual({ data: { a: true, b: true } });
  const [first, second] = seen;
  expect(Object.getPrototypeOf(second)).toBeNull();
  expect(first.nested[0].choice).toBe('FIRST');
  expect(second.nested[0].choice).toBe(mapped);
  expect(second.nested[0].opaque).toBe(opaque);
  expect(second.nested[0].nums).toBe(first.nested[0].nums);
  expect(second.nested[1]).toBe(first.nested[1]);
});

test('passes constant and substituted scalar literals to the live hook', () => {
  const schema = buildSchema('scalar Token type Query { value(input: Token): Boolean! }');
  const token = schema.getType('Token') as GraphQLScalarType;
  const result = Symbol('result');
  const read = vi.fn(() => result);
  token.coerceInputLiteral = read;
  schema.getQueryType()!.getFields().value.resolve = (_root, { input }) => input === result;
  const source = '{ value(input: { nums: [1, 2] }) }';
  expect(graphqlSync({ schema, source })).toEqual({ data: { value: true } });
  expect(read).toHaveBeenCalledExactlyOnceWith(parseValue('{ nums: [1, 2] }'));
  expect(executeSync({ schema, document: parse(source) })).toEqual({ data: { value: true } });
  expect(read).toHaveBeenLastCalledWith(parseValue('{ nums: [1, 2] }'));
  expect(token.parseLiteral(parseValue('{ nums: [$n] }'), { n: 5 })).toBe(result);
  expect(read).toHaveBeenLastCalledWith(parseValue('{ nums: [5] }'));
  const document = parse('query($n: Int!) { value(input: { nums: [1, $n] }) }');
  expect(executeSync({ schema, document, variableValues: { n: 3 } })).toEqual({
    data: { value: true },
  });
  expect(read).toHaveBeenLastCalledWith(parseValue('{ nums: [1, 3] }'));
  token.coerceInputLiteral = undefined;
  token.parseLiteral = vi.fn(() => result);
  expect(graphqlSync({ schema, source })).toEqual({ data: { value: true } });
  expect(token.parseLiteral).toHaveBeenCalledExactlyOnceWith(
    parseValue('{ nums: [1, 2] }'),
    undefined,
  );
});

test('does not snapshot an unchecked scalar object as an input container', () => {
  const schema = buildSchema(`
    scalar Opaque
    input Config { n: Int! }
    type Query { value(input: Config!): Int! }
  `);
  const scalar = schema.getType('Opaque') as GraphQLScalarType;
  let reads = 0;
  scalar.coerceInputValue = () => ({
    get n() {
      return ++reads;
    },
  });
  schema.getQueryType()!.getFields().value.resolve = (_root, { input }) => input.n;
  expect(
    executeSync({
      schema,
      document: parse('query($value: Opaque!) { a: value(input: $value) b: value(input: $value) }'),
      variableValues: { value: true },
    }),
  ).toEqual({ data: { a: 1, b: 2 } });
  expect(reads).toBe(2);
});

test('retains linked path identity for sibling leaf resolvers in concrete lists', () => {
  const schema = buildSchema('type Query { rows: [Row!]! } type Row { id: Int! label: String! }');
  const query = schema.getQueryType()!;
  const row = schema.getType('Row') as GraphQLObjectType;
  const document = parse('{ entries: rows { key: id label } }');
  const root: GraphQLResolveInfo[] = [];
  const ids: GraphQLResolveInfo[] = [];
  const labels: GraphQLResolveInfo[] = [];
  query.getFields().rows.resolve = (_source, _args, _context, info) => {
    root.push(info);
    return [
      { id: 1, label: 'a' },
      { id: 2, label: 'b' },
    ];
  };
  row.getFields().id.resolve = (source, _args, _context, info) => {
    ids.push(info);
    return source.id;
  };
  row.getFields().label.resolve = (source, _args, _context, info) => {
    labels.push(info);
    return source.label;
  };
  expect(executeSync({ schema, document })).toEqual({
    data: {
      entries: [
        { key: 1, label: 'a' },
        { key: 2, label: 'b' },
      ],
    },
  });
  expect(ids).toHaveLength(2);
  expect(labels).toHaveLength(2);
  for (const [index, info] of ids.entries()) {
    const label = labels[index];
    expect(info.path).not.toBe(label.path);
    expect(info.path.prev).toBe(label.path.prev);
    expect(info.path.prev?.prev).toBe(root[0].path);
    expect(info.path.prev?.key).toBe(index);
    expect(info.path.key).toBe('key');
    expect(info.path.typename).toBe('Row');
    expect(info.path).toBe(info.path);
  }
  expect(ids[0].path.prev).not.toBe(ids[1].path.prev);
});

test.each(['parsed', 'foreign'])(
  'retains aliased paths across nested named spreads in %s documents',
  ownership => {
    const schema = buildSchema(
      'type Query { rows: [[Row!]!]! } type Row { id: Int! label: String! }',
    );
    const parsed = parse(`
    query { entries: rows { ...RowFields } again: rows { ...Keys } }
    fragment RowFields on Row { label ...Keys }
    fragment Keys on Row { key: id }
  `);
    const document = ownership === 'parsed' ? parsed : structuredClone(parsed);
    const calls: GraphQLResolveInfo[] = [];
    const row = schema.getType('Row') as GraphQLObjectType;
    row.getFields().id.resolve = (source, _args, _context, info) => {
      calls.push(info);
      return source.id;
    };
    row.getFields().label.resolve = (source, _args, _context, info) => {
      calls.push(info);
      return source.label;
    };
    const run = () =>
      executeSync({ schema, document, rootValue: { rows: [[{ id: 1, label: 'a' }]] } });
    for (let request = 0; request < 2; request++) {
      expect(run()).toEqual({
        data: { entries: [[{ label: 'a', key: 1 }]], again: [[{ key: 1 }]] },
      });
    }
    const [label, key, again, nextLabel, nextKey] = calls;
    const indexPath = {
      key: 0,
      typename: undefined,
      prev: {
        key: 0,
        typename: undefined,
        prev: { key: 'entries', typename: 'Query', prev: undefined },
      },
    };
    expect(key.path).toEqual({ key: 'key', typename: 'Row', prev: indexPath });
    expect(label.path.prev).toBe(key.path.prev);
    expect(again.path.prev).not.toBe(key.path.prev);
    expect(nextLabel.path.prev).toBe(nextKey.path.prev);
    expect(nextKey.path).toEqual(key.path);
    expect(nextKey.path.prev).not.toBe(key.path.prev);
    expect(again.path.prev?.prev?.prev?.key).toBe('again');
    expect(key.operation).toBe(document.definitions[0]);
    expect(key.fragments.Keys).toBe(document.definitions[2]);
  },
);

test.each([
  ['...Fields ...Fields', 'fragment Fields on Row { id }', 1],
  ['id ...Fields', 'fragment Fields on Row { id }', 2],
  ['...Fields @skip(if: true) ...Fields @include(if: true)', 'fragment Fields on Row { id }', 1],
  ['...Fields', 'fragment Fields on Node { id }', 1],
  ['...Fields(n: 1)', 'fragment Fields($n: Int!) on Row { id(n: $n) }', 1],
])('preserves collection and paths for %s with %s', (selection, fragment, nodeCount) => {
  const schema = buildSchema(`
    type Query { row: Row! }
    interface Node { id: Int! }
    type Row implements Node { id(n: Int): Int! }
  `);
  const document = parse(`{ alias: row { ${selection} } } ${fragment}`, {
    [fragmentArgumentsOption]: true,
  });
  const row = schema.getType('Row') as GraphQLObjectType;
  const resolver = vi.fn((_source, _args, _context, info: GraphQLResolveInfo) => {
    expect(info.fieldNodes).toHaveLength(nodeCount);
    expect(info.path).toEqual({
      key: 'id',
      typename: 'Row',
      prev: { key: 'alias', typename: 'Query', prev: undefined },
    });
    return 1;
  });
  row.getFields().id.resolve = resolver;
  expect(executeSync({ schema, document, rootValue: { row: {} } })).toEqual({
    data: { alias: { id: 1 } },
  });
  expect(resolver).toHaveBeenCalledTimes(1);
});

test('builds stable resolver info for multiple roots, arguments and nested fields', () => {
  const schema = buildSchema(
    'type Query { entry(id: ID!): Entry! count(n: Int!): Int! } type Entry { id: ID! }',
  );
  const query = schema.getQueryType()!;
  const entryType = schema.getType('Entry') as GraphQLObjectType;
  const document = parse(
    'query View($id: ID!, $count: Int!) { item: entry(id: $id) { id } first: count(n: $count) second: count(n: 2) }',
  );
  const infos = new Map<string | number, GraphQLResolveInfo>();
  let reads = 0;
  const variableValues = {
    get id() {
      reads++;
      return 7;
    },
    count: 1,
  };
  query.getFields().entry.resolve = (_source, { id }, _context, info) => {
    infos.set(info.path.key, info);
    return { id };
  };
  query.getFields().count.resolve = (_source, { n }, _context, info) => {
    infos.set(info.path.key, info);
    return n;
  };
  entryType.getFields().id.resolve = (source, _args, _context, info) => {
    infos.set(info.path.key, info);
    return source.id;
  };
  expect(executeSync({ schema, document, variableValues })).toEqual({
    data: { item: { id: '7' }, first: 1, second: 2 },
  });
  expect(reads).toBe(1);
  const item = infos.get('item')!;
  const child = infos.get('id')!;
  const first = infos.get('first')!;
  const second = infos.get('second')!;
  expect(item.operation).toBe(document.definitions[0]);
  expect(first.operation).toBe(item.operation);
  expect(child.path.prev).toBe(item.path);
  expect(child.parentType).toBe(entryType);
  expect(item.returnType).toBe(query.getFields().entry.type);
  expect(first.fieldNodes[0].alias?.value).toBe('first');
  expect(second.fieldNodes[0].alias?.value).toBe('second');
  for (const info of [item, first, second, child]) {
    expect(Object.getPrototypeOf(info)).toBe(Object.getPrototypeOf(first));
    expect(Object.hasOwn(info, 'path')).toBe(true);
    expect(info.fieldNodes).toBe(info.fieldNodes);
    expect(info.path).toBe(info.path);
    expect(info.variableValues).toBe(item.variableValues);
    const readSignal = info.getAbortSignal;
    expect(readSignal()).toBe(info.getAbortSignal());
  }
  expect(reads).toBe(1);
  expect(item.variableValues.coerced).toEqual({ id: '7', count: 1 });
  expect(first.variableValues.sources.id.value).toBe(7);
  expect(reads).toBe(2);
});

test('serializes well-formed text at the shim boundary and keeps native scalar checks', () => {
  for (const scalar of [GraphQLString, GraphQLID]) {
    expect(scalar.serialize('hello 🚀')).toBe('hello 🚀');
    expect(() => scalar.serialize('\ud800')).toThrow(/Expected a result value/);
  }
  expect(GraphQLID.serialize(42)).toBe('42');
});

test('reuses owned variable plans while keeping request inputs and replacement definitions independent', () => {
  const schema = buildSchema('type Query { value: Int }');
  const parsed = parse('query Read($limit: Int = 1) { value }');
  const definitions = getOperationAST(parsed)!.variableDefinitions!;
  const inputs = { limit: 5 };
  const first = getVariableValues(schema, definitions, inputs).variableValues!;
  inputs.limit = 7;
  const second = getVariableValues(schema, definitions, inputs).variableValues!;
  expect(first.coerced.limit).toBe(5);
  expect(first.sources.limit.value).toBe(5);
  expect(second.coerced.limit).toBe(7);
  expect(second.sources.limit.value).toBe(7);

  const foreign = structuredClone(parsed);
  const replacement = visit(foreign, { IntValue: node => ({ ...node, value: '2' }) });
  for (const [document, limit] of [
    [foreign, 1],
    [replacement, 2],
    [foreign, 1],
  ] as const) {
    const variables = getOperationAST(document)!.variableDefinitions!;
    expect(getVariableValues(schema, variables, {}).variableValues?.coerced.limit).toBe(limit);
  }
});

test('re-evaluates custom scalar defaults through the current coercion hook', () => {
  const scalar = new GraphQLScalarType({ name: 'Custom', parseLiteral: () => 'first' });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({ name: 'Query', fields: { value: { type: GraphQLString } } }),
    types: [scalar],
  });
  const document = parse('query Read($input: Custom = "default") { value }');
  const nodes = getOperationAST(document)!.variableDefinitions!;
  expect(getVariableValues(schema, nodes, {}).variableValues?.coerced.input).toBe('first');
  scalar.parseLiteral = () => 'second';
  expect(getVariableValues(schema, nodes, {}).variableValues?.coerced.input).toBe('second');
});

test('keeps scalar variable metadata fresh and distinguishes omitted raw variables', () => {
  const schema = buildSchema('type Query { value: Int }');
  const operation = getOperationAST(
    parse('query Read($n: Int! = 1, $omitted: Int, $explicit: Int) { value }'),
  )!;
  const definitions = operation.variableDefinitions!;
  const read = (n: number) =>
    getVariableValues(schema, definitions, { n, explicit: undefined }).variableValues!;
  const first = read(2);
  const second = read(3);
  expect(first.sources.n.signature.type).toBeInstanceOf(GraphQLNonNull);
  expect(first.sources.n.signature.type).not.toBe(second.sources.n.signature.type);
  expect(first.sources.n.signature.default).toEqual({ literal: definitions[0].defaultValue });
  expect(first.sources.n.value).toBe(2);
  expect(second.sources.n.value).toBe(3);
  expect(Object.hasOwn(first.sources.omitted, 'value')).toBe(false);
  expect(Object.hasOwn(first.sources.explicit, 'value')).toBe(true);
  expect(first.coerced).toEqual({ n: 2 });
  expect(second.coerced).toEqual({ n: 3 });
});

test('resolves each parser-owned variable type through a custom schema lookup', () => {
  const schema = buildSchema('type Query { value: Int }');
  const definitions = getOperationAST(
    parse('query Read($a: Int, $b: [Int!], $c: String) { value }'),
  )!.variableDefinitions!;
  const lookup = vi.spyOn(schema, 'getType');
  const result = getVariableValues(schema, definitions, {});
  expect(lookup.mock.calls).toEqual([['Int'], ['Int'], ['String']]);
  expect(String(result.variableValues?.sources.b.signature.type)).toBe('[Int!]');
});

test('coerces changed variables independently during validation and execution', () => {
  const parseValue = vi.fn((value: unknown) => ({ value }));
  const scalar = new GraphQLScalarType({ name: 'Custom', parseValue });
  const query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      value: {
        type: GraphQLInt,
        args: { input: { type: scalar }, limit: { type: GraphQLInt, defaultValue: 7 } },
        resolve(_source, args, _context, info) {
          expect(args.input).toBe(info.variableValues.coerced.input);
          expect(info.variableValues.sources.input.value).toBe(3);
          expect(args.limit).toBe(7);
          args.limit = 8;
          return args.input.value;
        },
      },
    },
  });
  const schema = new GraphQLSchema({ query });
  const document = parse('query Read($input: Custom) { value(input: $input) }');
  const variableValues = { input: 1 };
  const args = { schema, document, variableValues };
  const validated = validateExecutionArgs(args);
  expect(validated).toMatchObject({
    variableValues: { coerced: { input: { value: 1 } }, sources: { input: { value: 1 } } },
  });
  variableValues.input = 3;
  expect(executeSync(args)).toEqual({ data: { value: 3 } });
  expect(parseValue.mock.calls).toEqual([[1], [3]]);
});

test('shares variable syntax without sharing adapted wrappers or OneOf list values', () => {
  const schema = buildSchema(`
    enum Color { RED }
    input Choice @oneOf { colors: [Color!] }
    type Query { value(input: [Choice!]!): Int }
  `);
  const color = schema.getType('Color') as GraphQLEnumType;
  color.getValue('RED')!.value = 42;
  const document = parse('query Read($input: [Choice!]!) { value(input: $input) }');
  const args = { schema, document, variableValues: { input: [{ colors: ['RED'] }] } };
  const validated = validateExecutionArgs(args);
  if (!('operation' in validated)) throw new Error('Expected validated variables');
  schema.getQueryType()!.getFields().value.resolve = (_source, { input }, _context, info) => {
    expect(input).toEqual([{ colors: [42] }]);
    expect(Object.getPrototypeOf(input[0])).toBeNull();
    expect(info.variableValues.coerced.input).toEqual(input);
    expect(info.variableValues.sources.input.signature.type).not.toBe(
      validated.variableValues.sources.input.signature.type,
    );
    const original = validated.variableValues.coerced.input as { colors: number[] }[];
    expect(input[0].colors).not.toBe(original[0].colors);
    for (const value of [info.variableValues.coerced, input, input[0], input[0].colors]) {
      expect(Object.isFrozen(value)).toBe(process.env.NODE_ENV === 'development');
    }
    expect(validated.variableValues.coerced.input).toEqual([{ colors: [42] }]);
    return 1;
  };
  expect(executeSync(args)).toEqual({ data: { value: 1 } });
  const invalid = { ...args, variableValues: { input: [{ colors: ['BLUE'] }] } };
  expect(validateExecutionArgs(invalid)).toMatchObject([
    { extensions: { inputPath: ['input', 0, 'colors', 0] } },
  ]);
  expect(executeSync(invalid)).toMatchObject({
    errors: [{ extensions: { inputPath: ['input', 0, 'colors', 0] } }],
  });
});

test('checks scalar variables and literal arguments before resolver adaptation', () => {
  const schema = buildSchema('type Query { value(input: Int!): Int }');
  const resolve = vi.fn((_source, { input }) => input);
  schema.getQueryType()!.getFields().value.resolve = resolve;
  const document = parse('query($n: Int!) { value(input: $n) }');
  expect(executeSync({ schema, document, variableValues: { n: 3 } })).toEqual({
    data: { value: 3 },
  });
  expect(executeSync({ schema, document, variableValues: { n: true } })).toMatchObject({
    errors: [{ extensions: { inputPath: ['n'] } }],
  });
  const literal = parse('{ alias: value(input: "3") }');
  expect(executeSync({ schema, document: literal })).toMatchObject({
    data: { alias: null },
    errors: [{ path: ['alias'], extensions: { inputPath: ['input'] } }],
  });
  expect(resolve).toHaveBeenCalledTimes(1);
});

test('coerces custom literals per request and preserves argument error paths', () => {
  const parseLiteral = vi.fn((node: { readonly kind: string; readonly value?: unknown }) => {
    if (node.kind !== Kind.STRING) throw new Error('Expected a string token');
    return node.value;
  });
  const token = new GraphQLScalarType({ name: 'InputToken', parseLiteral });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        value: {
          type: GraphQLString,
          args: { input: { type: token } },
          resolve: (_source, { input }) => input,
        },
      },
    }),
  });
  const document = parse('{ value(input: "token") }');
  expect(executeSync({ schema, document })).toEqual({ data: { value: 'token' } });
  expect(executeSync({ schema, document })).toEqual({ data: { value: 'token' } });
  const invalid = parse('{ alias: value(input: 3) }');
  expect(executeSync({ schema, document: invalid })).toMatchObject({
    data: { alias: null },
    errors: [{ path: ['alias'], extensions: { inputPath: ['input'] } }],
  });
  expect(parseLiteral).toHaveBeenCalledTimes(3);
});

test('keeps retained lazy info in the subscription event that created it', async () => {
  const schema = buildSchema(`
    type Query { idle: Boolean }
    type Subscription { item: Item! }
    type Item { name: String! }
  `);
  const subscription = schema.getSubscriptionType()!;
  const item = schema.getType('Item') as GraphQLObjectType;
  const seen: GraphQLResolveInfo[] = [];
  let sourceInfo: GraphQLResolveInfo | undefined;
  subscription.getFields().item.subscribe = async function* (_root, _args, _context, info) {
    sourceInfo = info;
    yield { item: { name: 'first' } };
    yield { item: { name: 'second' } };
  };
  item.getFields().name.resolve = (row, _args, _context, info) => {
    seen.push(info);
    return row.name;
  };
  const result = await subscribe({
    schema,
    document: parse(
      'subscription { event: item { ...Names } } fragment Names on Item { a: name b: name }',
    ),
  });
  if (!('next' in result)) throw new Error('Expected subscription events');
  expect((await result.next()).value).toEqual({ data: { event: { a: 'first', b: 'first' } } });
  expect((await result.next()).value).toEqual({ data: { event: { a: 'second', b: 'second' } } });
  expect((await result.next()).done).toBe(true);
  expect(seen).toHaveLength(4);
  const [firstA, firstB, secondA, secondB] = seen;
  expect(firstA.path.prev).toBe(firstB.path.prev);
  expect(secondA.path.prev).toBe(secondB.path.prev);
  expect(firstA.path.prev).not.toBe(secondA.path.prev);
  expect(firstA.path.prev).toEqual({ prev: undefined, key: 'event', typename: 'Subscription' });
  expect(sourceInfo?.path).toEqual(firstA.path.prev);
  expect({ ...firstA }.path).toBe(firstA.path);
  expect(Object.getPrototypeOf(sourceInfo)).toBe(Object.getPrototypeOf(firstA));
});

test('retains concrete ancestor types through streamed items and nested deferred fields', async () => {
  const schema = buildSchema(`
    interface Node { value: Int }
    type Person implements Node { value: Int }
    type Query { nodes: [Node!]! }
  `);
  const person = schema.getType('Person') as GraphQLObjectType;
  const paths: GraphQLResolveInfo['path'][] = [];
  person.getFields().value.resolve = (value, _args, _context, info) => {
    paths.push(info.path);
    expect(info.path).toBe(paths.at(-1));
    return value.value;
  };
  const result = await experimentalExecuteIncrementally({
    schema,
    document: parse('{ alias: nodes @stream(initialCount: 1) { ... @defer { renamed: value } } }'),
    rootValue: {
      nodes: [
        { __typename: 'Person', value: 1 },
        { __typename: 'Person', value: 2 },
      ],
    },
  });
  if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
  for await (const payload of result.subsequentResults) {
    expect(payload.errors).toBeUndefined();
  }
  expect(paths).toHaveLength(2);
  for (const index of [0, 1]) {
    expect(paths).toContainEqual({
      key: 'renamed',
      typename: 'Person',
      prev: {
        key: index,
        typename: undefined,
        prev: { key: 'alias', typename: 'Query', prev: undefined },
      },
    });
  }
});

test('adapts enum values lazily across async stream pulls and keeps per-item errors', async () => {
  const Color = new GraphQLEnumType({
    name: 'Color',
    values: { RED: { value: 1 }, BLUE: { value: 2 } },
  });
  const pulled = vi.fn();
  const returned = vi.fn();
  const Query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      colors: {
        type: new GraphQLList(Color),
        async *resolve() {
          try {
            for (const color of [1, 3, 2]) {
              pulled(color);
              yield color;
            }
          } finally {
            returned();
          }
        },
      },
    },
  });
  const result = await experimentalExecuteIncrementally({
    schema: new GraphQLSchema({ query: Query }),
    document: parse('{ colors @stream(initialCount: 1) }'),
  });
  if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
  expect(result.initialResult).toMatchObject({ data: { colors: ['RED'] } });
  expect(pulled).toHaveBeenCalledTimes(1);
  const invalid = await result.subsequentResults.next();
  expect(invalid).toMatchObject({
    value: { incremental: [{ items: [null], errors: [{ path: ['colors', 1] }] }] },
  });
  expect(invalid.value?.incremental?.[0].errors?.[0]).toBeInstanceOf(GraphQLError);
  expect(pulled).toHaveBeenCalledTimes(2);
  await result.subsequentResults.return();
  expect(returned).toHaveBeenCalledTimes(1);
  expect(pulled).toHaveBeenCalledTimes(2);
});

test.each([
  ['... on Box @defer { later }', ''],
  ['...Later @defer', 'fragment Later on Box { later }'],
])('preserves resolver paths below streamed items with %s', async (deferred, fragment) => {
  const schema = buildSchema(`
    type Query { groups: [Group!]! }
    type Group { box: Box! }
    type Box { value: Int, later: Int }
  `);
  const paths: GraphQLResolveInfo['path'][] = [];
  const box = schema.getType('Box') as GraphQLObjectType;
  box.getFields().value.resolve = (source, _args, _context, info) => {
    paths.push(info.path);
    return source.value;
  };
  const item = {
    box: {
      value: 1,
      later(this: { value: number }, _args: unknown, _context: unknown, info: GraphQLResolveInfo) {
        paths.push(info.path);
        return this.value + 1;
      },
    },
  };
  const args = {
    schema,
    document: parse(
      `{ aliased: groups @stream(initialCount: 1) { renamed: box { value ${deferred} } } } ${fragment}`,
    ),
    rootValue: { groups: [item, item] },
  };
  for (let execution = 0; execution < 2; execution++) {
    paths.length = 0;
    const result = await experimentalExecuteIncrementally(args);
    if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
    expect(result.initialResult.data).toEqual({ aliased: [{ renamed: { value: 1 } }] });
    for await (const payload of result.subsequentResults) {
      expect(payload.errors).toBeUndefined();
    }
    expect(paths).toHaveLength(4);
    for (const index of [0, 1]) {
      const value = paths.find(path => path.key === 'value' && path.prev?.prev?.key === index);
      const later = paths.find(path => path.key === 'later' && path.prev?.prev?.key === index);
      expect(later?.prev).toBe(value?.prev);
      expect(later).toEqual({
        key: 'later',
        typename: 'Box',
        prev: {
          key: 'renamed',
          typename: 'Group',
          prev: {
            key: index,
            typename: undefined,
            prev: { key: 'aliased', typename: 'Query', prev: undefined },
          },
        },
      });
    }
  }
});

test('converts initial and completed incremental errors to GraphQLError', async () => {
  const schema = buildSchema(
    'type Query { row: Row, other: Int } type Row { title: Int, required: Int! }',
  );
  const initialError = new Error('initial');
  const result = await experimentalExecuteIncrementally({
    schema,
    document: parse('{ other row { title ... @defer { required } } }'),
    rootValue: {
      row: { title: 1, required: null },
      get other() {
        throw initialError;
      },
    },
  });
  if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
  expect(result.initialResult.errors?.[0]).toBeInstanceOf(GraphQLError);
  expect(result.initialResult.errors?.[0].path).toEqual(['other']);
  expect(result.initialResult.errors?.[0].originalError).toBe(initialError);
  const patch = await result.subsequentResults.next();
  const error = patch.value?.completed?.[0].errors?.[0];
  expect(error).toBeInstanceOf(GraphQLError);
  expect(error?.path).toEqual(['row', 'required']);
});

test('keeps announced paths stable when a deferred error settles beside a sibling stream', async () => {
  const schema = buildSchema('type Query { row: Row } type Row { items: [Int], required: Int! }');
  const released = vi.fn();
  const args = {
    schema,
    document: parse('{ row { items @stream(initialCount: 1) ... @defer { required } } }'),
    rootValue: {
      row: {
        required: null,
        async *items() {
          try {
            yield 1;
            yield 2;
          } finally {
            released();
          }
        },
      },
    },
  };
  const result = await experimentalExecuteIncrementally(args);
  if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
  const initial = result.initialResult;
  expect(initial.pending).toEqual([
    { id: '0', path: ['row'] },
    { id: '1', path: ['row', 'items'] },
  ]);
  Object.assign(initial.data?.row ?? {}, { items: ['changed'] });
  const frames = [];
  for await (const frame of result.subsequentResults) frames.push(frame);
  expect(frames.flatMap(frame => frame.incremental ?? [])).toEqual([
    { id: '1', subPath: [1], items: [2] },
  ]);
  expect(frames.flatMap(frame => frame.completed ?? [])).toMatchObject([
    { id: '0', errors: [{ path: ['row', 'required'] }] },
    { id: '1' },
  ]);
  expect(initial.pending).toEqual([
    { id: '0', path: ['row'] },
    { id: '1', path: ['row', 'items'] },
  ]);
  expect(released).toHaveBeenCalledTimes(1);
  const repeated = await experimentalExecuteIncrementally(args);
  if (!('subsequentResults' in repeated)) throw new Error('Expected incremental results');
  expect(repeated.initialResult.data).toEqual({ row: { items: [1] } });
  await repeated.subsequentResults.return();
});

test('publishes independent incremental data, errors, and extension containers', async () => {
  const schema = buildSchema('type Query { first: Int, broken: Int, second: Int }');
  const original = new GraphQLError('broken', { extensions: { code: 'original' } });
  const args = {
    schema,
    document: parse('{ ... @defer { first broken } ... @defer { second } }'),
    rootValue: {
      first: 1,
      second: 2,
      get broken() {
        throw original;
      },
    },
  };
  for (let run = 0; run < 2; run++) {
    const result = await experimentalExecuteIncrementally(args);
    if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
    const next = (await result.subsequentResults.next()).value;
    const first = next?.incremental?.[0];
    if (!first || !('data' in first) || !first.data || !first.errors)
      throw new Error('Expected deferred data and errors');
    const error = first.errors[0];
    expect(first).toMatchObject({ id: '0', data: { first: 1, broken: null } });
    expect(error.extensions?.code).toBe('original');
    expect(next?.incremental?.[1]).toMatchObject({ id: '1', data: { second: 2 } });
    expect(next?.hasNext).toBe(false);
    Object.assign(first, { id: 'changed' });
    Object.assign(first.data, { first: -1 });
    Object.assign(error.extensions ?? {}, { code: 'changed' });
    (first.errors as unknown[]).length = 0;
    expect((await result.subsequentResults.next()).done).toBe(true);
  }
});

test('checks streamed object types as items are pulled', async () => {
  const isTypeOf = vi.fn((value: { id: number }) => value.id !== 2);
  const Item = new GraphQLObjectType({
    name: 'Item',
    fields: { id: { type: GraphQLInt } },
    isTypeOf,
  });
  const Query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      items: {
        type: new GraphQLList(Item),
        async *resolve() {
          yield { id: 1 };
          yield { id: 2 };
          yield { id: 3 };
        },
      },
    },
  });
  const result = await experimentalExecuteIncrementally({
    schema: new GraphQLSchema({ query: Query }),
    document: parse('{ items @stream(initialCount: 1) { id } }'),
  });
  if (!('subsequentResults' in result)) throw new Error('Expected incremental results');
  expect(result.initialResult).toMatchObject({ data: { items: [{ id: 1 }] } });
  expect(isTypeOf).toHaveBeenCalledTimes(1);
  expect(await result.subsequentResults.next()).toMatchObject({
    value: { incremental: [{ items: [null], errors: [{ path: ['items', 1] }] }] },
  });
  expect(await result.subsequentResults.next()).toMatchObject({
    value: { incremental: [{ items: [{ id: 3 }] }] },
  });
  expect(isTypeOf).toHaveBeenCalledTimes(3);
  await result.subsequentResults.return();
});

test('passes fresh scalar arguments, hooks and lazy paths across list executions', () => {
  const schema = buildSchema('type Query { rows: [Row!]! } type Row { id: Int! }');
  const document = parse('{ list: rows { key: id } }');
  const rootValue = { rows: [{ id: 1 }, { id: 2 }] };
  const id = (schema.getType('Row') as GraphQLObjectType).getFields().id;
  const saved: GraphQLResolveInfo[] = [];
  for (const offset of [1, 10]) {
    id.resolve = (row, args, context, info) => {
      expect(context).toBe(offset);
      expect(Object.getPrototypeOf(args)).toBeNull();
      expect(Object.hasOwn(args, 'seen')).toBe(false);
      Object.assign(args, { seen: true });
      saved.push(info);
      return row.id + offset;
    };
    expect(executeSync({ schema, document, rootValue, contextValue: offset })).toEqual({
      data: { list: [{ key: 1 + offset }, { key: 2 + offset }] },
    });
  }
  expect(new Set(saved).size).toBe(4);
  for (const [index, info] of saved.entries()) {
    expect(responsePathAsArray(info.path)).toEqual(['list', index % 2, 'key']);
    expect(info.path.typename).toBe('Row');
    expect(info.path.prev?.prev?.typename).toBe('Query');
    expect(info.fieldNodes[0].alias?.value).toBe('key');
  }
});

test('keeps mixed literals and variable defaults independent across aliases and requests', () => {
  const schema = buildSchema('type Query { sum(xs: [Int!]!, n: Int! = 3): Int! }');
  const document = parse(
    'query($x: Int!, $n: Int) { a: sum(xs: [1, $x]) b: sum(n: $n, xs: [$x, 2]) }',
  );
  const sum = schema.getQueryType()!.getFields().sum;
  for (const [offset, variableValues] of [{ x: 4, n: 8 }, { x: 7 }, { x: 2, n: 0 }].entries()) {
    const { x, n } = variableValues;
    sum.resolve = (_, args, _context, info) => {
      expect(info.path.typename).toBe('Query');
      expect(info.path.key).toBe(info.fieldNodes[0].alias?.value);
      return args.xs[0] + args.xs[1] + args.n + offset;
    };
    expect(executeSync({ schema, document, variableValues })).toEqual({
      data: { a: 1 + x + 3 + offset, b: x + 2 + (n ?? 3) + offset },
    });
  }
});

test('retains foreign resolver metadata across replacement documents', () => {
  const schema = buildSchema('type Query { field(n: Int): Int }');
  const document = structuredClone(
    parse('query Original($n: Int) { ...Fields } fragment Fields on Query { field(n: $n) }'),
  );
  const [operation, fragment] = document.definitions;
  let saved: GraphQLResolveInfo | undefined;
  schema.getQueryType()!.getFields().field.resolve = (_root, args, _context, info) => {
    saved = info;
    return args.n;
  };
  expect(executeSync({ schema, document, variableValues: { n: 9 } })).toEqual({
    data: { field: 9 },
  });
  const first = saved;
  const replacement = structuredClone(parse('query Replacement { field(n: 1) }'));
  expect(executeSync({ schema, document: replacement })).toEqual({ data: { field: 1 } });
  expect(saved?.operation).toBe(replacement.definitions[0]);
  expect(first?.operation).toBe(operation);
  expect(first?.fragments.Fields).toBe(fragment);
  expect(first?.variableValues.coerced.n).toBe(9);
  expect(first?.path).toEqual({ prev: undefined, key: 'field', typename: 'Query' });
});

function resolverInfoThroughHostProxy() {
  const schema = buildSchema('type Query { value: Int }');
  let saved!: GraphQLResolveInfo;
  schema.getQueryType()!.getFields().value.resolve = (_, __, ___, info) => {
    saved = new Proxy(info, {});
    return 1;
  };
  expect(executeSync({ schema, document: parse('{ alias: value }') })).toEqual({
    data: { alias: 1 },
  });
  return saved;
}

test('retains enumerable resolver descriptors and detached helpers through a host proxy', () => {
  const saved = resolverInfoThroughHostProxy();
  const descriptors = Object.getOwnPropertyDescriptors(saved);
  expect(Reflect.ownKeys(saved)).toEqual([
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
  expect(Object.keys(saved)).toEqual(Reflect.ownKeys(saved));
  expect(Object.hasOwn(saved, 'constructor')).toBe(false);
  expect(Object.hasOwn(saved, Symbol.toStringTag)).toBe(false);
  const copy = Object.defineProperties({}, descriptors) as GraphQLResolveInfo;
  for (const key of Object.keys(descriptors) as (keyof GraphQLResolveInfo)[]) {
    expect(copy[key]).toBe(saved[key]);
    expect(Object.getOwnPropertyDescriptor(saved, key)).toEqual(descriptors[key]);
  }
  expect(descriptors.path.get?.call(saved)).toBe(saved.path);
  expect(descriptors.getAbortSignal.value).toBe(saved.getAbortSignal);
  const { getAbortSignal, getAsyncHelpers } = copy;
  expect(getAbortSignal()).toBe(saved.getAbortSignal());
  expect(getAsyncHelpers()).toBe(saved.getAsyncHelpers());
  expect({ ...Object.freeze(saved) }).toEqual({ ...copy });
});

test('honors resolver info assignment and deletion through a host proxy', () => {
  const saved = resolverInfoThroughHostProxy();
  const keys = Object.keys(saved);
  const replacement = () => undefined;
  expect(Reflect.set(saved, 'getAbortSignal', replacement)).toBe(true);
  expect(saved.getAbortSignal).toBe(replacement);
  expect(Reflect.set(saved, 'fieldNodes', [])).toBe(false);
  expect(Object.keys(saved)).toEqual(keys);

  const locked = resolverInfoThroughHostProxy();
  Object.defineProperty(locked, 'getAbortSignal', { configurable: false });
  expect(Reflect.deleteProperty(locked, 'getAbortSignal')).toBe(false);
  expect(Reflect.set(locked, 'getAbortSignal', replacement)).toBe(true);
  for (const key of ['fieldNodes', 'getAbortSignal'] as const) {
    const saved = resolverInfoThroughHostProxy();
    expect(Reflect.deleteProperty(saved, key)).toBe(true);
    expect(key in saved).toBe(false);
    expect(saved[key]).toBeUndefined();
    expect(Object.hasOwn({ ...saved }, key)).toBe(false);
    expect(Reflect.set(saved, key, replacement)).toBe(true);
    expect(saved[key]).toBe(replacement);
  }
});

test('passes lazy resolver info for merged fields with the original request context', () => {
  const schema = buildSchema('type Query { label(id: ID!): String! }');
  const query = schema.getQueryType()!;
  const definition = query.getFields().label;
  const root = { tag: 'root' };
  const context = { tag: 'context' };
  const document = parse('query Find($id: ID!) { alias: label(id: $id) alias: label(id: $id) }');
  const resolve = vi.fn((value, args, ctx, info: GraphQLResolveInfo) => {
    expect(value).toBe(root);
    expect(ctx).toBe(context);
    expect(args.id).toBe('123');
    expect(info.schema).toBe(schema);
    expect(info.parentType).toBe(query);
    expect(info.rootValue).toBe(root);
    expect(info.returnType).toBe(definition.type);
    expect(info.operation).toBe(getOperationAST(document, 'Find'));
    expect(info.fieldNodes).toHaveLength(2);
    expect(info.fieldNodes[0]).toBe(info.operation.selectionSet.selections[0]);
    expect(responsePathAsArray(info.path)).toEqual(['alias']);
    expect(info.variableValues.coerced.id).toBe('123');
    const copy = { ...info };
    expect(copy.path).toBe(info.path);
    expect(copy.fieldNodes).toBe(info.fieldNodes);
    expect(copy.schema).toBe(schema);
    expect(copy.fieldName).toBe('label');
    expect(copy.getAbortSignal).toBe(info.getAbortSignal);
    expect(copy.getAsyncHelpers).toBe(info.getAsyncHelpers);
    return 'ok';
  });
  definition.resolve = resolve;
  expect(
    executeSync({
      schema,
      document,
      rootValue: root,
      contextValue: context,
      variableValues: { id: 123 },
    }),
  ).toEqual({ data: { alias: 'ok' } });
  expect(resolve).toHaveBeenCalledTimes(1);
});

test('reads live field hooks after warming the same schema and document', () => {
  const schema = buildSchema('type Query { items: [Item!]! } type Item { name: String }');
  const item = schema.getType('Item') as GraphQLObjectType;
  const fields = item.getFields();
  const request = {
    schema,
    document: parse('{ items { name } }'),
    rootValue: { items: [{ name: 'one' }, { name: 'two' }] },
  };
  expect(executeSync(request)).toEqual({ data: { items: [{ name: 'one' }, { name: 'two' }] } });

  fields.name.resolve = () => 'installed';
  expect(executeSync(request)).toEqual({
    data: { items: [{ name: 'installed' }, { name: 'installed' }] },
  });
  fields.name = { ...fields.name, resolve: () => 'replacement' };
  expect(executeSync(request)).toEqual({
    data: { items: [{ name: 'replacement' }, { name: 'replacement' }] },
  });

  item.isTypeOf = value => value.name === 'one';
  expect(executeSync(request).errors?.[0]?.path).toEqual(['items', 1]);
  item.isTypeOf = undefined;
  delete fields.name.resolve;
  expect(executeSync(request)).toEqual({ data: { items: [{ name: 'one' }, { name: 'two' }] } });
});

test.each(['{ replace label }', '{ replace ...Label } fragment Label on Query { label }'])(
  'binds field resolvers at the start of execution for %s',
  query => {
    const schema = buildSchema('type Query { replace: Boolean! label: String! }');
    const fields = schema.getQueryType()!.getFields();
    fields.replace.resolve = () => {
      fields.label.resolve = () => 'next';
      return true;
    };
    fields.label.resolve = () => 'current';
    const request = { schema, document: parse(query) };
    expect(executeSync(request)).toEqual({ data: { replace: true, label: 'current' } });
    expect(executeSync(request)).toEqual({ data: { replace: true, label: 'next' } });
  },
);

test('binds fragment fields in encounter order when the type has fewer fields than selected names', () => {
  const schema = buildSchema(
    'type Query { item: Item! a: Int b: Int } type Item { update: Int! value: Int! }',
  );
  const fields = (schema.getType('Item') as GraphQLObjectType).getFields();
  const document = parse(
    'query Current { item { ...Values } } fragment Values on Item { value update } query Other { a b }',
  );
  const request = { schema, document, operationName: 'Current', rootValue: { item: {} } };
  let next = 0;
  fields.value.resolve = () => 0;
  Object.defineProperty(fields.update, 'resolve', {
    get() {
      const value = ++next;
      fields.value.resolve = () => value;
      return () => value;
    },
  });
  expect(executeSync(request)).toEqual({ data: { item: { value: 0, update: 1 } } });
  expect(executeSync(request)).toEqual({ data: { item: { value: 1, update: 2 } } });
});

test.each([false, true])(
  'binds current hooks only for the selected operation, foreign=%s',
  foreign => {
    const schema = buildSchema('type Query { a: Int b: Int }');
    const fields = schema.getQueryType()!.getFields();
    const parsed = parse('query Current { a } query Other { b }');
    const document = foreign ? structuredClone(parsed) : parsed;
    const reads: string[] = [];
    for (const name of ['a', 'b'])
      Object.defineProperty(fields[name], 'resolve', {
        get() {
          reads.push(name);
          const n = reads.length;
          return () => n;
        },
      });
    const request = { schema, document, operationName: 'Current' };
    expect(executeSync(request)).toEqual({ data: { a: 1 } });
    expect(executeSync({ ...request, operationName: 'Other' })).toEqual({ data: { b: 2 } });
    expect(executeSync(request)).toEqual({ data: { a: 3 } });
    expect(reads).toEqual(['a', 'b', 'a']);
  },
);

test('materializes aliased and indexed paths on demand for concrete operations', () => {
  const schema = buildSchema(
    'type Query { items: [Item!]! } type Item { child: Child! } type Child { name: String! }',
  );
  const child = (schema.getType('Child') as GraphQLObjectType).getFields();
  const retained: GraphQLResolveInfo[] = [];
  child.name.resolve = (source, _args, _context, info) => {
    retained.push(info);
    return source.name;
  };
  const document = parse('{ list: items { entry: child { label: name } } }');
  const rootValue = { items: [{ child: { name: 'one' } }, { child: { name: 'two' } }] };
  for (let run = 0; run < 2; run++) {
    expect(executeSync({ schema, document, rootValue })).toEqual({
      data: { list: [{ entry: { label: 'one' } }, { entry: { label: 'two' } }] },
    });
  }
  expect(retained).toHaveLength(4);
  const first = retained[0].path;
  expect(first).toEqual({
    key: 'label',
    typename: 'Child',
    prev: {
      key: 'entry',
      typename: 'Item',
      prev: {
        key: 0,
        typename: undefined,
        prev: { key: 'list', typename: 'Query', prev: undefined },
      },
    },
  });
  expect(retained[0].path).toBe(first);
  expect(retained[2].path).toEqual(first);
  expect(retained[2].path).not.toBe(first);
});

test('adapts a method returned by a source getter and honors fieldResolver precedence', () => {
  const schema = buildSchema('enum Color { RED } type Query { label(color: Color!): String }');
  let reads = 0;
  const contextValue = {};
  const rootValue = {
    get label() {
      expect(this).toBe(rootValue);
      reads++;
      return function (
        this: unknown,
        args: Record<string, unknown>,
        context: unknown,
        info: GraphQLResolveInfo,
      ) {
        expect(this).toBe(rootValue);
        expect(context).toBe(contextValue);
        expect(Object.getPrototypeOf(args)).toBeNull();
        expect(args.color).toBe('RED');
        expect(info.schema).toBe(schema);
        expect(info.fieldNodes[0].name.value).toBe('label');
        expect(responsePathAsArray(info.path)).toEqual(['alias']);
        return 'method';
      };
    },
  };
  const request = {
    schema,
    document: parse('{ alias: label(color: RED) }'),
    rootValue,
    contextValue,
  };
  expect(executeSync(request)).toEqual({ data: { alias: 'method' } });
  const fieldResolver = vi.fn(() => 'override');
  expect(executeSync({ ...request, fieldResolver })).toEqual({ data: { alias: 'override' } });
  schema.getQueryType()!.getFields().label.resolve = () => 'explicit';
  expect(executeSync({ ...request, fieldResolver })).toEqual({ data: { alias: 'explicit' } });
  expect(fieldResolver).toHaveBeenCalledOnce();
  expect(reads).toBe(1);
});

test('executes native introspection across fragment selections', () => {
  const schema = buildSchema('type Query { value: String }');
  const document = parse(
    '{ ...Root } fragment Root on Query { ... on Query { meta: __schema { root: queryType { name } } } }',
  );
  for (let run = 0; run < 2; run++) {
    expect(executeSync({ schema, document })).toEqual({
      data: { meta: { root: { name: 'Query' } } },
    });
  }
});

test('keeps introspection results independent when paths share schema views', () => {
  const sdl =
    'type Query { child(a: Status, b: Status): Query } enum Status { OK OLD @deprecated }';
  const schema = buildSchema(sdl);
  const source =
    '{ __schema { types { fields { type { fields { args { type { enumValues { name } } } } } } } } }';
  const document = parse(source);
  expect(validate(schema, document)).toEqual([]);
  const result = executeSync({ schema, document });
  expect(result).toEqual(
    stock.executeSync({ schema: stock.buildSchema(sdl), document: stock.parse(source) }),
  );
  const status = parse(
    '{ __type(name: "Status") { a: enumValues { name } b: enumValues(includeDeprecated: true) { name } } }',
  );
  const { a, b } = executeSync({ schema, document: status }).data!.__type as {
    a: unknown[];
    b: unknown[];
  };
  expect(a).toEqual([{ name: 'OK' }]);
  expect(b).toEqual([{ name: 'OK' }, { name: 'OLD' }]);
  expect(a[0]).not.toBe(b[0]);
});

test('reports validation truncation only when an additional issue exceeds maxErrors', () => {
  const schema = buildSchema('type Query { value: String }');
  const options = { maxErrors: 1 };
  const limit = 'Too many validation errors, error limit reached. Validation aborted.';
  expect(validate(schema, parse('{ missing }'), undefined, options)).toHaveLength(1);
  expect(
    validate(schema, parse('{ missing unavailable }'), undefined, options).map(
      error => error.message,
    ),
  ).toEqual(['Field missing is not defined on Query.', limit]);
  expect(
    validate(
      schema,
      parse('{ missing value }'),
      [
        ...specifiedRules,
        context => ({
          Field(node) {
            if (node.name.value === 'value')
              context.reportError(new GraphQLError('Custom rule failure'));
          },
        }),
      ],
      options,
    ).map(error => error.message),
  ).toEqual(['Field missing is not defined on Query.', limit]);
});

test('reports the invalid leaf selection without field errors inside it', () => {
  const schema = buildSchema(`
    type Query { count: Int color: [Color!]! }
    enum Color { RED }
  `);
  for (const name of ['count', 'color']) {
    const document = parse(`{ ${name} { alias: missing __typename } }`);
    for (const rules of [undefined, [...specifiedRules]]) {
      for (const maxErrors of [1, 2, 100]) {
        const errors = validate(schema, document, rules, { maxErrors });
        expect(errors.map(error => error.message)).toEqual([
          `Leaf field ${name} must not have a selection set.`,
        ]);
      }
    }
    expect(validate(schema, document, [FieldsOnCorrectTypeRule])).toEqual([]);
  }
});

test('keeps field checks in composite scopes and unrelated checks inside invalid leaf selections', () => {
  const schema = buildSchema('type Query { count: Int child: Child } type Child { ok: Int }');
  const document = parse('{ count { missing @unknown ... on Child { absent } } child { absent } }');
  expect(validate(schema, document, [FieldsOnCorrectTypeRule]).map(error => error.message)).toEqual(
    ['Field absent is not defined on Child.', 'Field absent is not defined on Child.'],
  );
  const messages = validate(schema, document).map(error => error.message);
  expect(messages).toContain('Unknown directive @unknown.');
});

test('keeps argument and field diagnostics ahead of document-exit variable checks', () => {
  const schema = buildSchema('type Query { value(n: Int): Int }');
  const document = parse('query Q($unused: Int) { value(extra: $missing) absent }');
  const messages = [
    'Unknown argument extra.',
    'Field absent is not defined on Query.',
    'Variable $missing is not defined by this operation.',
    'Variable $unused is not used by this operation.',
  ];
  for (const rules of [undefined, [...specifiedRules]]) {
    expect(validate(schema, document, rules).map(issue => issue.message)).toEqual(messages);
    for (let maxErrors = 0; maxErrors < messages.length; maxErrors++) {
      expect(validate(schema, document, rules, { maxErrors }).map(issue => issue.message)).toEqual([
        ...messages.slice(0, maxErrors),
        'Too many validation errors, error limit reached. Validation aborted.',
      ]);
    }
  }
});

test('matches the explicit specified rules at every error cap in authored order', () => {
  const schema = buildSchema(
    'input Filter { required: Int! } type Query { value(filter: Filter): Int }',
  );
  const document = parse(`query ($unused: Int) { value(filter: { extra: 1, extra: 2 }) }
    fragment Unused on Query { value }`);
  const explicit = [...specifiedRules];
  const messages = validate(schema, document, explicit).map(issue => issue.message);
  expect(messages.indexOf('Duplicate input field extra.')).toBeGreaterThanOrEqual(0);
  expect(messages.indexOf('Unknown input field extra.')).toBeGreaterThan(
    messages.indexOf('Duplicate input field extra.'),
  );
  for (let maxErrors = 0; maxErrors <= messages.length + 1; maxErrors++) {
    const options = { maxErrors };
    const expected = validate(schema, document, explicit, options).map(issue => issue.toJSON());
    expect(validate(schema, document, undefined, options).map(issue => issue.toJSON())).toEqual(
      expected,
    );
    expect(
      validate(schema, document, specifiedRules, options).map(issue => issue.toJSON()),
    ).toEqual(expected);
  }
});

test.each(['value', 'missing'])(
  'preserves extra rule diagnostics on %s alongside a specified rule',
  field => {
    const schema = buildSchema('type Query { value: Int }');
    const source = new Source('{ value missing }');
    const document = parse(source);
    const positions = [source.body.indexOf(field)];
    const extra = vi.fn(
      () =>
        new GraphQLError('Extra field check', {
          source,
          positions,
          path: [field],
          extensions: { code: 'EXTRA' },
        }),
    );
    const rules: typeof specifiedRules = [
      ...specifiedRules,
      context => ({
        Field(node) {
          if (node.kind === Kind.FIELD && node.name.value === field) context.reportError(extra());
        },
      }),
    ];
    const issues = validate(schema, document, rules);
    expect(issues.map(error => error.toJSON())).toEqual([
      { message: 'Field missing is not defined on Query.', extensions: { coordinate: 'Query' } },
      {
        message: 'Extra field check',
        locations: [{ line: 1, column: positions[0] + 1 }],
        path: [field],
        extensions: { code: 'EXTRA' },
      },
    ]);
    expect(issues[1].positions).toEqual(positions);
    expect(issues[1].source).toBe(source);
    expect(extra).toHaveBeenCalledOnce();
    extra.mockClear();
    expect(validate(schema, document, rules, { maxErrors: 1 }).map(error => error.message)).toEqual(
      [
        'Field missing is not defined on Query.',
        'Too many validation errors, error limit reached. Validation aborted.',
      ],
    );
    expect(extra).toHaveBeenCalledOnce();
  },
);

test('reports directive errors before alias conflicts inside invalid leaf selections', () => {
  const schema = buildSchema('type Query { count: Int }');
  const document = parse('{ count { x: one @unknown x: two } }');
  const leaf = 'Leaf field count must not have a selection set.';
  const directive = 'Unknown directive @unknown.';
  const conflict =
    'Fields with response name "x" conflict because "one" and "two" are different fields.';
  const limit = 'Too many validation errors, error limit reached. Validation aborted.';
  for (const rules of [undefined, [...specifiedRules]]) {
    expect(validate(schema, document, rules).map(error => error.message)).toEqual([
      leaf,
      directive,
      conflict,
    ]);
    expect(validate(schema, document, rules, { maxErrors: 2 }).map(error => error.message)).toEqual(
      [leaf, directive, limit],
    );
  }
});

test('keeps specified validation feature behavior for bound profiles', () => {
  const schema = wrapSchema(
    withSchemaProfile(
      withIncrementalDirectives(toNativeSchema(buildSchema('type Query { value: Int }'))),
      resolveFeatures({ incrementalDelivery: true }),
    ),
  );
  const incremental = parse('{ value @stream }');
  const fragment = parse('{ ...F(n: 1) } fragment F($n: Int) on Query { value }', {
    [fragmentArgumentsOption]: true,
  });
  expect(validate(schema, incremental).map(issue => issue.message)).toEqual([
    'Directive @stream requires a list field.',
  ]);
  expect(validate(schema, fragment).map(issue => issue.message)).toEqual([
    'Fragment arguments are disabled.',
  ]);
});

test('checks incremental directives independently of schema binding and directive availability', () => {
  const sdl = 'type Query { value: Int values: [Int!]! } type Subscription { event: Query }';
  const unbound = buildSchema(`
    directive @defer(if: Boolean = true, label: String) on INLINE_FRAGMENT | FRAGMENT_SPREAD
    directive @stream(if: Boolean = true, label: String) on FIELD
    ${sdl}
  `);
  const native = toNativeSchema(buildSchema(sdl));
  const disabled = wrapSchema(
    withSchemaProfile(native, resolveFeatures({ incrementalDelivery: false })),
  );
  const scalar = parse('{ value @stream }');
  const incremental = specifiedRules.find(rule => rule.name === 'IncrementalDeliveryRule')!;
  const cycle = parse(
    'subscription { ...F ...F } fragment F on Subscription { ...F event { values @stream } }',
  );
  expect(
    validate(unbound, cycle, [context => incremental(context)]).map(error => error.message),
  ).toEqual(['Directive @stream must be disabled in a subscription.']);
  expect(validate(disabled, scalar).map(error => error.message)).toEqual([
    'Unknown directive @stream.',
    'Directive @stream requires a list field.',
  ]);
  for (const schema of [unbound, wrapSchema(withIncrementalDirectives(native))]) {
    expect(validate(schema, scalar).map(error => error.message)).toEqual([
      'Directive @stream requires a list field.',
    ]);
    expect(validate(schema, parse('{ values @stream ... @defer { value } }'))).toEqual([]);
    expect(validate(schema, parse('subscription { event { values @stream(if: false) } }'))).toEqual(
      [],
    );
    const guarded = 'subscription S($skip: Boolean!) { event { ...F @skip(if: $skip) } }';
    const fragment = 'fragment F on Query { values @stream }';
    expect(validate(schema, parse(guarded + fragment))).toEqual([]);
    const shared =
      'subscription S($skip: Boolean!) { event { ...F @skip(if: $skip) ...F } }' + fragment;
    expect(validate(schema, parse(shared)).map(error => error.message)).toEqual([
      'Directive @stream must be disabled in a subscription.',
    ]);
  }
});

test('keeps validation error metadata and location writes private to each error', () => {
  const schema = buildSchema('type Query { value: Int }');
  const document = parse('{ missing }');
  const [first] = validate(schema, document);
  const [second] = validate(schema, document);
  expect(first).toBeInstanceOf(GraphQLError);
  expect(first.stack).toContain(first.message);
  expect(Object.keys(first)).toEqual(['message', 'path', 'extensions', 'locations']);
  expect(Object.getOwnPropertyDescriptor(first, 'nodes')).toMatchObject({
    value: undefined,
    configurable: true,
    enumerable: false,
    writable: true,
  });
  expect(Reflect.set(first, 'locations', [{ line: 1, column: 3 }])).toBe(true);
  expect(first.toJSON().locations).toEqual([{ line: 1, column: 3 }]);
  expect(second.locations).toBeUndefined();
  first.extensions.extra = true;
  expect(second.extensions.extra).toBeUndefined();
});

test('adapts native error records with the same path, cause and owned extension fields', () => {
  const symbol = Symbol('code');
  const extensions = Object.freeze({ coordinate: 'old', code: 'INVALID', [symbol]: 17 });
  const cause = new Error('original');
  const path = ['items', 1] as const;
  const record = { message: 'invalid', coordinate: 'Query.items', extensions, cause, path };
  const error = fromErrorRecord(record);
  expect(error).toBeInstanceOf(GraphQLError);
  expect(error.originalError).toBe(cause);
  expect(error.cause).toBe(cause);
  expect(error.path).toBe(path);
  expect(error.locations).toBeUndefined();
  expect(Object.getPrototypeOf(error.extensions)).toBeNull();
  expect(Reflect.ownKeys(error.extensions)).toEqual(['coordinate', 'code', symbol]);
  expect(error.extensions).not.toBe(extensions);
  expect(error.toJSON()).toEqual({
    message: 'invalid',
    path,
    extensions: { coordinate: 'Query.items', code: 'INVALID', [symbol]: 17 },
  });
  error.extensions.code = 'changed';
  expect(fromErrorRecord(record).extensions.code).toBe('INVALID');

  const value = { extensions: { code: 'FROM_CAUSE' } };
  const wrapped = fromErrorRecord({ message: 'wrapped', cause: value, path });
  expect(wrapped.cause).toBe(value);
  expect(wrapped.originalError).toBeInstanceOf(Error);
  expect(wrapped.originalError?.cause).toBe(value);
  expect(wrapped.extensions).toEqual({});
});

test('keeps syntax diagnostics with or without an explicit source', () => {
  const text = '{\n  ?\n}';
  const record = nativeSyntaxError(text, 4, 'unexpected');
  const bare = fromErrorRecord(record);
  expect(bare.toJSON()).toEqual({ message: 'unexpected', locations: [{ line: 2, column: 3 }] });
  expect(bare.source).toBeUndefined();
  expect(bare.positions).toBeUndefined();
  const source = new Source(text, 'query.graphql');
  const sourced = fromErrorRecord(record, source);
  expect(sourced.toJSON()).toEqual({
    message: 'Syntax Error: unexpected',
    locations: [{ line: 2, column: 3 }],
  });
  expect(sourced.source).toBe(source);
  expect(sourced.positions).toEqual([4]);
});

test('wraps execution and syntax errors with native paths, causes and lazy source Locations', async () => {
  const schema = buildSchema('type Query { greeting: String }');
  const original = new Error('private message');
  schema.getQueryType()!.getFields().greeting.resolve = async () => {
    throw original;
  };
  const result = await execute({ schema, document: parse('{ greeting }') });
  const error = result.errors?.[0];
  expect(error).toBeInstanceOf(GraphQLError);
  expect(error?.originalError).toBe(original);
  expect(error?.locations).toBeUndefined();
  expect(error?.toJSON()).toEqual({
    message: 'private message',
    path: ['greeting'],
    extensions: { coordinate: 'Query.greeting' },
  });

  const source = new Source('query\n{ greeting', 'consumer.graphql');
  expect.assertions(7);
  try {
    parse(source);
  } catch (syntax) {
    expect(syntax).toBeInstanceOf(GraphQLError);
    expect((syntax as GraphQLError).source).toBe(source);
    expect((syntax as GraphQLError).locations).toEqual([{ line: 2, column: 11 }]);
  }
});

test('applies custom compatibility validation alongside native constraints', () => {
  const schema = buildSchema('type Query { user: User } type User { name: String }');
  const document = parse('{ user { name } }');
  const names: string[] = [];
  const typeInfo = new TypeInfo(schema);
  visit(
    document,
    visitWithTypeInfo(typeInfo, {
      [Kind.FIELD](node) {
        names.push(node.name.value + ':' + typeInfo.getParentType()?.name);
      },
    }),
  );
  expect(names).toEqual(['user:Query', 'name:User']);
  const errors = validate(schema, document, [
    context => ({
      Field(node) {
        if (context.getParentType()?.name === 'User')
          context.reportError(new GraphQLError('Private field', { nodes: node }));
      },
    }),
  ]);
  expect(errors).toHaveLength(1);
  expect(errors[0].nodes?.[0].kind).toBe(Kind.FIELD);
  expect(errors[0].message).toBe('Private field');
});

test('shares async helpers within a request and finishes after tracked work', async () => {
  const schema = buildSchema('type Query { left: Int! right: Int! }');
  const fields = schema.getQueryType()!.getFields();
  const retained: GraphQLResolveInfo['getAsyncHelpers'][] = [];
  let settle!: () => void;
  const tracked = new Promise<void>(resolve => {
    settle = resolve;
  });
  fields.left.resolve = (_source, _args, _context, info) => {
    const getHelpers = info.getAsyncHelpers;
    retained.push(getHelpers);
    getHelpers().track([tracked]);
    return 1;
  };
  fields.right.resolve = (_source, _args, _context, info) => {
    retained.push(info.getAsyncHelpers);
    return 2;
  };
  const document = parse('{ left right }');
  let finished = false;
  const notified = new Promise<void>(resolve => {
    const result = executeSync({
      schema,
      document,
      hooks: {
        asyncWorkFinished() {
          finished = true;
          resolve();
        },
      },
    });
    expect(result).toEqual({ data: { left: 1, right: 2 } });
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  expect(retained[0]).toBe(retained[1]);
  expect(retained[0]()).toBe(retained[1]());
  settle();
  await notified;
  expect(finished).toBe(true);
});

test('passes prepared variables to the async completion hook without re-coercing them', async () => {
  const schema = buildSchema('scalar Input type Query { value: Int! }');
  const scalar = schema.getType('Input') as GraphQLScalarType;
  const coerce = vi.fn((input: unknown) => ({ input }));
  scalar.coerceInputValue = coerce;
  const document = parse('query Read($value: Input!) { value }');
  const raw = { value: 42 };
  const onFinished = vi.fn();
  expect(
    executeSync({
      schema,
      document,
      rootValue: { value: 1 },
      variableValues: raw,
      hooks: { asyncWorkFinished: onFinished },
    }),
  ).toEqual({ data: { value: 1 } });
  await Promise.resolve();
  expect(coerce).toHaveBeenCalledTimes(1);
  expect(onFinished).toHaveBeenCalledTimes(1);
  const { validatedExecutionArgs } = onFinished.mock.calls[0][0];
  expect(validatedExecutionArgs.variableValues.coerced.value).toBe(coerce.mock.results[0].value);
  expect(validatedExecutionArgs.rawVariableValues).toBe(raw);
});

test.each([
  'subscription Events { alias: value }',
  'subscription Events { ...Source } fragment Source on Subscription { alias: value } query Other { other another }',
])('maps subscription source results and returns the underlying iterator for %s', async source => {
  const schema = buildSchema(
    'type Query { other: Int another: Int } type Subscription { value: Int }',
  );
  const root = schema.getSubscriptionType();
  expect(root).toBeInstanceOf(GraphQLObjectType);
  const closed = vi.fn();
  root!.getFields().value.subscribe = async function* (_source, _args, _context, info) {
    expect(info.path).toEqual({ key: 'alias', typename: 'Subscription', prev: undefined });
    try {
      yield { value: 7 };
      yield { value: 9 };
    } finally {
      closed();
    }
  };
  const request = { schema, document: parse(source), operationName: 'Events' };
  const result = await subscribe(request);
  if (!('next' in result)) throw new Error('Expected a response stream');
  expect(await result.next()).toEqual({ done: false, value: { data: { alias: 7 } } });
  await result.return();
  expect(closed).toHaveBeenCalledTimes(1);

  const fields = root!.getFields();
  fields.value = {
    ...fields.value,
    async *subscribe() {
      yield { value: 10 };
    },
    resolve: source => source.value + 1,
  };
  const updated = await subscribe(request);
  if (!('next' in updated)) throw new Error('Expected a response stream');
  expect(await updated.next()).toEqual({ done: false, value: { data: { alias: 11 } } });
  await updated.return();
});

test('keeps resolver paths distinct across subscription events with different concrete types', async () => {
  const schema = buildSchema(`
    interface Entry { detail: Detail! }
    type First implements Entry { detail: Detail! }
    type Second implements Entry { detail: Detail! }
    type Detail { label: String! }
    type Query { value: Int }
    type Subscription { entry: Entry! }
  `);
  const seen: GraphQLResolveInfo[] = [];
  (schema.getType('Detail') as GraphQLObjectType).getFields().label.resolve = (
    source,
    _args,
    _context,
    info,
  ) => {
    seen.push(info);
    return source.label;
  };
  const failure = new Error('source failed');
  schema.getSubscriptionType()!.getFields().entry.subscribe = async function* () {
    yield { entry: { __typename: 'First', detail: { label: 'first' } } };
    yield { entry: { __typename: 'Second', detail: { label: 'second' } } };
    throw failure;
  };
  const result = await subscribe({
    schema,
    document: parse('subscription { entry { detail { label } } }'),
  });
  if (!('next' in result)) throw new Error('Expected a response stream');
  try {
    await Promise.all([
      result.next(),
      result.next(),
      expect(result.next()).rejects.toBe(failure),
      expect(result.next()).resolves.toEqual({ done: true, value: undefined }),
    ]);
    expect(seen.map(info => info.path.prev?.typename)).toEqual(['First', 'Second']);
    expect(seen.map(info => info.path.prev?.prev?.typename)).toEqual([
      'Subscription',
      'Subscription',
    ]);
  } finally {
    await result.return();
  }
});

test('wraps SDL syntax errors and retains their source', () => {
  const source = new Source('type Query {\n  : String\n}', 'schema.graphql');
  expect(() => buildSchema(source)).toThrow(
    expect.objectContaining({
      name: 'GraphQLError',
      source,
      positions: [15],
      locations: [{ line: 2, column: 3 }],
    }),
  );
});

test('keeps extensions mutable and local to a GraphQLError', () => {
  const first = new GraphQLError('first');
  const second = new GraphQLError('second');
  first.extensions.code = 'BAD_REQUEST';
  expect(first.toJSON().extensions).toEqual({ code: 'BAD_REQUEST' });
  expect(second.toJSON().extensions).toBeUndefined();
});

test('keeps aliased resolver paths within their concrete parent scopes', () => {
  const schema = buildSchema(`
    type Query { left: Left! right: Right! }
    type Left { items: [First!]! }
    type Right { items: [Second!]! }
    type First { value: String! }
    type Second { value: String! }
  `);
  const retained = new Map<string, GraphQLResolveInfo>();
  for (const name of ['First', 'Second']) {
    (schema.getType(name) as GraphQLObjectType).getFields().value.resolve = (
      _,
      _args,
      _context,
      info,
    ) => {
      retained.set(responsePathAsArray(info.path).join('.'), info);
      return name;
    };
  }
  const document = parse(
    '{ left { list: items { label: value extra: value } } right { list: items { label: value extra: value } } }',
  );
  const rootValue = { left: { items: [{}] }, right: { items: [{}] } };
  expect(executeSync({ schema, document, rootValue })).toEqual({
    data: {
      left: { list: [{ label: 'First', extra: 'First' }] },
      right: { list: [{ label: 'Second', extra: 'Second' }] },
    },
  });
  expect(retained.size).toBe(4);
  for (const [side, owner, item] of [
    ['left', 'Left', 'First'],
    ['right', 'Right', 'Second'],
  ]) {
    for (const key of ['label', 'extra']) {
      expect(retained.get([side, 'list', 0, key].join('.'))?.path).toEqual({
        key,
        typename: item,
        prev: {
          key: 0,
          typename: undefined,
          prev: {
            key: 'list',
            typename: owner,
            prev: { key: side, typename: 'Query', prev: undefined },
          },
        },
      });
    }
  }
});

test('keeps aliased introspection in fragments live after a capped native traversal', () => {
  const schema = buildSchema('type Query { id: Int }');
  const document = parse(`
    { missing another ...Probe }
    fragment Probe on Query {
      meta: __type(name: "Query") { fields { type { fields { type { fields { name } } } } } }
    }
  `);
  const rules = [FieldsOnCorrectTypeRule, MaxIntrospectionDepthRule];
  expect(validate(schema, document, rules, { maxErrors: 1 })[1].message).toContain('limit reached');
  expect(validate(schema, document, rules).map(error => error.message)).toContain(
    'Maximum introspection depth exceeded',
  );
});

test('requires a synchronous string discriminator on objects for default abstract resolution', () => {
  const schema = buildSchema(
    'interface I { n: Int } type X implements I { n: Int } type Query { rows: [I] }',
  );
  const rootValue = {
    rows: [Object.assign(() => {}, { __typename: 'X' }), { __typename: Promise.resolve('X') }],
  };
  const result = executeSync({ schema, document: parse('{ rows { __typename } }'), rootValue });
  expect(result.data).toEqual({ rows: [null, null] });
  expect(result.errors?.map(error => error.path)).toEqual([
    ['rows', 0],
    ['rows', 1],
  ]);
});

test.each([null, undefined])('matches variable lookup with a %s input map', inputs => {
  const sdl = 'type Query { value: Int }';
  const schema = buildSchema(sdl);
  const reference = stock.buildSchema(sdl);
  expect(getVariableValues(schema, [], inputs)).toEqual(
    stock.getVariableValues(reference, [], inputs!),
  );
  const located = stock.getOperationAST(
    stock.parse('query Read($n: [Query!]!) { value }'),
  )!.variableDefinitions!;
  const expectedError = stock.getVariableValues(reference, located, inputs!).errors![0];
  const actualError = getVariableValues(schema, located, inputs).errors![0];
  expect(expectedError.nodes?.[0]).toBe(located[0].type);
  expect(actualError.nodes?.[0]).toBe(located[0].type);
  expect(expectedError.locations).toEqual([{ line: 1, column: 16 }]);
  expect(actualError.locations).toEqual(expectedError.locations);

  for (const type of ['Int', 'Int!', 'Int = 1', 'Int! = 1', '[Query!]!', 'Missing, $other: Int']) {
    const source = 'query Read($n: ' + type + ') { value }';
    const definitions = getOperationAST(parse(source))!.variableDefinitions!;
    const nodes = stock.getOperationAST(
      stock.parse(source, { noLocation: true }),
    )!.variableDefinitions!;
    const expected = stock.getVariableValues(reference, nodes, inputs!);
    const result = getVariableValues(schema, definitions, inputs);
    expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
    if (type.startsWith('Int')) {
      const error = result.errors![0];
      expect(error).toBeInstanceOf(GraphQLError);
      expect(error.originalError).toBeInstanceOf(TypeError);
      expect(error.cause).toBe(error.originalError);
    }
  }
});

async function subscription(iterator: AsyncIterator<unknown>, abortSignal?: AbortSignal) {
  const schema = buildSchema('type Query { n: Int } type Subscription { n: Int }');
  schema.getSubscriptionType()!.getFields().n.subscribe = async () => ({
    [Symbol.asyncIterator]: () => iterator,
  });
  const stream = await subscribe({ schema, document: parse('subscription { n }'), abortSignal });
  if (!('next' in stream)) throw new Error('Expected a subscription');
  return stream;
}

test.each(['return', 'throw', 'fallback', 'dispose', 'abort'])(
  'cancels overlapping subscription pulls on %s',
  async mode => {
    const controller = new AbortController();
    const reason = new Error('cancel');
    const close = vi.fn(async () => {
      throw new Error('cleanup');
    });
    const fail = vi.fn(async () => {
      throw new Error('cleanup');
    });
    const next = vi.fn(() => new Promise<never>(() => {}));
    const stream = await subscription(
      { next, return: close, throw: mode === 'fallback' ? undefined : fail },
      controller.signal,
    );
    const pulls = [stream.next(), stream.next()];
    await Promise.resolve();
    expect(next).toHaveBeenCalledOnce();
    if (mode === 'abort') controller.abort(reason);
    else if (mode === 'dispose')
      await expect(
        (stream as typeof stream & AsyncDisposable)[Symbol.asyncDispose](),
      ).rejects.toThrow('cleanup');
    else if (mode === 'return') await expect(stream.return()).rejects.toThrow('cleanup');
    else await expect(stream.throw(reason)).rejects.toBe(reason);
    for (const pull of [...pulls, stream.next()]) {
      if (mode === 'abort') await expect(pull).rejects.toBe(reason);
      else expect((await pull).done).toBe(true);
    }
    await stream.return();
    expect(next).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledTimes(mode === 'throw' ? 0 : 1);
    expect(fail).toHaveBeenCalledTimes(mode === 'throw' ? 1 : 0);
    if (mode === 'throw') expect(fail).toHaveBeenCalledWith(reason);
  },
);

test('propagates return failures only once a subscription has started', async () => {
  const error = new Error('cleanup');
  const open = () =>
    subscription({
      async next() {
        return { done: false, value: { n: 1 } };
      },
      async return() {
        throw error;
      },
    });
  const fresh = await open();
  expect((await fresh.return()).done).toBe(true);
  const stream = await open();
  await stream.next();
  await expect(stream.return()).rejects.toBe(error);
});

test('closes a subscription generator that catches a thrown error and yields again', async () => {
  const reason = new Error('cancel');
  const caught = vi.fn();
  const closed = vi.fn();
  async function* events() {
    try {
      yield { n: 1 };
    } catch (cause) {
      caught(cause);
      yield { n: 2 };
    } finally {
      closed();
      throw new Error('cleanup');
    }
  }
  const source = events();
  const close = vi.spyOn(source, 'return');
  const stream = await subscription(source);
  await stream.next();
  await expect(stream.throw(reason)).rejects.toBe(reason);
  expect(caught).toHaveBeenCalledWith(reason);
  expect(closed).toHaveBeenCalledOnce();
  expect((await stream.next()).done).toBe(true);
  await stream.return();
  expect(close).toHaveBeenCalledOnce();
});

test('preserves a bound feature profile when sorting a schema', async () => {
  const schema = wrapSchema(
    withSchemaProfile(
      toNativeSchema(buildSchema('type Query { value(n: Int): Int }')),
      resolveFeatures({}),
    ),
  );
  const sorted = lexicographicSortSchema(schema);
  const fragment = parse('{ ...F(n: 1) } fragment F($n: Int) on Query { value(n: $n) }', {
    [fragmentArgumentsOption]: true,
  });
  expect(validate(sorted, fragment).map(issue => issue.message)).toEqual([
    'Fragment arguments are disabled.',
  ]);
  expect(
    await experimentalExecuteIncrementally({
      schema: sorted,
      document: parse('{ ... @defer { value } }'),
    }),
  ).toMatchObject({ errors: [{ message: 'Incremental delivery is disabled.' }] });
});

test('preserves maxErrors across a large set of independent field diagnostics', () => {
  const schema = buildSchema('type Query { value: Int }');
  const fields = Array.from({ length: 1200 }, (_, i) => 'retiredSupplierIdentifierNumber' + i);
  const document = parse('{ ' + fields.join(' ') + ' }');
  for (const maxErrors of [fields.length - 1, fields.length, Infinity]) {
    const errors = validate(schema, document, [FieldsOnCorrectTypeRule], { maxErrors });
    expect(errors).toHaveLength(fields.length);
    expect(errors.at(-1)?.message).toBe(
      maxErrors < fields.length
        ? 'Too many validation errors, error limit reached. Validation aborted.'
        : 'Field ' + fields.at(-1) + ' is not defined on Query.',
    );
  }
});

test('shares clean incremental fragment walks and repeats violations per operation', () => {
  const schema = buildSchema(
    'type Query { values: [Int] } type Mutation { values: [Int] } type Subscription { event: Query }',
  );
  const rules = [specifiedRules.find(rule => rule.name === 'IncrementalDeliveryRule')!];
  const mutations = Array.from({ length: 32 }, (_, i) => 'mutation M' + i + ' { ...F }');
  const document = parse(mutations.join('\n') + ' fragment F on Mutation { values }');
  const fragment = toNativeDocument(document).definitions.at(-1)!;
  if (!('selectionSet' in fragment)) throw new Error('Expected fragment');
  const set = fragment.selectionSet;
  const selections = set.selections;
  let reads = 0;
  Object.defineProperty(set, 'selections', { get: () => (reads++, selections) });
  expect(validate(schema, document, rules)).toEqual([]);
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(mutations.length);

  const subscriptions = parse(`
    subscription A { ...F @skip(if: true) }
    subscription B { ...F }
    subscription C { ...F }
    fragment F on Subscription { event { values @stream } }
  `);
  expect(validate(schema, subscriptions, rules).map(error => error.message)).toEqual([
    'Directive @stream must be disabled in a subscription.',
    'Directive @stream must be disabled in a subscription.',
  ]);
});

test('shares incremental selections after failing spreads and replays errors in order', () => {
  const schema = buildSchema('type Query { values: [Int] } type Subscription { event: Query }');
  const rules = [specifiedRules.find(rule => rule.name === 'IncrementalDeliveryRule')!];
  const operations = Array.from(
    { length: 32 },
    (_, i) => 'subscription S' + i + ' { ...F @defer }',
  );
  const document = parse(
    operations.join(' ') + ' fragment F on Subscription { event { values @stream } }',
  );
  const fragment = toNativeDocument(document).definitions.at(-1)!;
  if (!('selectionSet' in fragment)) throw new Error('Expected fragment');
  const set = fragment.selectionSet;
  const selections = set.selections;
  let reads = 0;
  Object.defineProperty(set, 'selections', { get: () => (reads++, selections) });
  const expected = operations.flatMap(() => [
    'Directive @defer cannot be used on a mutation or subscription root selection.',
    'Directive @stream must be disabled in a subscription.',
  ]);
  expect(validate(schema, document, rules).map(error => error.message)).toEqual(expected);
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(operations.length);
  expect(validate(schema, document, rules, { maxErrors: 3 }).map(error => error.message)).toEqual([
    ...expected.slice(0, 3),
    'Too many validation errors, error limit reached. Validation aborted.',
  ]);
});

test('selection replacement invalidates ancestor conversions and validation passes', () => {
  const schema = buildSchema('type Query { child: Query a: Int b: Int }');
  const document = parse('{ child { a } }');
  const original = toNativeDocument(document);
  expect(validate(schema, document)).toEqual([]);
  const child = getOperationAST(document)!.selectionSet.selections[0];
  if (child.kind !== Kind.FIELD) throw new Error('Expected a field');
  const set = child.selectionSet!;
  set.selections = getOperationAST(parse('{ missing }'))!.selectionSet.selections;
  expect(toNativeDocument(document)).not.toBe(original);
  expect(validate(schema, document)).toHaveLength(1);
  set.selections = getOperationAST(parse('{ b }'))!.selectionSet.selections;
  expect(executeSync({ schema, document, rootValue: { child: { b: 7 } } })).toEqual({
    data: { child: { b: 7 } },
  });
});

test('combines parser controls with reusable validation and per-execution variables', () => {
  const schema = buildSchema('type Query { ok(a: Int!, b: Int!): Boolean }');
  const source = '# 😀\n{ __typename }';
  const options = {
    maxSourceLength: source.length,
    maxTokens: 2,
    maxLexicalTokens: 3,
    maxComments: 1,
  };
  const document = parse(source, options);
  for (const lower of [
    { maxSourceLength: source.length - 1 },
    { maxLexicalTokens: 2 },
    { maxComments: 0 },
  ]) {
    expect(() => parse(source, { ...options, ...lower })).toThrow(GraphQLError);
  }
  const field = vi.fn(() => undefined);
  const rules = [...specifiedRules, () => ({ Field: field })];
  for (let i = 0; i < 2; i++) {
    expect(validate(schema, document, rules, { maxErrors: 2 })).toEqual([]);
    expect(executeSync({ schema, document, options: { maxResponseNodes: 1 } }).data).toEqual({
      __typename: 'Query',
    });
  }
  expect(field).toHaveBeenCalledTimes(1);
  const variables = parse('query($a:Int!,$b:Int!) {ok(a:$a,b:$b)}');
  expect(validate(schema, variables)).toEqual([]);
  for (const maxCoercionErrors of [1, 10]) {
    const result = executeSync({ schema, document: variables, options: { maxCoercionErrors } });
    expect(result.errors).toHaveLength(1);
    expect(result.errors?.[0].extensions).toMatchObject({
      inputPath: ['a'],
      code: 'BAD_USER_INPUT',
    });
  }
});

test('aborted subscriptions do not leak private GraphQLError abort metadata through the shim', async () => {
  const schema = buildSchema('type Query { ok: Int } type Subscription { tick: Int }');
  const controller = new AbortController();
  const reason = new GraphQLError('internal-abort', {
    source: new Source('subscription { tick }'),
    positions: [15],
    extensions: { secret: 'do-not-expose' },
  });
  controller.abort(reason);
  const result = await subscribe({
    schema,
    document: parse('subscription { tick }'),
    abortSignal: controller.signal,
    subscribeFieldResolver: async function* () {
      yield { tick: 1 };
    },
  });
  expect('errors' in result).toBe(true);
  if ('errors' in result && result.errors) {
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      errors: [{ message: 'Subscription was aborted.' }],
    });
    expect(result.errors[0].cause).toBe(reason);
    expect(Object.keys(result.errors[0].extensions)).toEqual([]);
    expect(result.errors[0].locations).toBeUndefined();
  }

  const strController = new AbortController();
  strController.abort('string-abort-reason');
  const strResult = await subscribe({
    schema,
    document: parse('subscription { tick }'),
    abortSignal: strController.signal,
    subscribeFieldResolver: async function* () {
      yield { tick: 1 };
    },
  });
  expect('errors' in strResult).toBe(true);
  if ('errors' in strResult && strResult.errors) {
    expect(strResult.errors[0].cause).toBe('string-abort-reason');
    expect(strResult.errors[0].originalError).toBeInstanceOf(Error);
    expect(strResult.errors[0].originalError?.cause).toBe('string-abort-reason');
  }
});
