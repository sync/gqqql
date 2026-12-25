// @ref LLP 0011#variable-and-argument-adaptation
import { expect, test, vi } from 'vitest';
import {
  buildASTSchema,
  buildSchema,
  DirectiveLocation,
  executeSync,
  extendSchema,
  lexicographicSortSchema,
  GraphQLID,
  GraphQLError,
  getArgumentValues,
  getVariableValues,
  introspectionFromSchema,
  getDirectiveValues,
  GraphQLBoolean,
  GraphQLDirective,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLFloat,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  parse,
  parseConstValue,
  printSchema,
  subscribe,
  validateSchema,
  valueFromAST,
  type FieldNode,
  type GraphQLFieldConfig,
  type GraphQLFieldConfigArgumentMap,
  type ConstValueNode,
  type OperationDefinitionNode,
} from '../index';

function field(source: string) {
  return (parse(source).definitions[0] as OperationDefinitionNode).selectionSet
    .selections[0] as FieldNode;
}

function queryWithFind(find: GraphQLFieldConfig<unknown, unknown>) {
  return new GraphQLObjectType({ name: 'Query', fields: { find } });
}

function tagWithArgs(args: GraphQLFieldConfigArgumentMap) {
  return new GraphQLDirective({ name: 'tag', locations: [DirectiveLocation.FIELD], args });
}

function introspectedDefault(schema: GraphQLSchema) {
  return introspectionFromSchema(schema).__schema.types.find(type => type.name === 'Query')!
    .fields![0].args![0].defaultValue!;
}

const shade = new GraphQLEnumType({ name: 'Shade', values: { DARK: { value: 7 } } });
const token = new GraphQLScalarType({
  name: 'Token',
  coerceInputValue: value => 'input:' + String(value),
  coerceInputLiteral: node => (node.kind === 'StringValue' ? 'literal:' + node.value : undefined),
  coerceOutputValue() {
    throw new Error('Expected an internal token');
  },
});
const args = {
  shade: { type: shade, default: { value: 'DARK' } },
  legacy: { type: shade, defaultValue: 7 },
  token: { type: token, default: { value: 'x' } },
  literal: { type: token, default: { literal: parseConstValue('"y"') } },
  n: { type: new GraphQLNonNull(GraphQLInt), default: { value: 0 } },
  flag: { type: GraphQLBoolean, default: { value: false } },
  text: { type: GraphQLString, default: { value: '' } },
  empty: { type: GraphQLString, default: { value: null } },
};
const expected = {
  shade: 7,
  legacy: 7,
  token: 'input:x',
  literal: 'literal:y',
  n: 0,
  flag: false,
  text: '',
  empty: null,
};

test('prints external defaults and resolves omitted arguments with the corresponding input hooks', () => {
  const resolve = vi.fn((_: unknown, _values: unknown) => 1);
  const query = queryWithFind({ type: GraphQLInt, args, resolve });
  const schema = new GraphQLSchema({ query });
  expect(printSchema(schema)).toContain('shade: Shade = DARK');
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: 1 } });
  expect(resolve.mock.calls[0][1]).toEqual(expected);
});

test('applies both default forms to omitted arguments and absent variables, preserving explicit null', () => {
  const tag = tagWithArgs(args);
  const query = queryWithFind({ type: GraphQLInt, args });
  const node = field('{ find(shade: $missing) @tag }');
  expect(getArgumentValues(query.getFields().find, node)).toEqual(expected);
  expect(getDirectiveValues(tag, node)).toEqual(expected);
  expect(getDirectiveValues(tag, field('{ find @tag(shade: null) }'))).toEqual({
    ...expected,
    shade: null,
  });
});

test('coerces nested external defaults and omitted input fields', () => {
  const filter = new GraphQLInputObjectType({
    name: 'Filter',
    fields: {
      shades: { type: new GraphQLList(shade) },
      token: args.token,
      literal: args.literal,
    },
  });
  const query = queryWithFind({
    type: GraphQLInt,
    args: {
      filter: { type: filter, default: { value: { shades: ['DARK'] } } },
    },
  });
  expect(printSchema(new GraphQLSchema({ query }))).toContain('shades: [DARK]');
  for (const source of ['{ find }', '{ find(filter: { shades: DARK }) }']) {
    expect(getArgumentValues(query.getFields().find, field(source))).toEqual({
      filter: { shades: [7], token: 'input:x', literal: 'literal:y' },
    });
  }
});

test('reads a lazy SDL default only when omitted and reuses its coerced value', () => {
  const schema = buildSchema('scalar Token type Query { find(key: Token = "x"): Int }');
  const scalar = schema.getType('Token') as GraphQLScalarType;
  const read = (scalar.parseLiteral = vi.fn(() => 'parsed'));
  const find = schema.getQueryType()!.getFields().find;
  expect(getArgumentValues(find, field('{ find(key: null) }'))).toEqual({ key: null });
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++)
    expect(getArgumentValues(find, field('{ find }'))).toEqual({ key: 'parsed' });
  expect(read).toHaveBeenCalledTimes(1);
});

test('keeps external inputs distinct when a scalar prints a shared literal', () => {
  const shared = parseConstValue('false');
  const scalar = new GraphQLScalarType({
    name: 'Flag',
    valueToLiteral: () => shared,
    coerceInputValue: value => String(value),
    coerceInputLiteral: () => 'literal',
  });
  const query = queryWithFind({
    type: GraphQLString,
    args: {
      first: { type: scalar, default: { value: false } },
      second: { type: scalar, default: { value: 0 } },
      third: { type: scalar, default: { literal: shared } },
    },
    resolve: (_, { first, second, third }) => [first, second, third].join(','),
  });
  const schema = new GraphQLSchema({ query });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
    data: { find: 'false,0,literal' },
  });
});

test('keeps unprintable external inputs available to execution and standalone readers', () => {
  for (const [value, valueToLiteral] of [
    [Symbol('opaque'), undefined],
    ['x', () => undefined],
    [
      'y',
      () => {
        throw new Error('unprintable');
      },
    ],
  ] as const) {
    const type = new GraphQLScalarType({
      name: 'Opaque',
      valueToLiteral,
      coerceInputValue: input => String(input),
    });
    const query = queryWithFind({
      type: GraphQLString,
      args: { x: { type: new GraphQLNonNull(type), default: { value } } },
      resolve: (_, args) => args.x,
    });
    const schema = new GraphQLSchema({ query });
    expect(getArgumentValues(query.getFields().find, field('{ find }'))).toEqual({
      x: String(value),
    });
    expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
      data: { find: String(value) },
    });
    expect(() => printSchema(schema)).toThrow();
  }
});

test('omits undefined input members and accepts iterable list defaults', () => {
  const type = new GraphQLInputObjectType({
    name: 'Filter',
    fields: {
      optional: { type: shade },
      req: { type: new GraphQLNonNull(GraphQLInt) },
      shades: { type: new GraphQLList(shade) },
    },
  });
  const value = { optional: undefined, req: 1, shades: new Set(['DARK']) };
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type, default: { value } } },
    resolve: (_, args) => JSON.stringify(args.x),
  });
  const schema = new GraphQLSchema({ query });
  const x = { req: 1, shades: [7] };
  expect(printSchema(schema)).toContain('req: 1, shades: [DARK]');
  expect(getArgumentValues(query.getFields().find, field('{ find }'))).toEqual({ x });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
    data: { find: JSON.stringify(x) },
  });
});

test('keeps the sign of a negative zero default', () => {
  const query = queryWithFind({
    type: GraphQLBoolean,
    args: { x: { type: GraphQLFloat, default: { value: -0 } } },
    resolve: (_, args) => Object.is(args.x, -0),
  });
  expect(getArgumentValues(query.getFields().find, field('{ find }')).x).toBe(-0);
  expect(printSchema(new GraphQLSchema({ query }))).toContain('Float = 0');
  expect(
    executeSync({ schema: new GraphQLSchema({ query }), document: parse('{ find }') }),
  ).toEqual({ data: { find: true } });
});

test.each([{ value: 'x' }, { literal: parseConstValue('"x"') }])(
  'prefers and reuses a programmatic default %j',
  supplied => {
    let calls = 0;
    const type = new GraphQLScalarType({
      name: 'Count',
      coerceInputValue: () => ++calls,
      coerceInputLiteral: () => ++calls,
    });
    const args = { x: { type, default: supplied, defaultValue: 100 } };
    const query = queryWithFind({ type: GraphQLInt, args, resolve: (_, args) => args.x });
    const schema = new GraphQLSchema({ query });
    const find = query.getFields().find;
    for (let i = 0; i < 2; i++) {
      expect(getArgumentValues(find, field('{ find }'))).toEqual({ x: 1 });
      expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: 1 } });
    }
    expect(calls).toBe(2);
  },
);

test('retries failed default coercion and keeps supplied literals independent', () => {
  const read = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('unavailable');
    })
    .mockReturnValue('ok');
  const scalar = new GraphQLScalarType({ name: 'Token', coerceInputLiteral: read });
  const filter = new GraphQLInputObjectType({
    name: 'Filter',
    fields: { tokens: { type: new GraphQLList(scalar) } },
  });
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type: filter, default: { literal: parseConstValue('{ tokens: ["x"] }') } } },
    resolve: (_, args) => args.x.tokens[0],
  });
  const find = query.getFields().find;
  expect(() => getArgumentValues(find, field('{ find }'))).toThrow('unavailable');
  expect(getArgumentValues(find, field('{ find }'))).toEqual({ x: { tokens: ['ok'] } });
  const schema = new GraphQLSchema({ query });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: 'ok' } });
  expect(read).toHaveBeenCalledTimes(3);
  read.mockReturnValue('supplied');
  expect(executeSync({ schema, document: parse('{ find(x: { tokens: ["x"] }) }') })).toEqual({
    data: { find: 'supplied' },
  });
});

test.each([{}, { req: undefined }, { req: 1, unknown: 2 }])(
  'rejects an invalid external input object default %j',
  value => {
    const type = new GraphQLInputObjectType({
      name: 'Input',
      fields: { req: { type: new GraphQLNonNull(GraphQLInt) } },
    });
    const tag = tagWithArgs({ x: { type, default: { value } } });
    expect(() => getDirectiveValues(tag, field('{ find @tag }'))).toThrow(/default field/);
  },
);

test.each(['null', '[1, 2]'])('a scalar printed as %s remains a single runtime input', source => {
  const valueToLiteral = vi.fn(() => parseConstValue(source));
  const scalar = new GraphQLScalarType({
    name: 'Token',
    valueToLiteral,
    coerceInputValue: value => 'input:' + String(value),
    coerceInputLiteral: () => 'literal',
  });
  const query = queryWithFind({
    type: GraphQLString,
    args: {
      x: { type: new GraphQLList(new GraphQLNonNull(scalar)), default: { value: 'x' } },
    },
    resolve: (_, { x }) => JSON.stringify(x),
  });
  const schema = new GraphQLSchema({ query });
  expect(getArgumentValues(query.getFields().find, field('{ find }'))).toEqual({ x: ['input:x'] });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
    data: { find: '["input:x"]' },
  });
  expect(valueToLiteral).not.toHaveBeenCalled();
  expect(printSchema(schema)).toContain('find(x: [Token!] = ' + source + ')');
  expect(valueToLiteral).toHaveBeenCalledTimes(1);
  expect(introspectedDefault(schema)).toBe(source);
});

test('reads a typed list default through its array iterator once per definition', () => {
  const iterate = vi.fn(function* () {
    yield 3;
  });
  Object.defineProperty(iterate, 'call', { value: null });
  const value = Object.assign([1, , 2], { [Symbol.iterator]: iterate });
  const args = { x: { type: new GraphQLList(GraphQLInt), default: { value } } };
  const query = queryWithFind({
    type: GraphQLString,
    args,
    resolve: (_, { x }) => JSON.stringify(x),
  });
  const tag = tagWithArgs(args);
  const schema = new GraphQLSchema({ query, directives: [tag] });
  const node = field('{ find @tag }');
  expect(getArgumentValues(query.getFields().find, node).x).toEqual([3]);
  expect(getDirectiveValues(tag, node)!.x).toEqual([3]);
  expect(executeSync({ schema, document: parse('{find}') }).data?.find).toBe('[3]');
  expect(printSchema(schema)).toContain('x: [Int] = [3]');
  expect(iterate).toHaveBeenCalledTimes(2);
});

test('treats an array without an iterator as a singleton candidate for an external list', () => {
  const value = Object.assign([1], { [Symbol.iterator]: undefined });
  const args = { x: { type: new GraphQLList(GraphQLInt), default: { value } } };
  const tag = tagWithArgs(args);
  expect(() => getDirectiveValues(tag, field('{ find @tag }'))).toThrow(GraphQLError);
  const query = queryWithFind({ type: GraphQLInt, args });
  expect(validateSchema(new GraphQLSchema({ query }))).toHaveLength(1);
});

test('keeps undefined nullable list items as null in defaults', () => {
  const args = { x: { type: new GraphQLList(GraphQLInt), default: { value: [1, undefined, 2] } } };
  const query = queryWithFind({
    type: GraphQLString,
    args,
    resolve: (_, { x }) => JSON.stringify(x),
  });
  const schema = new GraphQLSchema({ query });
  expect(getArgumentValues(query.getFields().find, field('{ find }'))).toEqual({ x: [1, null, 2] });
  expect(printSchema(schema)).toContain('= [1, null, 2]');
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
    data: { find: '[1,null,2]' },
  });
});

test('preserves internal legacy scalar identity without invoking input or output hooks', () => {
  const internal = { id: 1 };
  const input = vi.fn(() => 'converted');
  const output = vi.fn(() => 'external');
  const type = new GraphQLScalarType({
    name: 'Token',
    coerceInputLiteral: input,
    coerceOutputValue: output,
    valueToLiteral: () => parseConstValue('"wrong"'),
  });
  const query = queryWithFind({
    type: GraphQLBoolean,
    args: { x: { type, defaultValue: internal } },
    resolve: (_, a) => a.x === internal,
  });
  const schema = new GraphQLSchema({ query });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: true } });
  expect(input).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
  expect(printSchema(schema)).toContain('= "external"');
});

test('rejects invalid defaults on standalone fields and directives', () => {
  const input = new GraphQLInputObjectType({
    name: 'Input',
    fields: { req: { type: new GraphQLNonNull(GraphQLInt) } },
  });
  const one = new GraphQLInputObjectType({
    name: 'One',
    isOneOf: true,
    fields: { a: { type: GraphQLInt }, b: { type: GraphQLInt } },
  });
  for (const x of [
    { type: input, default: { literal: parseConstValue('{}') } },
    { type: input, default: { literal: parseConstValue('{req:1, unknown:2}') } },
    { type: one, default: { literal: parseConstValue('{}') } },
    { type: one, default: { literal: parseConstValue('{a:1,b:2}') } },
    { type: one, default: { value: { a: null } } },
    { type: one, default: { value: { a: 1, b: 2 } } },
    { type: GraphQLFloat, default: { value: NaN } },
    { type: new GraphQLList(new GraphQLNonNull(GraphQLInt)), default: { value: [1, undefined] } },
  ]) {
    const args = { x };
    const tag = tagWithArgs(args);
    const query = queryWithFind({ type: GraphQLString, args });
    const node = field('{ find @tag }');
    expect(() => getArgumentValues(query.getFields().find, node)).toThrow();
    expect(() => getDirectiveValues(tag, node)).toThrow();
  }
});

test('validates SDL defaults separately and shares the first execution result with helpers', () => {
  const schema = buildSchema('scalar Token type Query { find(x: Token = "x"): Int }');
  const scalar = schema.getType('Token') as GraphQLScalarType;
  let calls = 0;
  scalar.coerceInputLiteral = () => ++calls;
  const find = schema.getQueryType()!.getFields().find;
  find.resolve = (_, { x }) => x;
  expect(validateSchema(schema)).toEqual([]);
  expect(calls).toBe(1);
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: 2 } });
  expect(getArgumentValues(find, field('{ find }'))).toEqual({ x: 2 });
  expect(calls).toBe(2);
});

test('passes the supplied literal to validation and execution without replacing it', () => {
  const literal = parseConstValue('"x"');
  const read = vi.fn((node: unknown) => (node === literal ? 'original' : 'copy'));
  const type = new GraphQLScalarType({ name: 'Token', coerceInputLiteral: read });
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type, default: { literal } } },
    resolve: (_, { x }) => x,
  });
  const schema = new GraphQLSchema({ query });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
    data: { find: 'original' },
  });
  expect(getArgumentValues(query.getFields().find, field('{ find }'))).toEqual({ x: 'original' });
  expect(read).toHaveBeenCalledTimes(2);
  for (const [node] of read.mock.calls) expect(node).toBe(literal);
});

test('reports invalid custom scalar defaults during schema validation', () => {
  const type = new GraphQLScalarType({ name: 'Token', coerceInputValue: () => undefined });
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type, default: { value: 'x' } } },
  });
  const schema = new GraphQLSchema({ query });
  expect(validateSchema(schema)).toMatchObject([{ message: expect.stringContaining('Token') }]);
});

test('keeps legacy scalar defaults internal across extension, sorting and reconstruction', () => {
  const type = new GraphQLScalarType({
    name: 'Token',
    coerceInputLiteral: () => 'reparsed',
    coerceOutputValue: value => 'output:' + value,
  });
  const args = { x: { type, defaultValue: 'original' } };
  const query = queryWithFind({ type: GraphQLString, args, resolve: (_, { x }) => x });
  const extended = extendSchema(
    new GraphQLSchema({ query }),
    parse('extend type Query { extra: Int }'),
  );
  for (const view of [extended, lexicographicSortSchema(extended)]) {
    for (const schema of [view, new GraphQLSchema(view.toConfig())]) {
      const find = schema.getQueryType()!.getFields().find;
      expect(find.args[0].default).toBeUndefined();
      expect(getArgumentValues(find, field('{ find }'))).toEqual({ x: 'original' });
      expect(executeSync({ schema, document: parse('{ find }') })).toEqual({
        data: { find: 'original' },
      });
      expect(printSchema(schema)).toContain('Token = "output:original"');
    }
  }
});

test('keeps numeric ID spelling and explicit nullable undefined across default consumers', () => {
  const args = {
    id: { type: GraphQLID, default: { value: 1e21 } },
    absent: { type: GraphQLInt, default: { value: undefined } },
  };
  const query = queryWithFind({
    type: GraphQLString,
    args,
    resolve: (_, values) => JSON.stringify(values),
  });
  const tag = tagWithArgs(args);
  const schema = new GraphQLSchema({ query, directives: [tag] });
  const document = parse('{ find @tag }');
  const node = field('{ find @tag }');
  const expected = { id: '1e+21', absent: null };
  expect(getArgumentValues(query.getFields().find, node)).toEqual(expected);
  expect(getDirectiveValues(tag, node)).toEqual(expected);
  expect(validateSchema(schema)).toEqual([]);
  expect(executeSync({ schema, document })).toEqual({ data: { find: JSON.stringify(expected) } });
  expect(printSchema(schema)).toContain('id: ID = "1e+21", absent: Int = null');
});

test.each([{ value: { a: 'x' } }, { literal: parseConstValue('{a:"x"}') }])(
  'checks the coerced OneOf member of %j',
  fallback => {
    const scalar = new GraphQLScalarType({
      name: 'Token',
      coerceInputValue: () => null,
      coerceInputLiteral: () => null,
    });
    const type = new GraphQLInputObjectType({
      name: 'One',
      isOneOf: true,
      fields: { a: { type: scalar } },
    });
    const args = { x: { type, default: fallback } };
    const tag = tagWithArgs(args);
    const query = queryWithFind({ type: GraphQLString, args });
    const node = field('{ find @tag }');
    expect(() => getArgumentValues(query.getFields().find, node)).toThrow(/OneOf/);
    expect(() => getDirectiveValues(tag, node)).toThrow(/OneOf/);
    const schema = new GraphQLSchema({ query });
    expect(executeSync({ schema, document: parse('{ find }') }).errors).toHaveLength(1);
  },
);

test.each([{ value: { c: 'DARK' } }, { literal: parseConstValue('{c:DARK}') }])(
  'rejects a OneOf member mapped to null before resolving %j',
  fallback => {
    const shade = new GraphQLEnumType({ name: 'Shade', values: { DARK: { value: null } } });
    const type = new GraphQLInputObjectType({
      name: 'Box',
      isOneOf: true,
      fields: { c: { type: shade } },
    });
    const args = { x: { type, default: fallback } };
    const resolve = vi.fn(() => 'unexpected');
    const query = queryWithFind({ type: GraphQLString, args, resolve });
    const schema = new GraphQLSchema({ query });
    expect(validateSchema(schema)).toEqual([]);
    const node = field('{ find @tag }');
    expect(() => getArgumentValues(query.getFields().find, node)).toThrow(/OneOf/);
    expect(() => getDirectiveValues(tagWithArgs(args), node)).toThrow(/OneOf/);
    const result = executeSync({ schema, document: parse('{ find }') });
    expect(result.errors?.[0].path).toEqual(['find']);
    expect(result.data?.find).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  },
);

test('checks the selected OneOf field after enum mapping without rejecting nullable list items', () => {
  const shade = new GraphQLEnumType({ name: 'Shade', values: { DARK: { value: null } } });
  const type = new GraphQLInputObjectType({
    name: 'Box',
    isOneOf: true,
    fields: { c: { type: shade }, list: { type: new GraphQLList(shade) } },
  });
  const args = { x: { type, default: { value: { list: ['DARK'] } } } };
  const query = queryWithFind({
    type: GraphQLString,
    args,
    resolve: (_, { x }) => JSON.stringify(x),
  });
  const schema = new GraphQLSchema({ query });
  expect(getArgumentValues(query.getFields().find, field('{ find }')).x).toEqual({ list: [null] });
  expect(executeSync({ schema, document: parse('{ find }') }).data?.find).toBe('{"list":[null]}');
  const operation = parse('query($x: Box) { find(x: $x) }')
    .definitions[0] as OperationDefinitionNode;
  const read = (x: unknown) => getVariableValues(schema, operation.variableDefinitions!, { x });
  expect(read({ c: 'DARK' }).errors?.[0]).toBeInstanceOf(GraphQLError);
  expect(read({ list: ['DARK'] }).variableValues?.coerced.x).toEqual({ list: [null] });
});

test.each(['mutation', 'subscription'])(
  'rejects a null-mapped OneOf variable before starting a %s',
  async operation => {
    const shade = new GraphQLEnumType({ name: 'Shade', values: { DARK: { value: null } } });
    const type = new GraphQLInputObjectType({
      name: 'Box',
      isOneOf: true,
      fields: { c: { type: shade } },
    });
    const resolve = vi.fn(() => 1);
    const mutation = new GraphQLObjectType({
      name: 'Mutation',
      fields: {
        write: { type: GraphQLInt, resolve },
        find: { type: GraphQLInt, args: { x: { type } }, resolve },
      },
    });
    const start = vi.fn(() => {
      throw new Error('Unexpected subscription');
    });
    const subscription = new GraphQLObjectType({
      name: 'Subscription',
      fields: { find: { type: GraphQLInt, args: { x: { type } }, subscribe: start } },
    });
    const schema = new GraphQLSchema({
      query: queryWithFind({ type: GraphQLInt }),
      mutation,
      subscription,
    });
    const document = parse(
      operation === 'mutation'
        ? 'mutation($x: Box) { write find(x:$x) @skip(if:true) }'
        : 'subscription($x: Box) { find(x:$x) }',
    );
    const request = { schema, document, variableValues: { x: { c: 'DARK' } } };
    const result = operation === 'mutation' ? executeSync(request) : await subscribe(request);
    expect(resolve).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    if ('next' in result) throw new Error('Unexpected stream');
    expect(result.data).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0].message).toContain('OneOf');
    expect(result.errors![0].path).toBeUndefined();
  },
);

test('refreshes warmed SDL arguments and directives after a nested default changes', () => {
  const schema = buildSchema(
    'input Box { n: Int = 1 } directive @tag(x: Box = {}) on FIELD type Query { find(x: Box = {}): Int }',
  );
  const find = schema.getQueryType()!.getFields().find;
  const tag = schema.getDirective('tag')!;
  const node = field('{ find @tag }');
  find.resolve = (_, { x }) => x.n;
  const read = () => [
    find.args[0].defaultValue,
    getArgumentValues(find, node).x,
    getDirectiveValues(tag, node)!.x,
  ];
  expect(read()).toEqual([{ n: 1 }, { n: 1 }, { n: 1 }]);
  const box = schema.getType('Box') as GraphQLInputObjectType;
  box.getFields().n.default = { value: 2 };
  expect(read()).toEqual([{ n: 2 }, { n: 2 }, { n: 2 }]);
  expect(executeSync({ schema, document: parse('{find}') }).data?.find).toBe(2);
  expect(read()[0]).toBe(read()[1]);
});

test('clearing an override exposes the edited SDL fallback regardless of prior reads', () => {
  const schema = buildSchema(
    'input Box { n: Int = 1 } directive @tag(x: Box = {}) on FIELD type Query { find(x: Box = {}): Int }',
  );
  const find = schema.getQueryType()!.getFields().find;
  const tag = schema.getDirective('tag')!;
  const node = field('{find @tag}');
  find.resolve = (_, { x }) => x.n;
  expect(find.args[0].defaultValue).toEqual({ n: 1 });
  for (const owner of [find, tag]) owner.args[0].default = { value: { n: 3 } };
  const box = schema.getType('Box') as GraphQLInputObjectType;
  box.getFields().n.default = { value: 2 };
  for (const owner of [find, tag]) owner.args[0].default = undefined;
  expect(getArgumentValues(find, node).x).toEqual({ n: 2 });
  expect(getDirectiveValues(tag, node)!.x).toEqual({ n: 2 });
  expect(executeSync({ schema, document: parse('{find}') }).data?.find).toBe(2);
  expect(find.args[0].defaultValue).toBe(getArgumentValues(find, node).x);
  box.getFields().n.default = { value: 4 };
  expect(getArgumentValues(find, node).x).toEqual({ n: 4 });
  expect(getDirectiveValues(tag, node)!.x).toEqual({ n: 4 });
  expect(executeSync({ schema, document: parse('{find}') }).data?.find).toBe(4);
  expect(printSchema(schema)).toMatch(/find\(x: Box = \{\s*\}\)/);
});

test('refreshes a cleared input field in a copy before its first variable read', () => {
  const schema = buildSchema(
    'input Leaf { n: Int = 1 } input Box { leaf: Leaf = {} } type Query { find(x: Box): Int }',
  );
  const leaf = (schema.getType('Box') as GraphQLInputObjectType).getFields().leaf;
  leaf.default = { value: { n: 8 } };
  expect(validateSchema(schema)).toEqual([]);
  leaf.default = undefined;
  const copy = extendSchema(schema, parse('extend type Query { other: Int }'));
  const op = parse('query($x: Box) { find(x: $x) }').definitions[0] as OperationDefinitionNode;
  const read = (target: GraphQLSchema) =>
    getVariableValues(target, op.variableDefinitions!, { x: {} }).variableValues!.coerced.x;
  (copy.getType('Leaf') as GraphQLInputObjectType).getFields().n.default = { value: 2 };
  expect(read(copy)).toEqual({ leaf: { n: 2 } });
  expect(read(schema)).toEqual({ leaf: { n: 1 } });
  const copied = (copy.getType('Box') as GraphQLInputObjectType).getFields().leaf;
  const explicit = { n: 7 };
  copied.defaultValue = explicit;
  (copy.getType('Leaf') as GraphQLInputObjectType).getFields().n.default = { value: 3 };
  expect((read(copy) as { leaf: unknown }).leaf).toBe(explicit);
});

test('discards only obsolete projection errors when an iterator repairs a default', () => {
  const schema = buildSchema(
    'input Box { a: Int = 1 z: [Int] } type Query { find(x: Box = {}, y: Int): Int }',
  );
  const find = schema.getQueryType()!.getFields().find;
  const { a, z } = (schema.getType('Box') as GraphQLInputObjectType).getFields();
  a.default = find.args[1].default = { value: 'wrong' };
  const iterate = vi.fn(function* () {
    a.default = { value: 2 };
    yield 5;
  });
  z.default = { value: { [Symbol.iterator]: iterate } };
  expect(validateSchema(schema).map(error => error.message)).toEqual([
    expect.stringContaining('Query.find(y:)'),
  ]);
  find.args[1].default = undefined;
  expect(validateSchema(schema)).toEqual([]);
  expect(getArgumentValues(find, field('{find}')).x).toEqual({ a: 2, z: [5] });
  expect(iterate).toHaveBeenCalledTimes(1);
});

test('keeps edits made by an iterator after projection visited the edited input', () => {
  const schema = buildSchema(
    'input Box { n: Int = 1 m: [Int] = [0] } type Query { find(x: Box = {}): Int }',
  );
  const find = schema.getQueryType()!.getFields().find;
  find.resolve = (_, { x }) => x.n;
  const { n, m } = (schema.getType('Box') as GraphQLInputObjectType).getFields();
  n.default = { value: 2 };
  const iterate = vi.fn(function* () {
    n.default = { value: 3 };
    yield 4;
  });
  m.default = { value: { [Symbol.iterator]: iterate } };
  const document = parse('{find}');
  for (let i = 0; i < 2; i++) {
    expect(executeSync({ schema, document }).data?.find).toBe(3);
    expect(getArgumentValues(find, field('{find}')).x).toEqual({ n: 3, m: [4] });
  }
  expect(iterate).toHaveBeenCalledTimes(1);
});

test('rejects a continually rewritten default and allows repair', () => {
  const schema = buildSchema('type Query { find(x: [Int] = [0]): Int }');
  const arg = schema.getQueryType()!.getFields().find.args[0];
  const value = {
    *[Symbol.iterator]() {
      arg.default = { value };
      yield 1;
    },
  };
  arg.default = { value };
  expect(validateSchema(schema).map(error => error.message)).toEqual([
    'Input defaults kept changing during schema projection.',
  ]);
  expect(() => printSchema(schema)).toThrow(/kept changing/);
  arg.default = { value: [2] };
  expect(validateSchema(schema)).toEqual([]);
  expect(printSchema(schema)).toContain('x: [Int] = [2]');
});

test('preserves legacy object and sparse list identity while omitting undefined entries in SDL', () => {
  const box = new GraphQLInputObjectType({ name: 'Box', fields: { n: { type: GraphQLInt } } });
  const record = { n: undefined };
  const list = [1, , 2];
  const query = queryWithFind({
    type: GraphQLBoolean,
    args: {
      x: { type: box, defaultValue: record },
      y: { type: new GraphQLList(GraphQLInt), defaultValue: list },
    },
    resolve: (_, { x, y }) => x === record && y === list,
  });
  const schema = new GraphQLSchema({ query });
  expect(printSchema(schema)).toMatch(/x: Box = \{\s*\}, y: \[Int\] = \[1, 2\]/);
  expect(executeSync({ schema, document: parse('{find}') }).data?.find).toBe(true);
  expect(Object.hasOwn(record, 'n')).toBe(true);
  expect(1 in list).toBe(false);
});

test('caches each SDL Boolean occurrence independently of other defaults and request literals', () => {
  const schema = buildSchema(
    'scalar Token type Query { find(a: Token = true, b: [Token] = [true, true]): String }',
  );
  const token = schema.getType('Token') as GraphQLScalarType;
  let calls = 0;
  token.coerceInputLiteral = () => ++calls;
  const find = schema.getQueryType()!.getFields().find;
  find.resolve = (_, args) => JSON.stringify(args);
  const expected = { a: 4, b: [5, 6] };
  const document = parse('{ find }');
  expect(executeSync({ schema, document })).toEqual({ data: { find: JSON.stringify(expected) } });
  expect(getArgumentValues(find, field('{ find }'))).toEqual(expected);
  expect(executeSync({ schema, document })).toEqual({ data: { find: JSON.stringify(expected) } });
  expect(calls).toBe(6);
  expect(getArgumentValues(find, field('{ find(a: true) }'))).toEqual({ a: 7, b: [5, 6] });
});

test('reports invalid external defaults as schema diagnostics', () => {
  for (const x of [
    { type: GraphQLInt, default: { value: 'bad' } },
    { type: new GraphQLNonNull(GraphQLInt), default: { value: undefined } },
  ]) {
    const query = queryWithFind({ type: GraphQLInt, args: { x } });
    const schema = new GraphQLSchema({ query });
    expect(validateSchema(schema)).toMatchObject([{ message: expect.stringContaining('x') }]);
    expect(() => getArgumentValues(query.getFields().find, field('{ find }'))).toThrow();
  }
});

test('reads replacements on SDL arguments and directives before and after lazy access', () => {
  const schema = buildSchema(
    'directive @tag(x: Int = 1) on FIELD type Query { find(x: Int = 1): Int }',
  );
  const find = schema.getQueryType()!.getFields().find;
  const tag = schema.getDirective('tag')!;
  const node = field('{ find @tag }');
  find.resolve = (_, args) => args.x;
  expect(getDirectiveValues(tag, node)).toEqual({ x: 1 });
  for (const arg of [find.args[0], tag.args[0]]) arg.default = { value: 2 };
  expect(getArgumentValues(find, node)).toEqual({ x: 2 });
  expect(getDirectiveValues(tag, node)).toEqual({ x: 2 });
  const document = parse('{ find @tag }');
  expect(executeSync({ schema, document })).toEqual({ data: { find: 2 } });
  find.args[0].default = { literal: parseConstValue('3') };
  expect(getArgumentValues(find, node)).toEqual({ x: 3 });
  expect(executeSync({ schema, document })).toEqual({ data: { find: 3 } });
  expect(printSchema(schema)).toContain('find(x: Int = 3)');
  const extended = extendSchema(schema, parse('extend type Query { other: Int }'));
  expect(extended.getQueryType()!.getFields().find.args[0].default).toEqual(find.args[0].default);
  expect(extended.getDirective('tag')!.args[0].default).toEqual({ value: 2 });
  find.args[0].default = undefined;
  expect(getArgumentValues(find, node)).toEqual({ x: 1 });
  find.args[0].defaultValue = undefined;
  expect(getArgumentValues(find, node)).toEqual({});
  expect(executeSync({ schema, document })).toEqual({ data: { find: null } });
  expect(printSchema(schema)).toContain('find(x: Int): Int');
});

test('prepares single-use defaults assigned after argument construction once', () => {
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type: new GraphQLList(GraphQLInt) } },
    resolve: (_, args) => JSON.stringify(args.x),
  });
  const find = query.getFields().find;
  const schema = new GraphQLSchema({ query });
  find.args[0].default = { value: [1, 2].values() };
  const node = field('{ find }');
  for (let i = 0; i < 2; i++) expect(getArgumentValues(find, node)).toEqual({ x: [1, 2] });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: '[1,2]' } });
});

test('reports projection and scalar errors together with full coordinates on every validation', () => {
  const scalar = new GraphQLScalarType({ name: 'Rejected', coerceInputValue: () => undefined });
  const query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      a: { type: GraphQLInt, args: { x: { type: GraphQLInt, default: { value: 'bad' } } } },
      b: { type: GraphQLInt, args: { x: { type: scalar, default: { value: 'bad' } } } },
    },
  });
  const schema = new GraphQLSchema({ query });
  for (let i = 0; i < 2; i++) {
    const errors = validateSchema(schema);
    expect(errors).toHaveLength(2);
    for (const coordinate of ['Query.a(x:)', 'Query.b(x:)']) {
      expect(errors.some(error => error.message.includes(coordinate))).toBe(true);
    }
  }
  expect(() => printSchema(schema)).toThrow();
});

test('invalidates successful scalar checks even when reprojecting another default fails', () => {
  const schema = buildSchema('scalar Token type Query { find(x: Int, y: Token): Int }');
  const [x, y] = schema.getQueryType()!.getFields().find.args;
  const scalar = schema.getType('Token') as GraphQLScalarType;
  scalar.coerceInputValue = value => (value === 'bad' ? undefined : value);
  expect(validateSchema(schema)).toEqual([]);
  x.default = y.default = { value: 'bad' };
  const errors = validateSchema(schema);
  expect(errors).toHaveLength(2);
  expect(errors.some(error => error.message.includes('Query.find(y:)'))).toBe(true);
  x.default = { value: 1 };
  expect(validateSchema(schema)).toHaveLength(1);
  y.default = { value: 'ok' };
  expect(validateSchema(schema)).toEqual([]);
});

test('standalone default failures have public error types, coordinates and causes', () => {
  const args = { x: { type: GraphQLInt, default: { value: 'bad' } } };
  const query = queryWithFind({ type: GraphQLInt, args });
  const tag = tagWithArgs(args);
  const node = field('{ find @tag }');
  const readers = {
    'Query.find(x:)': () => getArgumentValues(query.getFields().find, node),
    '@tag(x:)': () => getDirectiveValues(tag, node),
  };
  for (const [coordinate, read] of Object.entries(readers)) {
    expect(read).toThrow(GraphQLError);
    expect(read).toThrow(
      expect.objectContaining({
        message: expect.stringContaining(coordinate),
        originalError: expect.any(TypeError),
      }),
    );
  }
});

test('preserves internal composite identity without injecting defaults or remapping enums', () => {
  const input = new GraphQLInputObjectType({
    name: 'Settings',
    fields: {
      color: { type: shade },
      n: { type: GraphQLInt, defaultValue: 2 },
    },
  });
  const original = Object.freeze({ color: 7 });
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type: input, defaultValue: original } },
    resolve: (_, { x }) => (x === original ? 'same' : JSON.stringify(x)),
  });
  const schema = new GraphQLSchema({ query });
  const document = parse('{ find other: find(x: {color: DARK}) }');
  expect(executeSync({ schema, document })).toEqual({
    data: { find: 'same', other: '{"color":7,"n":2}' },
  });
  expect(printSchema(schema)).toContain('x: Settings = {color: DARK}');
});

test('keeps a lazy SDL default ahead of an independently written legacy value', () => {
  const schema = buildSchema(
    'directive @tag(x: Int = 1) on FIELD type Query { find(x: Int = 1): Int }',
  );
  const find = schema.getQueryType()!.getFields().find;
  const tag = schema.getDirective('tag')!;
  const node = field('{ find @tag }');
  find.resolve = (_, args) => args.x;
  for (const site of [find, tag]) site.args[0].defaultValue = 3;
  expect(getArgumentValues(find, node)).toEqual({ x: 1 });
  expect(getDirectiveValues(tag, node)).toEqual({ x: 1 });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: 1 } });
  for (const site of [find, tag]) site.args[0].default = undefined;
  expect(getArgumentValues(find, node)).toEqual({ x: 3 });
  expect(getDirectiveValues(tag, node)).toEqual({ x: 3 });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: 3 } });
});

test('refreshes the input plan when an SDL default becomes an internal object', () => {
  const schema = buildSchema('input Box { n: Int = 2 } type Query { find(x: Box = {}): Boolean }');
  const find = schema.getQueryType()!.getFields().find;
  const original = {};
  find.resolve = (_, args) => args.x === original;
  const document = parse('{ find }');
  expect(executeSync({ schema, document })).toEqual({ data: { find: false } });
  find.args[0].default = undefined;
  find.args[0].defaultValue = original;
  expect(getArgumentValues(find, field('{ find }')).x).toBe(original);
  expect(executeSync({ schema, document })).toEqual({ data: { find: true } });
  expect(original).toEqual({});
});

test('passes through a null result from a required custom scalar default only on omission', () => {
  const scalar = new GraphQLScalarType({
    name: 'Token',
    coerceInputValue: () => null,
    coerceInputLiteral: () => null,
  });
  const query = queryWithFind({
    type: GraphQLBoolean,
    args: { x: { type: new GraphQLNonNull(scalar), default: { value: 'a' } } },
    resolve: (_, args) => args.x === null,
  });
  const schema = new GraphQLSchema({ query });
  expect(validateSchema(schema)).toEqual([]);
  expect(getArgumentValues(query.getFields().find, field('{ find }'))).toEqual({ x: null });
  expect(executeSync({ schema, document: parse('{ find }') })).toEqual({ data: { find: true } });
  expect(executeSync({ schema, document: parse('{ find(x: "a") }') }).errors).toHaveLength(1);
});

test('uses the refreshed default on the first variable read after an input field edit', () => {
  const schema = buildSchema(
    'input Leaf { n: Int = 2 } input Box { leaf: Leaf = {} } type Query { find(x: Box): Boolean }',
  );
  const op = parse('query($x: Box) { find(x: $x) }').definitions[0] as OperationDefinitionNode;
  const read = () =>
    (
      getVariableValues(schema, op.variableDefinitions!, { x: {} }).variableValues!.coerced.x as {
        leaf: unknown;
      }
    ).leaf;
  expect(read()).toEqual({ n: 2 });
  const leaf = (schema.getType('Box') as GraphQLInputObjectType).getFields().leaf;
  const original = Object.freeze({});
  leaf.default = undefined;
  leaf.defaultValue = original;
  expect(read()).toBe(original);
  expect(read()).toBe(original);
});

test('preserves a cleared SDL scalar default as legacy through schema reconstruction', () => {
  const schema = buildSchema('scalar Token type Query { find(x: Token = "a"): String }');
  const scalar = schema.getType('Token') as GraphQLScalarType;
  scalar.coerceInputLiteral = node =>
    'lit:' + (node.kind === 'StringValue' ? node.value : 'invalid');
  scalar.coerceOutputValue = value => 'out:' + value;
  const find = schema.getQueryType()!.getFields().find;
  find.resolve = (_, args) => args.x;
  find.args[0].default = undefined;
  const view = extendSchema(schema, parse('extend type Query { extra: Int }'));
  for (const next of [view, lexicographicSortSchema(view), new GraphQLSchema(view.toConfig())]) {
    const arg = next.getQueryType()!.getFields().find.args[0];
    expect(arg.default).toBeUndefined();
    expect(arg.defaultValue).toBe('lit:a');
    expect(executeSync({ schema: next, document: parse('{find}') })).toEqual({
      data: { find: 'lit:a' },
    });
  }
});

test('keeps SDL occurrence ownership when extending after a shadowed legacy write', () => {
  const schema = buildSchema('scalar Token type Query { find(x: Token = true): Int }');
  const scalar = schema.getType('Token') as GraphQLScalarType;
  let calls = 0;
  scalar.coerceInputLiteral = () => ++calls;
  const find = schema.getQueryType()!.getFields().find;
  find.resolve = (_, args) => args.x;
  find.args[0].defaultValue = 99;
  const view = extendSchema(schema, parse('extend type Query { extra: Int }'));
  const next = view.getQueryType()!.getFields().find;
  for (let i = 0; i < 2; i++) expect(getArgumentValues(next, field('{find}'))).toEqual({ x: 1 });
  expect(executeSync({ schema: view, document: parse('{find}') })).toEqual({ data: { find: 1 } });
  expect(calls).toBe(2);
  expect(next.args[0].defaultValue).toBe(99);
});

test('copies a replaced SDL default independently of its original lazy fallback', () => {
  const schema = buildSchema('scalar Token type Query { find(x: Token = "old"): String }');
  const scalar = schema.getType('Token') as GraphQLScalarType;
  const read = (scalar.coerceInputLiteral = vi.fn(() => 'original'));
  const find = schema.getQueryType()!.getFields().find;
  find.args[0].default = { value: 'new' };
  const view = extendSchema(schema, parse('extend type Query { extra: Int }'));
  const next = view.getQueryType()!.getFields().find;
  expect(read).not.toHaveBeenCalled();
  expect(getArgumentValues(next, field('{find}')).x).toBe('new');
  expect(next.args[0].defaultValue).toBe('original');
  next.args[0].default = undefined;
  expect(getArgumentValues(next, field('{find}')).x).toBe('original');
});

test('retains a programmatic literal and independent legacy fallback through extension', () => {
  const query = queryWithFind({
    type: GraphQLInt,
    args: {
      x: { type: GraphQLInt, default: { literal: parseConstValue('7') }, defaultValue: 99 },
    },
  });
  const schema = extendSchema(
    new GraphQLSchema({ query }),
    parse('extend type Query { extra: Int }'),
  );
  const find = schema.getQueryType()!.getFields().find;
  expect(find.args[0].defaultValue).toBe(99);
  expect(getArgumentValues(find, field('{find}')).x).toBe(7);
  find.args[0].default = undefined;
  expect(getArgumentValues(find, field('{find}')).x).toBe(99);
});

function nestedLiteral(depth: number, literal: ConstValueNode) {
  for (let i = 0; i < depth; i++) {
    literal = {
      kind: 'ObjectValue',
      fields: [{ kind: 'ObjectField', name: { kind: 'Name', value: 'child' }, value: literal }],
    };
  }
  return literal;
}

function nestedValue(depth: number, value: unknown) {
  for (let i = 0; i < depth; i++) value = { child: value };
  return value;
}

function descend(depth: number, value: any) {
  for (let i = 0; i < depth; i++) value = value.child;
  return value;
}

test.each(['literal', 'value'])('walks deep %s defaults without recursive object calls', form => {
  const box: GraphQLInputObjectType = new GraphQLInputObjectType({
    name: 'Box',
    fields: () => ({ child: { type: box }, n: { type: GraphQLInt } }),
  });
  const fallback =
    form === 'literal'
      ? { literal: nestedLiteral(2048, parseConstValue('{n:7}')) }
      : { value: nestedValue(2048, { n: 7 }) };
  const leaf = (input: unknown) => descend(2048, input).n;
  const query = queryWithFind({
    type: GraphQLInt,
    args: { x: { type: box, default: fallback } },
    resolve: (_, args) => leaf(args.x),
  });
  const schema = new GraphQLSchema({ query });
  expect(validateSchema(schema)).toEqual([]);
  expect(leaf(getArgumentValues(query.getFields().find, field('{find}')).x)).toBe(7);
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 7 } });
});

test('keeps a deep opaque literal intact for the custom scalar hook', () => {
  const literal = nestedLiteral(2048, parseConstValue('7'));
  const token = new GraphQLScalarType({
    name: 'Token',
    coerceInputLiteral: node => (node === literal ? 7 : undefined),
  });
  const query = queryWithFind({
    type: GraphQLInt,
    args: { x: { type: token, default: { literal } } },
    resolve: (_, args) => args.x,
  });
  const schema = new GraphQLSchema({ query });
  expect(validateSchema(schema)).toEqual([]);
  expect(getArgumentValues(query.getFields().find, field('{find}')).x).toBe(7);
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 7 } });
});

test('walks omitted input field defaults on the same stack as supplied children', () => {
  let box = new GraphQLInputObjectType({
    name: 'Leaf',
    fields: { n: { type: GraphQLInt, default: { value: 7 } } },
  });
  for (let i = 0; i < 2048; i++)
    box = new GraphQLInputObjectType({
      name: 'Box' + i,
      fields: { child: { type: box, default: { value: {} } } },
    });
  const tag = tagWithArgs({ x: { type: box, default: { value: {} } } });
  const item = getDirectiveValues(tag, field('{ find @tag }'))!.x;
  expect(descend(2048, item).n).toBe(7);
});

test.each(['literal', 'external', 'printer'])(
  'walks deep scalar %s projections through fallback hooks',
  mode => {
    const literal = nestedLiteral(8192, parseConstValue('7'));
    const token = new GraphQLScalarType({
      name: 'Token',
      coerceInputValue(raw) {
        return mode === 'printer' ? raw : descend(8192, raw);
      },
      ...(mode === 'printer' && { valueToLiteral: () => literal }),
    });
    const args = {
      x: {
        type: token,
        default:
          mode === 'literal'
            ? { literal }
            : { value: mode === 'external' ? nestedValue(8192, 7) : 7 },
      },
    };
    const query = queryWithFind({ type: GraphQLInt, args, resolve: (_, args) => args.x });
    const tag = tagWithArgs(args);
    const schema = new GraphQLSchema({ query, directives: [tag] });
    expect(validateSchema(schema)).toEqual([]);
    const node = field('{find @tag}');
    expect(getArgumentValues(query.getFields().find, node).x).toBe(7);
    expect(getDirectiveValues(tag, node)!.x).toBe(7);
    expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 7 } });
    const text = introspectedDefault(schema);
    expect(text.split('child').length).toBe(8193);
    expect(printSchema(schema)).toContain(text);
  },
);

test('omits undefined unknown input fields while rejecting supplied unknowns', () => {
  const type = new GraphQLInputObjectType({
    name: 'Box',
    fields: { n: { type: GraphQLInt, defaultValue: 2 } },
  });
  const tag = tagWithArgs({ x: { type, default: { value: { unknown: undefined } } } });
  const node = field('{find @tag}');
  expect(getDirectiveValues(tag, node)).toEqual({ x: { n: 2 } });
  tag.args[0].default = { value: { unknown: null } };
  expect(() => getDirectiveValues(tag, node)).toThrow(GraphQLError);
});

test('prints null positions and iterables in external scalar defaults without changing runtime input', () => {
  const type = new GraphQLScalarType({ name: 'Token', coerceInputValue: value => value });
  const original = {
    a: [1, undefined, , Infinity, NaN, 2],
    b: new Set([3, 4]),
    c: undefined,
    d: Object.assign([1, 2], {
      *[Symbol.iterator]() {
        yield 3;
      },
    }),
  };
  const query = queryWithFind({
    type: GraphQLBoolean,
    args: { x: { type, default: { value: original } } },
    resolve: (_, args) => args.x === original,
  });
  const schema = new GraphQLSchema({ query });
  const expected = '{a: [1, null, null, null, null, 2], b: [3, 4], d: [3]}';
  expect(printSchema(schema)).toContain(expected);
  expect(introspectedDefault(schema)).toBe(expected);
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: true } });
});

test('detects cycles across cleared SDL fallbacks and recovers after repair', () => {
  const schema = buildSchema(
    'input A { b: B = {} } input B { a: A } type Query { find(x: A = {}): Int }',
  );
  const b = (schema.getType('A') as GraphQLInputObjectType).getFields().b;
  const a = (schema.getType('B') as GraphQLInputObjectType).getFields().a;
  b.default = undefined;
  a.default = { literal: parseConstValue('{}') };
  const read = () => getArgumentValues(schema.getQueryType()!.getFields().find, field('{find}'));
  expect(read).toThrow(/cycle/);
  expect(validateSchema(schema)[0].cause).toMatchObject({
    message: expect.stringMatching(/cycle/),
  });
  a.default = undefined;
  expect(validateSchema(schema)).toEqual([]);
  expect(read().x).toEqual({ b: {} });
});

test.each([true, false])(
  'validates the current defaults after a scalar edit (repair %s)',
  repair => {
    const schema = buildSchema('scalar Token type Query { find(a: Int = 0, z: Token): Int }');
    const [a, z] = schema.getQueryType()!.getFields().find.args;
    let calls = 0;
    (schema.getType('Token') as GraphQLScalarType).coerceInputValue = () => {
      if (++calls === 1) a.default = { value: repair ? 2 : 'bad' };
      return 'ok';
    };
    a.default = { value: repair ? 'bad' : 1 };
    z.default = { value: 'trigger' };
    for (let i = 0; i < 2; i++) {
      expect(validateSchema(schema).map(error => error.message)).toEqual(
        repair ? [] : [expect.stringContaining('Query.find(a:)')],
      );
    }
  },
);

test('keeps valueFromAST legacy defaults independent of argument coercion', () => {
  const box = new GraphQLInputObjectType({
    name: 'Box',
    fields: {
      x: { type: GraphQLInt, default: { value: 2 } },
      y: { type: GraphQLInt, default: { literal: parseConstValue('3') } },
      z: { type: GraphQLInt, defaultValue: 4 },
    },
  });
  const type = new GraphQLList(box);
  const literal = parseConstValue('[{}]');
  const args = { x: { type } };
  const find = queryWithFind({ type: GraphQLInt, args }).getFields().find;
  expect(valueFromAST(literal, type)).toEqual([{ z: 4 }]);
  expect(getArgumentValues(find, field('{ find(x: [{}]) }')).x).toEqual([{ x: 2, y: 3, z: 4 }]);
  box.getFields().x.default = { value: 'invalid' };
  expect(valueFromAST(literal, type)).toEqual([{ z: 4 }]);
});

test('defers invalid assumed-valid defaults to the field that consumes them', () => {
  const query = new GraphQLObjectType({
    name: 'Query',
    fields: {
      ok: { type: GraphQLInt, resolve: () => 1 },
      bad: {
        type: GraphQLInt,
        args: { x: { type: GraphQLInt, default: { value: 'bad' } } },
        resolve: (_, { x }) => x,
      },
    },
  });
  const schema = new GraphQLSchema({ query, assumeValid: true });
  const run = (source: string) => executeSync({ schema, document: parse(source) });
  expect(run('{ok}')).toEqual({ data: { ok: 1 } });
  expect(run('{ok bad(x:2)}')).toEqual({ data: { ok: 1, bad: 2 } });
  const result = run('{ok bad}');
  expect(result.data).toEqual({ ok: 1, bad: null });
  expect(result.errors?.map(error => error.path)).toEqual([['bad']]);
});

test('validates a cleared SDL composite without replaying its scalar hook', () => {
  const schema = buildSchema(
    'scalar Token input Box { t: Token } type Query { find(x: Box = {t:"ok"}): String }',
  );
  const token = schema.getType('Token') as GraphQLScalarType;
  const find = schema.getQueryType()!.getFields().find;
  find.resolve = (_, { x }) => x.t;
  token.coerceInputLiteral = () => 'internal';
  const original = getArgumentValues(find, field('{find}')).x;
  find.args[0].default = undefined;
  expect(find.args[0].defaultValue).toBe(original);
  token.coerceInputLiteral = vi.fn(() => undefined);
  expect(validateSchema(schema)).toEqual([]);
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({
    data: { find: 'internal' },
  });
  expect(token.coerceInputLiteral).not.toHaveBeenCalled();
});

test.each(['SDL', 'document'])('preserves assumeValid across %s builds and copies', route => {
  const text = 'scalar Token type Query { ok: Int bad(x: Token = "bad"): Int }';
  const base =
    route === 'SDL'
      ? buildSchema(text, { assumeValid: true })
      : buildASTSchema(parse(text), { assumeValid: true });
  (base.getType('Token') as GraphQLScalarType).coerceInputLiteral = () => undefined;
  const extension = parse('extend type Query { extra: Int }');
  for (const schema of [
    base,
    lexicographicSortSchema(base),
    extendSchema(base, extension, { assumeValid: true }),
  ]) {
    expect(schema.toConfig().assumeValid).toBe(true);
    expect(executeSync({ schema, document: parse('{ok}'), rootValue: { ok: 1 } })).toEqual({
      data: { ok: 1 },
    });
    expect(executeSync({ schema, document: parse('{bad}') }).errors?.[0].path).toEqual(['bad']);
  }
  expect(validateSchema(extendSchema(base, extension))[0].message).toContain('Query.bad(x:)');
});

test.each(['legacy', 'external'])('binds %s scalar printers to the owning schema copy', form => {
  const token = new GraphQLScalarType({
    name: 'Token',
    valueToLiteral: value => parseConstValue('"original:' + value + '"'),
    coerceOutputValue: value => 'original:' + value,
  });
  const box = new GraphQLInputObjectType({ name: 'Box', fields: { t: { type: token } } });
  const type = new GraphQLList(box);
  const value = [{ t: 'x' }];
  const x =
    form === 'legacy'
      ? { type, defaultValue: value }
      : { type, default: { value: value.values() } };
  const query = queryWithFind({ type: GraphQLString, args: { x }, resolve: (_, { x }) => x[0].t });
  const base = new GraphQLSchema({ query });
  const sorted = lexicographicSortSchema(base);
  const extended = extendSchema(sorted, parse('extend type Query { extra: Int }'));
  const schemas = { base, sorted, extended };
  for (const [name, schema] of Object.entries(schemas)) {
    const scalar = schema.getType('Token') as GraphQLScalarType;
    scalar.valueToLiteral = value => parseConstValue('"' + name + ':' + value + '"');
    scalar.coerceOutputValue = value => name + ':' + value;
  }
  for (const [name, schema] of Object.entries(schemas)) {
    const text = '[{t: "' + name + ':x"}]';
    expect(printSchema(schema)).toContain(text);
    expect(introspectedDefault(schema)).toBe(text);
    expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 'x' } });
  }
});

test('reports deferred projection errors once after extension and accepts a repair', () => {
  const query = queryWithFind({
    type: GraphQLString,
    args: {
      x: { type: GraphQLString, default: { value: {} } },
      y: { type: GraphQLInt, default: { value: 'bad' } },
    },
    resolve: (_, { x, y }) => x + y,
  });
  const base = new GraphQLSchema({ query, assumeValid: true });
  const sorted = lexicographicSortSchema(base);
  expect(() =>
    getArgumentValues(sorted.getQueryType()!.getFields().find, field('{find(y:1)}')),
  ).toThrow(/find\(x:/);
  const schema = extendSchema(sorted, parse('extend type Query { extra: Int }'));
  for (let i = 0; i < 2; i++) {
    expect(validateSchema(schema).map(error => error.message)).toEqual([
      expect.stringContaining('Query.find(x:)'),
      expect.stringContaining('Query.find(y:)'),
    ]);
  }
  const [x, y] = schema.getQueryType()!.getFields().find.args;
  x.default = { value: 'ok' };
  y.default = { value: 2 };
  expect(validateSchema(schema)).toEqual([]);
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 'ok2' } });
});

test('reads a deep chain of cleared SDL defaults on the same traversal stack', () => {
  const depth = 2048;
  const inputs = Array.from(
    { length: depth },
    (_, i) => 'input Box' + (i + 1) + ' {child: Box' + i + ' = {}}',
  );
  const schema = buildSchema(
    'input Box0 { n: Int = 7 }' + inputs.join(' ') + 'type Query {find(x:Box' + depth + '={}):Int}',
  );
  for (let i = 1; i <= depth; i++)
    (schema.getType('Box' + i) as GraphQLInputObjectType).getFields().child.default = undefined;
  const item = getArgumentValues(schema.getQueryType()!.getFields().find, field('{find}')).x;
  expect(descend(depth, item).n).toBe(7);
});

test('retries an invalid iterator default when an extension adds its missing enum name', () => {
  const color = new GraphQLEnumType({ name: 'Color', values: { RED: { value: 7 } } });
  const x = { type: new GraphQLList(color), default: { value: ['BLUE', 'RED'].values() } };
  const query = queryWithFind({
    type: GraphQLString,
    args: { x },
    resolve: (_, args) => JSON.stringify(args.x),
  });
  const base = new GraphQLSchema({ query, assumeValid: true });
  const read = (schema: GraphQLSchema) =>
    getArgumentValues(schema.getQueryType()!.getFields().find, field('{find}')).x;
  expect(() => read(base)).toThrow(GraphQLError);
  for (const assumeValid of [false, true]) {
    const schema = extendSchema(base, parse('extend enum Color { BLUE }'), { assumeValid });
    expect(validateSchema(schema)).toEqual([]);
    expect(read(schema)).toEqual(['BLUE', 7]);
    expect(executeSync({ schema, document: parse('{find}') })).toEqual({
      data: { find: '["BLUE",7]' },
    });
  }
  expect(() => read(base)).toThrow(GraphQLError);
});

test('keeps separate iterator occurrences through rejection, repair and replay', () => {
  let calls = 0;
  const shared = {
    *[Symbol.iterator]() {
      yield ++calls;
    },
  };
  const list = new GraphQLList(GraphQLInt);
  const color = new GraphQLEnumType({ name: 'Color', values: { RED: { value: 7 } } });
  const box = new GraphQLInputObjectType({
    name: 'Box',
    fields: { a: { type: list }, b: { type: list }, color: { type: color } },
  });
  const query = queryWithFind({
    type: GraphQLString,
    args: { x: { type: box, default: { value: { a: shared, b: shared, color: 'BLUE' } } } },
    resolve: (_, { x }) => JSON.stringify(x),
  });
  const base = new GraphQLSchema({ query, assumeValid: true });
  const read = (schema: GraphQLSchema) =>
    getArgumentValues(schema.getQueryType()!.getFields().find, field('{find}')).x;
  expect(() => read(base)).toThrow(GraphQLError);
  expect(calls).toBe(2);
  const schema = extendSchema(base, parse('extend enum Color { BLUE }'));
  const expected = { a: [1], b: [2], color: 'BLUE' };
  expect(read(schema)).toEqual(expected);
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({
    data: { find: JSON.stringify(expected) },
  });
  expect(calls).toBe(2);
});

test.each(['print', 'sort', 'extend', 'execute', 'validate'])(
  'accepts a repair during the first %s projection',
  first => {
    const schema = buildSchema(
      'input Box { a: Int = 1 z: [Int] } type Query { find(x: Box = {}): Int }',
    );
    const { a, z } = (schema.getType('Box') as GraphQLInputObjectType).getFields();
    schema.getQueryType()!.getFields().find.resolve = (_, { x }) => x.a;
    let calls = 0;
    a.default = { value: 'wrong' };
    z.default = {
      value: {
        *[Symbol.iterator]() {
          calls++;
          a.default = { value: 2 };
          yield 5;
        },
      },
    };
    if (first === 'validate') expect(validateSchema(schema)).toEqual([]);
    if (first === 'print') expect(printSchema(schema)).toContain('a: Int = 2');
    const copy =
      first === 'sort'
        ? lexicographicSortSchema(schema)
        : first === 'extend'
          ? extendSchema(schema, parse('extend type Query { more: Int }'))
          : schema;
    expect(executeSync({ schema: copy, document: parse('{find}') })).toEqual({ data: { find: 2 } });
    expect(calls).toBe(1);
  },
);

test.each(['value', 'literal'])(
  'shares the coerced %s composite across omitted reads and resolver calls',
  form => {
    const inner = new GraphQLInputObjectType({
      name: 'Inner',
      fields: { n: { type: GraphQLInt } },
    });
    const type = new GraphQLList(inner);
    const x = {
      type,
      default: form === 'value' ? { value: [{ n: 1 }] } : { literal: parseConstValue('[{n:1}]') },
    };
    const received: unknown[] = [];
    const query = queryWithFind({
      type: GraphQLInt,
      args: { x },
      resolve: (_, args) => {
        received.push(args.x);
        return 1;
      },
    });
    const schema = new GraphQLSchema({ query });
    const find = query.getFields().find;
    const read = () => getArgumentValues(find, field('{find}')).x;
    const run = () => executeSync({ schema, document: parse('{find}') });
    if (form === 'literal') run();
    const first = read();
    expect(first).toEqual([{ n: 1 }]);
    run();
    expect(read()).toBe(first);
    expect(received.length).toBe(form === 'literal' ? 2 : 1);
    for (const item of received) expect(item).toBe(first);
    const tag = tagWithArgs({ x });
    const node = field('{find @tag}');
    const other = getDirectiveValues(tag, node)!.x;
    expect(getDirectiveValues(tag, node)!.x).toBe(other);
    expect(other).not.toBe(first);
  },
);

test('does not re-read a previously exposed object when checking a composite default', () => {
  const box = new GraphQLInputObjectType({ name: 'Box', fields: { n: { type: GraphQLInt } } });
  let first: unknown;
  const query = queryWithFind({
    type: GraphQLBoolean,
    args: { x: { type: box, default: { value: { n: 1 } } } },
    resolve: (_, args) => args.x === first,
  });
  const read = () => getArgumentValues(query.getFields().find, field('{find}')).x;
  first = read();
  if (!Object.isFrozen(first))
    Object.defineProperty(first, 'n', {
      get() {
        throw new Error('reread');
      },
    });
  expect(read()).toBe(first);
  expect(executeSync({ schema: new GraphQLSchema({ query }), document: parse('{find}') })).toEqual({
    data: { find: true },
  });
});

test.each(['index', 'throw', 'lookup'])(
  'replays a failed list default after a sibling edit (%s)',
  mode => {
    const schema = buildSchema('type Query { find(x: [Int], y: Int): Int }');
    const field = schema.getQueryType()!.getFields().find;
    const [x, y] = field.args;
    let calls = 0;
    const visit = () => {
      if (++calls > 1) return 7;
      y.default = { value: 5 };
      if (mode !== 'index') throw new Error('iterator failed');
      return 'bad';
    };
    const value =
      mode === 'index'
        ? Object.defineProperty([0], 0, { get: visit })
        : mode === 'throw'
          ? (function* () {
              yield 1;
              yield visit();
            })()
          : {
              get [Symbol.iterator]() {
                visit();
                return function* () {
                  yield 7;
                };
              },
            };
    x.default = { value };
    for (let i = 0; i < 2; i++) {
      expect(validateSchema(schema).map(error => error.message)).toEqual([
        expect.stringContaining('Query.find(x:)'),
      ]);
      expect(calls).toBe(1);
    }
    x.default = { value: [2] };
    field.resolve = (_, { x, y }) => x[0] + y;
    expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 7 } });
  },
);

test('does not traverse the first parent’s exposed nested default at the next parent', () => {
  const inner = new GraphQLInputObjectType({ name: 'Inner', fields: { n: { type: GraphQLInt } } });
  const outer = new GraphQLInputObjectType({ name: 'Outer', fields: { inner: { type: inner } } });
  let seen: unknown;
  const host = new GraphQLObjectType({
    name: 'Host',
    fields: {
      f: {
        type: GraphQLBoolean,
        args: { x: { type: outer, default: { value: { inner: { n: 1 } } } } },
        resolve(_, { x }) {
          if (!seen) {
            seen = x;
            if (!Object.isFrozen(x))
              Object.defineProperty(x, 'inner', {
                get() {
                  throw new Error('read exposed default');
                },
              });
          }
          return x === seen;
        },
      },
    },
  });
  const query = queryWithFind({ type: new GraphQLList(host), resolve: () => [{}, {}] });
  const schema = new GraphQLSchema({ query, types: [new GraphQLScalarType({ name: 'Extra' })] });
  expect(executeSync({ schema, document: parse('{find{f}}') })).toEqual({
    data: { find: [{ f: true }, { f: true }] },
  });
});

test.each([GraphQLInt, GraphQLFloat])(
  'converts exact bigint defaults for %s and rejects lossy input',
  type => {
    const value = type === GraphQLInt ? -2147483648n : 2n ** 60n;
    const invalid = type === GraphQLInt ? 2147483648n : value + 1n;
    const x = { type, default: { value } };
    const query = queryWithFind({ type, args: { x }, resolve: (_, args) => args.x });
    const schema = new GraphQLSchema({ query });
    expect(type.coerceInputValue(value)).toBe(Number(value));
    expect(getArgumentValues(query.getFields().find, field('{find}')).x).toBe(Number(value));
    expect(getDirectiveValues(tagWithArgs({ x }), field('{find @tag}'))!.x).toBe(Number(value));
    expect(executeSync({ schema, document: parse('{find}') })).toEqual({
      data: { find: Number(value) },
    });
    expect(() =>
      getDirectiveValues(
        tagWithArgs({ x: { type, default: { value: invalid } } }),
        field('{find @tag}'),
      ),
    ).toThrow(GraphQLError);
  },
);

test('reuses a stable public default across parents without walking the fields again', () => {
  const box = new GraphQLInputObjectType({ name: 'Box', fields: { n: { type: GraphQLInt } } });
  const reads = vi.spyOn(GraphQLInputObjectType.prototype, 'getFields');
  const seen: unknown[] = [];
  const visits: number[] = [];
  try {
    const host = new GraphQLObjectType({
      name: 'Host',
      fields: {
        f: {
          type: GraphQLInt,
          args: { x: { type: new GraphQLList(box), default: { value: [{ n: 7 }] } } },
          resolve(_, { x }) {
            visits.push(reads.mock.calls.length);
            seen.push(x);
            return x[0].n;
          },
        },
      },
    });
    const query = queryWithFind({ type: new GraphQLList(host), resolve: () => [{}, {}, {}] });
    const schema = new GraphQLSchema({ query });
    const document = parse('{find{f}}');
    for (let i = 0; i < 2; i++) {
      expect(executeSync({ schema, document })).toEqual({
        data: { find: [{ f: 7 }, { f: 7 }, { f: 7 }] },
      });
    }
    expect(visits[0]).toBeGreaterThan(0);
    expect(visits).toEqual(Array(6).fill(visits[0]));
    expect(new Set(seen).size).toBe(1);
  } finally {
    reads.mockRestore();
  }
});

test.each(['supplied', 'omitted', 'getter'])(
  'keeps a %s default dependency live across parents',
  mode => {
    const color = new GraphQLEnumType({ name: 'Color', values: { RED: {} } });
    const box = new GraphQLInputObjectType({
      name: 'Box',
      fields: {
        shade:
          mode === 'omitted'
            ? { type: color, default: { value: 'RED' } }
            : { type: mode === 'getter' ? GraphQLString : color },
      },
    });
    let changed = false;
    if (mode === 'getter')
      Object.defineProperty(box.getFields().shade, 'type', {
        get() {
          return changed ? color : GraphQLString;
        },
      });
    const host = new GraphQLObjectType({
      name: 'Host',
      fields: {
        f: {
          type: GraphQLString,
          args: {
            x: { type: box, default: { value: mode === 'omitted' ? {} : { shade: 'RED' } } },
          },
          resolve(_, { x }) {
            changed = true;
            color.getValue('RED')!.value = 'new';
            return x.shade;
          },
        },
      },
    });
    const schema = new GraphQLSchema({
      query: queryWithFind({ type: new GraphQLList(host), resolve: () => [{}, {}] }),
    });
    expect(executeSync({ schema, document: parse('{find{f}}') })).toEqual({
      data: { find: [{ f: 'RED' }, { f: 'new' }] },
    });
  },
);

test('keeps argument metadata private and lazy across writes and config copies', () => {
  let reads = 0;
  const x = {
    type: GraphQLInt,
    get default() {
      reads++;
      return { value: 1 };
    },
    defaultValue: 3,
  };
  const find = queryWithFind({ type: GraphQLInt, args: { x } }).getFields().find;
  const arg = find.args[0];
  expect(reads).toBe(0);
  expect(getArgumentValues(find, field('{find}')).x).toBe(1);
  expect(reads).toBe(1);
  arg.default = { value: 2 };
  arg.defaultValue = 4;
  expect(getArgumentValues(find, field('{find}')).x).toBe(2);
  const copy = { ...arg };
  expect(Object.getOwnPropertySymbols(copy)).toEqual([]);
  expect(copy.defaultValue).toBe(4);
  expect(reads).toBe(1);
});

test.each(['value', 'literal'])('uses the field map read during %s default coercion', form => {
  const box = new GraphQLInputObjectType({ name: 'Box', fields: { n: { type: GraphQLInt } } });
  const fields = box.getFields();
  const args = {
    x: {
      type: box,
      default: form === 'value' ? { value: { n: 3 } } : { literal: parseConstValue('{n:3}') },
    },
  };
  const query = queryWithFind({ type: GraphQLInt, args, resolve: (_, { x }) => x.n });
  const directive = tagWithArgs(args);
  const definition = query.getFields().find;
  const node = field('{find @tag}');
  let remaining = 1;
  box.getFields = () => {
    if (!remaining--) throw new Error('unexpected field map read');
    return fields;
  };
  const first = getArgumentValues(definition, node).x;
  expect(first).toEqual({ n: 3 });
  remaining = 1;
  expect(getArgumentValues(definition, node).x).toBe(first);
  remaining = 1;
  expect(getDirectiveValues(directive, node)?.x).toEqual({ n: 3 });
  remaining = 0;
  expect(() => getArgumentValues(definition, node)).toThrow('unexpected field map read');
  remaining = Infinity;
  const schema = new GraphQLSchema({ query });
  expect(validateSchema(schema)).toEqual([]);
  remaining = 1;
  expect(executeSync({ schema, document: parse('{find}') })).toEqual({ data: { find: 3 } });
});

test('preserves legacy enum values while explicitly supplied names follow the live mapping', () => {
  const original = { id: 1 };
  const color = new GraphQLEnumType({ name: 'Color', values: { RED: { value: original } } });
  const legacy = { type: new GraphQLNonNull(color), defaultValue: original };
  const box = new GraphQLInputObjectType({ name: 'Box', fields: { n: legacy } });
  const args = { x: legacy, b: { type: box, default: { value: {} } } };
  const seen: unknown[] = [];
  const query = queryWithFind({
    type: GraphQLInt,
    args,
    resolve(_, { x, b }) {
      seen.push(x, b.n);
      return x.id + b.n.id;
    },
  });
  const schema = new GraphQLSchema({ query });
  const document = parse('{find}');
  const read = () => getArgumentValues(query.getFields().find, field('{find}'));
  const first = read();
  expect(executeSync({ schema, document })).toEqual({ data: { find: 2 } });
  const replacement = { id: 2 };
  color.getValue('RED')!.value = replacement;
  expect(executeSync({ schema, document })).toEqual({ data: { find: 2 } });
  expect(read().b).toBe(first.b);
  expect(read().x).toBe(original);
  expect(seen.every(value => value === original)).toBe(true);
  expect(executeSync({ schema, document: parse('{find(x: RED, b:{n: RED})}') })).toEqual({
    data: { find: 4 },
  });
  expect(printSchema(schema)).toContain('x: Color! = RED');
});

test.each(['value', 'literal'])(
  'shares a nested SDL default inside a %s default across readers and revisions',
  form => {
    const schema = buildSchema(`
      input Inner { n: Int = 1 }
      input Outer { inner: Inner = {} }
      type Query { find(x: Outer): Int }
    `);
    const find = schema.getQueryType()!.getFields().find;
    find.args[0].default = form === 'value' ? { value: {} } : { literal: parseConstValue('{}') };
    const document = parse('{find}');
    type Outer = { inner: { n: number } };
    const read = () => getArgumentValues(find, field('{find}')).x as Outer;
    let received: Outer | undefined;
    find.resolve = (_, { x }) => {
      received = x;
      return x.inner.n;
    };
    const run = (n: number) => {
      expect(executeSync({ schema, document })).toEqual({ data: { find: n } });
      return received!;
    };
    const first = form === 'value' ? read() : run(1);
    expect(read()).toBe(first);
    expect(read().inner).toBe(first.inner);
    expect(run(1)).toBe(first);
    expect(run(1).inner).toBe(first.inner);
    const inner = schema.getType('Inner') as GraphQLInputObjectType;
    inner.getFields().n.default = { value: 2 };
    const next = read();
    expect(next.inner.n).toBe(2);
    expect(next).not.toBe(first);
    expect(next.inner).not.toBe(first.inner);
    expect(run(2)).toBe(next);
    expect(read()).toBe(next);
  },
);

test.each(['root', 'nested'])('honors a late %s field lookup override on warmed defaults', site => {
  const schema = buildSchema(`
    input Inner { n: Int }
    input Outer { child: Inner = {n:1} }
    type Query { find(x: ${site === 'root' ? 'Inner' : 'Outer'}): Int }
  `);
  const find = schema.getQueryType()!.getFields().find;
  find.args[0].default = { value: site === 'root' ? { n: 1 } : {} };
  find.resolve = (_, { x }) => (site === 'root' ? x : x.child).n;
  const inner = schema.getType('Inner') as GraphQLInputObjectType;
  const document = parse('{find}');
  const run = () => executeSync({ schema, document });
  expect(run().data?.find).toBe(1);
  const original = inner.getFields;
  inner.getFields = () => {
    throw new Error('changed field lookup');
  };
  expect(() => getArgumentValues(find, field('{find}'))).toThrow('changed field lookup');
  expect(run().errors?.[0].message).toContain('changed field lookup');
  inner.getFields = original;
  expect(run().data?.find).toBe(1);
});

test('a cleared SDL child shares its fallback across helpers, getter and execution after an edit', () => {
  const schema = buildSchema(`
    input Inner { n: Int = 1 }
    input Outer { child: Inner = {}, spare: Int }
    type Query { find(x: Outer): Int }
    directive @tag(x: Outer) on FIELD
  `);
  const find = schema.getQueryType()!.getFields().find;
  const tag = schema.getDirective('tag')!;
  const fields = (schema.getType('Outer') as GraphQLInputObjectType).getFields();
  find.args[0].default = { value: {} };
  tag.args[0].default = { value: {} };
  const node = field('{find @tag}');
  const read = () => (getArgumentValues(find, node).x as { child: unknown }).child;
  const original = read();
  fields.child.default = undefined;
  let received: unknown;
  find.resolve = (_, { x }) => {
    received = x.child;
    return x.child.n;
  };
  for (const spare of [false, true]) {
    if (spare) fields.spare.default = { value: 3 };
    expect(read()).toBe(original);
    expect(fields.child.defaultValue).toBe(original);
    expect((getDirectiveValues(tag, node)!.x as { child: unknown }).child).toBe(original);
    expect(executeSync({ schema, document: parse('{find}') }).data?.find).toBe(1);
    expect(received).toBe(original);
  }
});
