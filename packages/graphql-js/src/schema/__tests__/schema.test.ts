import { expect, test, vi } from 'vitest';
import { Kind as NativeKind } from '@gqqql/ast';
import { resolveFeatures } from '@gqqql/ast/internal';
import { parseSchema, parseSchemaExtension } from '@gqqql/schema-parser';
import {
  extendSchema as extendNativeSchema,
  rootType,
  schemaFromSDL,
  validateSchema as validateNativeSchema,
} from '@gqqql/schema';
import { fieldPolicyDeclarations, profileSchemaFromNativeTypes } from '@gqqql/schema/internal';
import { getIntrospectionQuery, graphqlSync } from '../../index';
import * as language from '../../language';
import { parse } from '../../language';
import {
  assertValidSchema,
  validateSchema,
  buildClientSchema,
  buildSchema,
  extendSchema,
  introspectionFromSchema,
  lexicographicSortSchema,
  getNamedType,
  GraphQLDirective,
  GraphQLSkipDirective,
  GraphQLSchema,
  toNativeSchema,
  GraphQLObjectType,
  GraphQLString,
  GraphQLInt,
  isScalarType,
  isEnumType,
  isInputObjectType,
  printSchema,
  wrapSchema,
} from '../index';

test('defers programmatic schema validation until explicit validation or request preparation', () => {
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({ name: 'Query', fields: { q: { type: GraphQLInt } } }),
    directives: [new GraphQLDirective({ name: 'broken', locations: undefined! })],
  });
  expect(toNativeSchema(schema).roots.query).toBe('Query');
  expect(() => validateSchema(schema)).toThrow(TypeError);
  expect(() => assertValidSchema(schema)).toThrow(TypeError);
  expect(() => graphqlSync({ schema, source: '{ q }' })).toThrow(TypeError);
});

test('rebuilds inherited field policies from declarations after default edits and sorting', () => {
  const fieldPolicies = { 'Search.find': { costWeight: 10 } };
  const original = schemaFromSDL(
    parseSchema(`
    interface Search { find(n: Int = 1): Int }
    type Query implements Search { find(n: Int = 1): Int }
  `),
    { fieldPolicies },
  );
  const wrapped = wrapSchema(original);
  wrapped.getQueryType()!.getFields().find.args[0].default = { value: 2 };
  expect(validateSchema(wrapped)).toEqual([]);
  for (const schema of [wrapped, lexicographicSortSchema(wrapped)]) {
    const native = toNativeSchema(schema);
    expect(fieldPolicyDeclarations(native)).toBe(fieldPolicies);
    expect(native.fieldPolicies?.['Query.find']).toEqual({ costWeight: 10 });
    expect(printSchema(schema)).toContain('find(n: Int = 2)');
  }
});

test('validates a wrapped foreign field without a type before executing a request', () => {
  const base = schemaFromSDL(parseSchema('type Query { q: Int }'));
  const query = rootType(base, 'query')!;
  const malformed = { ...query, fields: [{ ...query.fields[0], type: undefined! }] };
  const schema = wrapSchema({ ...base, types: new Map(base.types).set('Query', malformed) });
  expect(() => validateSchema(schema)).toThrow(TypeError);
  expect(() => graphqlSync({ schema, source: '{ q }' })).toThrow(TypeError);
});

test('keeps type views local to each schema across native round trips and extension', () => {
  const base = buildSchema('type Query { first: String }');
  const query = base.getType('Query');
  const extended = extendSchema(base, parse('extend type Query { second: String }'));
  const next = extended.getType('Query');
  expect(next).not.toBe(query);
  for (const [schema, root] of [
    [base, query],
    [extended, next],
  ] as const) {
    expect(wrapSchema(toNativeSchema(schema))).toBe(schema);
    expect(schema.getTypeMap().Query).toBe(root);
    expect(schema.getQueryType()).toBe(root);
  }
});

test('omits unannotated metadata and retains directive defaults after extension', () => {
  const base = buildSchema(`
    schema { query: Query }
    directive @tag(level: Int = 42) on FIELD_DEFINITION
    type Query { value: String }
  `);
  const schema = extendSchema(
    base,
    parse(`
    extend schema { mutation: Mutation }
    extend type Query { next: String }
    type Mutation { set: String }
  `),
  );
  const query = schema.getQueryType();
  const directive = schema.getDirective('tag');
  const extensions = query?.extensionASTNodes;
  expect(schema.astNode).toBeUndefined();
  expect(schema.extensionASTNodes).toEqual([]);
  expect(query?.astNode).toBeUndefined();
  expect(extensions).toEqual([]);
  expect(query?.extensionASTNodes).toBe(extensions);
  expect(directive?.astNode).toBeUndefined();
  expect(directive?.args[0]?.defaultValue).toBe(42);
});

test('introspection round-trips a recursive object through finite type references', () => {
  const schema = buildSchema('type Query { children: [Query!]! }');
  const result = introspectionFromSchema(schema);
  const query = result.__schema.types.find(type => type.name === 'Query');
  expect(query?.fields?.[0]?.type).toEqual({
    kind: 'NON_NULL',
    name: null,
    ofType: {
      kind: 'LIST',
      name: null,
      ofType: {
        kind: 'NON_NULL',
        name: null,
        ofType: { kind: 'OBJECT', name: 'Query', ofType: null },
      },
    },
  });
  const rebuilt = buildClientSchema(result);
  expect(String(rebuilt.getQueryType()?.getFields().children.type)).toBe('[Query!]!');
});

test('introspection options preserve selected properties and deprecated input visibility', () => {
  const schema = buildSchema(`
    "catalogue" schema { query: Query }
    directive @tag repeatable on FIELD_DEFINITION
    scalar Link @specifiedBy(url: "https://example.test/link")
    input Filter { current: Link, legacy: Link @deprecated }
    "root" type Query { links(filter: Filter, legacy: Link @deprecated): [Link!]! @tag }
  `);
  for (const enabled of [false, true]) {
    const { __schema: result } = introspectionFromSchema(schema, {
      descriptions: enabled,
      schemaDescription: !enabled,
      inputValueDeprecation: enabled,
      directiveDeprecation: !enabled,
      directiveIsRepeatable: enabled,
      oneOf: !enabled,
      specifiedByUrl: enabled,
    });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.keys(result)).toEqual([
      ...(enabled ? [] : ['description']),
      'queryType',
      'mutationType',
      'subscriptionType',
      'types',
      'directives',
    ]);
    if (!enabled) expect(result.description).toBe('catalogue');
    expect(result.queryType).toEqual({ name: 'Query' });
    expect(result.mutationType).toBeNull();
    const query = result.types.find(type => type.name === 'Query')!;
    const field = query.fields![0];
    expect(Object.keys(field)).toEqual([
      'name',
      ...(enabled ? ['description'] : []),
      'args',
      'type',
      'isDeprecated',
      'deprecationReason',
    ]);
    expect(Object.keys(field.type)).toEqual(['kind', 'name', 'ofType']);
    expect(field.type.name).toBeNull();
    const filter = result.types.find(type => type.name === 'Filter')!;
    expect(Object.hasOwn(filter, 'isOneOf')).toBe(!enabled);
    expect(filter.inputFields?.map(input => input.name)).toEqual(
      enabled ? ['current', 'legacy'] : ['current'],
    );
    expect(field.args?.map(arg => arg.name)).toEqual(enabled ? ['filter', 'legacy'] : ['filter']);
    expect(Object.hasOwn(field.args![0], 'isDeprecated')).toBe(enabled);
    const scalar = result.types.find(type => type.name === 'Link')!;
    expect(Object.hasOwn(scalar, 'specifiedByURL')).toBe(enabled);
    const directive = result.directives.find(directive => directive.name === 'tag')!;
    expect(Object.hasOwn(directive, 'isRepeatable')).toBe(enabled);
    expect(Object.hasOwn(directive, 'deprecationReason')).toBe(!enabled);
    expect(
      String(buildClientSchema({ __schema: result }).getQueryType()?.getFields().links.type),
    ).toBe('[Link!]!');
  }
});

test('exports the same values as executed introspection for every option combination', () => {
  const schema = buildSchema(`
    "catalogue" schema { query: Query }
    directive @tag(old: String @deprecated) repeatable on FIELD_DEFINITION
    scalar Link @specifiedBy(url: "https://example.test/link")
    enum State { CURRENT LEGACY @deprecated }
    input Choice @oneOf { link: Link state: State }
    interface Node { id: ID! }
    type User implements Node { id: ID! }
    union Result = User
    "root" type Query { search(q: Choice, state: State = CURRENT, old: String @deprecated): [Result!]! @deprecated }
  `);
  const keys = [
    'descriptions',
    'schemaDescription',
    'directiveIsRepeatable',
    'directiveDeprecation',
    'oneOf',
    'specifiedByUrl',
    'inputValueDeprecation',
  ] as const;
  for (let mask = 0; mask < 1 << keys.length; mask++) {
    const options = Object.fromEntries(keys.map((key, i) => [key, !!(mask & (1 << i))]));
    // NOTE(@kitten): Export includes ofType on named types and selects schema description independently.
    const source = getIntrospectionQuery(options)
      .replace('fragment FullType on __Type {', 'fragment FullType on __Type { ofType { name }')
      .replace(
        '__schema {',
        options.schemaDescription && !options.descriptions
          ? '__schema { description'
          : '__schema {',
      );
    const result = graphqlSync({ schema, source });
    expect(result.errors).toBeUndefined();
    // NOTE(@kitten): Execution returns null-prototype records.
    expect(introspectionFromSchema(schema, options)).toStrictEqual(structuredClone(result.data));
  }
});

function nativeMetadataSchema(source: string) {
  const input = parseSchema(source);
  const original = schemaFromSDL(input);
  const definitions = input.definitions;
  const types = definitions.flatMap(node =>
    node.kind === NativeKind.Schema || node.kind === NativeKind.DirectiveDefinition
      ? []
      : [original.types.get(node.name)!],
  );
  const native = profileSchemaFromNativeTypes(
    { roots: original.roots, description: original.description, types },
    resolveFeatures(),
  );
  const directives = definitions.filter(node => node.kind === NativeKind.DirectiveDefinition);
  return directives.length
    ? extendNativeSchema(native, { kind: NativeKind.SchemaDocument, definitions: directives })
    : native;
}

test('reads native cache-control directive literal kinds lazily without structural AST members', () => {
  const native = nativeMetadataSchema(`
    directive @cacheControl(maxAge: Int, scope: CacheControlScope, inheritMaxAge: Boolean) on OBJECT | FIELD_DEFINITION
    enum CacheControlScope { PUBLIC PRIVATE }
    input Filter { id: ID }
    type Query @cacheControl(maxAge: 60, scope: PUBLIC, inheritMaxAge: true) {
      value(filter: Filter): String @cacheControl(maxAge: 5, scope: PRIVATE, inheritMaxAge: false)
    }
  `);
  expect(validateNativeSchema(native)).toEqual([]);
  expect(Object.hasOwn(native, 'source')).toBe(false);
  expect(Object.hasOwn(native, 'document')).toBe(false);
  const conversion = vi.spyOn(language, 'fromNativeNode');
  try {
    const schema = wrapSchema(native);
    const query = schema.getQueryType()!,
      field = query.getFields().value;
    const scope = schema.getType('CacheControlScope'),
      filter = schema.getType('Filter');
    if (!isEnumType(scope) || !isInputObjectType(filter))
      throw new Error('Expected directive input views');
    scope.getValues();
    filter.getFields();
    schema.getTypeMap();
    schema.getDirectives();
    schema.getDirective('cacheControl')!.args;
    expect(conversion).not.toHaveBeenCalled();
    const typeNode = query.astNode!,
      fieldNode = field.astNode!;
    const values = (node: { readonly directives?: readonly language.DirectiveNode[] }) =>
      node.directives?.[0]?.arguments?.map(arg => [
        arg.name.value,
        arg.value.kind,
        'value' in arg.value ? arg.value.value : undefined,
      ]);
    expect(values(typeNode)).toEqual([
      ['maxAge', language.Kind.INT, '60'],
      ['scope', language.Kind.ENUM, 'PUBLIC'],
      ['inheritMaxAge', language.Kind.BOOLEAN, true],
    ]);
    expect(values(fieldNode)).toEqual([
      ['maxAge', language.Kind.INT, '5'],
      ['scope', language.Kind.ENUM, 'PRIVATE'],
      ['inheritMaxAge', language.Kind.BOOLEAN, false],
    ]);
    expect(conversion).toHaveBeenCalledTimes(3);
    expect(query.astNode).toBe(typeNode);
    expect(field.astNode).toBe(fieldNode);
    expect(Object.hasOwn(typeNode, 'fields')).toBe(false);
    expect(Object.hasOwn(typeNode, 'interfaces')).toBe(false);
    expect(language.print(fieldNode)).toContain('String');
    expect(Object.hasOwn(fieldNode, 'arguments')).toBe(false);
    expect(scope.astNode).toBeUndefined();
    expect(filter.astNode).toBeUndefined();
    expect(field.args[0].astNode).toBeUndefined();
    expect(schema.getDirective('cacheControl')!.astNode).toBeUndefined();
    expect(schema.astNode).toBeUndefined();
    expect(conversion).toHaveBeenCalledTimes(3);
    expect(Object.hasOwn(native, 'source')).toBe(false);
    expect(Object.hasOwn(native, 'document')).toBe(false);
    expect(printSchema(schema)).toContain(
      '@cacheControl(maxAge: 60, scope: PUBLIC, inheritMaxAge: true)',
    );
  } finally {
    conversion.mockRestore();
  }
});

test('keeps caller-provided metadata aliases without inspecting structural members', () => {
  const original = parse('type Query { value(n: Int): String }').definitions[0];
  if (original.kind !== language.Kind.OBJECT_TYPE_DEFINITION) throw new Error('Expected object');
  const start = new language.Token(language.TokenKind.NAME, 0, 5, 1, 1, 'Query');
  const end = new language.Token(language.TokenKind.EOF, 20, 20, 1, 21);
  const location = new language.Location(
    start,
    end,
    new language.Source('type Query { value: String }'),
  );
  const privateData = Symbol('metadata'),
    payload = { cacheControl: { maxAge: 60 } };
  const provided = {
    ...original,
    loc: location,
    [privateData]: payload,
    get fields(): never {
      throw new Error('Read structural AST fields');
    },
  };
  const query = new GraphQLObjectType({
    name: 'Query',
    fields: { value: { type: GraphQLString } },
    astNode: provided,
  });
  expect(query.astNode).toBe(provided);
  expect(query.astNode?.loc).toBe(location);
  expect(Object.getOwnPropertyDescriptor(query.astNode!, privateData)?.value).toBe(payload);
  expect(query.toConfig().astNode).toBe(provided);
  expect(Object.isFrozen(provided)).toBe(false);
  expect(validateNativeSchema(toNativeSchema(new GraphQLSchema({ query })))).toEqual([]);
});

test('reads extension headers without projecting SDL or adding source to a native schema', () => {
  const source =
    'directive @tag repeatable on OBJECT | FIELD_DEFINITION | DIRECTIVE_DEFINITION type Query @tag { x: Int }';
  const extension = parseSchemaExtension(`
    extend type Query @tag { y: Int @tag }
    extend directive @skip @tag
  `);
  for (const base of [nativeMetadataSchema(source), schemaFromSDL(parseSchema(source))]) {
    const native = extendNativeSchema(base, extension);
    const schema = wrapSchema(native);
    const query = schema.getQueryType()!;
    const directive = schema.getDirective('skip')!;
    const [site] = directive.extensionASTNodes;
    expect(site.kind).toBe(language.Kind.DIRECTIVE_EXTENSION);
    expect(site.name.value).toBe('skip');
    expect(directive.toConfig().extensionASTNodes[0]).toBe(site);
    for (const node of [
      query.astNode,
      query.extensionASTNodes[0],
      query.getFields().y.astNode,
      site,
    ]) {
      expect(node?.directives?.[0].name.value).toBe('tag');
    }
    for (const key of ['source', 'document']) {
      if (key in base) expect(Object.getOwnPropertyDescriptor(native, key)?.get).toBeDefined();
      else expect(key in native).toBe(false);
    }
  }
});

test('keeps specified scalar extensions local to their schema without losing coercion', () => {
  const sdl = 'directive @tag on SCALAR type Query { x: Int }';
  for (const base of [nativeMetadataSchema(sdl), schemaFromSDL(parseSchema(sdl))]) {
    const native = extendNativeSchema(base, parseSchemaExtension('extend scalar Int @tag'));
    const scalar = wrapSchema(native).getType('Int');
    if (!isScalarType(scalar)) throw new Error('Expected Int');
    expect(scalar.extensionASTNodes[0].kind).toBe(language.Kind.SCALAR_TYPE_EXTENSION);
    expect(scalar.extensionASTNodes[0].directives?.[0].name.value).toBe('tag');
    expect(scalar.coerceOutputValue(42)).toBe(42);
    expect(() => scalar.coerceOutputValue(1.5)).toThrow();
    expect(() => scalar.coerceInputValue('42')).toThrow();
    expect(wrapSchema(base).getType('Int')).toBe(GraphQLInt);
    expect(GraphQLInt.extensionASTNodes).toEqual([]);
  }
});

test.each(['String', 'Boolean'])(
  'rebuilds one identity for extended %s throughout a shim config',
  name => {
    const sdl =
      'directive @tag on SCALAR | DIRECTIVE_DEFINITION type Query { value: ' + name + ' }';
    for (const base of [nativeMetadataSchema(sdl), schemaFromSDL(parseSchema(sdl))]) {
      const schema = extendSchema(
        wrapSchema(base),
        parse('extend scalar ' + name + ' @tag extend directive @skip @tag'),
      );
      const rebuilt = new GraphQLSchema(schema.toConfig());
      const types = rebuilt.getTypeMap();
      const scalar = types[name];
      expect(getNamedType(rebuilt.getQueryType()!.getFields().value.type)).toBe(scalar);
      const introspection = types.__Type as GraphQLObjectType;
      const fields = introspection.getFields();
      expect(getNamedType(name === 'String' ? fields.name.type : fields.fields.args[0].type)).toBe(
        scalar,
      );
      const directive = rebuilt.getDirective(name === 'String' ? 'specifiedBy' : 'include')!;
      expect(getNamedType(directive.args[0].type)).toBe(scalar);
      const query = rebuilt.getQueryType()!;
      expect(getNamedType(rebuilt.getField(query, '__schema')!.type)).toBe(types.__Schema);
      expect(rebuilt.getField(query, '__type')!.type).toBe(types.__Type);
      expect(getNamedType(rebuilt.getField(query, '__type')!.args[0].type)).toBe(types.String);
      expect(getNamedType(rebuilt.getField(query, '__typename')!.type)).toBe(types.String);
      const native = toNativeSchema(rebuilt);
      expect(validateNativeSchema(native)).toEqual([]);
      expect(native.types.get(name)?.directives.map(use => use.name)).toEqual(['tag']);
      expect(native.directives.get('skip')?.directives.map(use => use.name)).toEqual(['tag']);
      expect(() => extendSchema(rebuilt, parse('extend scalar ' + name + ' @tag'))).toThrow(
        /repeats/,
      );
    }
  },
);

test.each(['defer', 'stream'])(
  'rebuilds implicit @%s extensions and applied schema directives from config',
  name => {
    const native = schemaFromSDL(parseSchema('type Query { x: Int }'));
    const profile = resolveFeatures({ incrementalDelivery: true });
    const graph = profileSchemaFromNativeTypes(
      { roots: native.roots, types: [native.types.get('Query')!] },
      profile,
    );
    const extended = extendNativeSchema(
      graph,
      parseSchemaExtension(
        'directive @tag on DIRECTIVE_DEFINITION | SCHEMA extend schema @tag extend directive @' +
          name +
          ' @tag',
      ),
    );
    const rebuilt = new GraphQLSchema(wrapSchema(extended).toConfig());
    const result = toNativeSchema(rebuilt);
    expect(validateNativeSchema(result)).toEqual([]);
    expect(printSchema(rebuilt)).toContain('schema @tag');
    expect(printSchema(rebuilt)).toContain('extend directive @' + name + ' @tag');
    expect(result.directives.get(name)?.directives[0].name).toBe('tag');
  },
);

test('rechecks overridden built-in directive arguments through config', () => {
  const base = buildSchema('type Query { x: Int } directive @skip(if: Boolean! @missing) on FIELD');
  const expected = validateNativeSchema(toNativeSchema(base));
  expect(expected.map(issue => issue.code)).toEqual(['directivesDefined']);
  expect(validateNativeSchema(toNativeSchema(new GraphQLSchema(base.toConfig())))).toEqual(
    expected,
  );
});

test('validates the visible definition of a replacement introspection type', () => {
  const config = buildSchema('type Query { x: Int }').toConfig();
  const replacement = new GraphQLObjectType({
    name: '__Type',
    fields: { x: { type: GraphQLInt } },
  });
  const types = [...config.types.filter(type => !type.name.startsWith('__')), replacement];
  const native = toNativeSchema(new GraphQLSchema({ ...config, types }));
  expect(validateNativeSchema(native)).toContainEqual(
    expect.objectContaining({ code: 'typeNameReserved', coordinate: '__Type' }),
  );
  const view = wrapSchema(
    extendNativeSchema(native, parseSchemaExtension('extend type Query { b: Int }')),
  );
  expect(Object.keys((view.getType('__Type') as GraphQLObjectType).getFields())).toEqual(['x']);
  expect(() => new GraphQLSchema(view.toConfig()).getTypeMap()).not.toThrow();
});

test('checks all supplied directive names before recognising standard signatures', () => {
  const config = buildSchema('type Query { x: Int }').toConfig();
  const clone = () => new GraphQLDirective(GraphQLSkipDirective.toConfig());
  const other = new GraphQLDirective({ name: 'skip', locations: ['FIELD'] });
  for (const directives of [
    [clone(), clone()],
    [clone(), other],
    [other, clone()],
    [GraphQLSkipDirective, other],
  ]) {
    const shim = new GraphQLSchema({ ...config, directives });
    const native = toNativeSchema(shim);
    for (const graph of [
      native,
      extendNativeSchema(native, parseSchemaExtension('extend type Query { y: Int }')),
    ]) {
      expect(validateNativeSchema(graph).map(issue => issue.code)).toEqual([
        'directiveNamesUnique',
      ]);
      expect(graph.directives.get('skip')?.arguments.map(arg => arg.name)).toEqual(
        shim.getDirective('skip')!.args.map(arg => arg.name),
      );
    }
  }
});

test('keeps programmatic roots and members across batches of extensions', () => {
  const query = new GraphQLObjectType({ name: 'Root', fields: { x: { type: GraphQLInt } } });
  const base = new GraphQLSchema({ query });
  const first = extendSchema(
    base,
    parse('extend type Root { y: Int } type Mutation { write: Int }'),
  );
  const next = extendSchema(
    first,
    parse('extend type Root { z: Int } extend type Root { child: Root }'),
  );
  expect(Object.keys(next.getQueryType()!.getFields())).toEqual(['x', 'y', 'z', 'child']);
  expect(next.getMutationType() ?? null).toBeNull();
  expect(Object.keys(first.getQueryType()!.getFields())).toEqual(['x', 'y']);
  expect(() => extendSchema(next, parse('extend type Root { y: Int }'))).toThrow(/redeclares/);
});

test('reads only applied directives on the requested SDL owners and preserves literal syntax', () => {
  const native = schemaFromSDL(
    parseSchemaExtension(`
    scalar JSON
    directive @tag(a: JSON, b: JSON = "default") repeatable on SCHEMA | OBJECT | FIELD_DEFINITION |
      ARGUMENT_DEFINITION | INPUT_FIELD_DEFINITION | ENUM_VALUE
    directive @filter(value: JSON @tag) on FIELD_DEFINITION
    schema @tag { query: Query }
    type Query @tag(a: RED) @tag(a: "RED") { x(arg: Int @tag): Int @tag(a: {n: [1, 1.20, null, true]}) }
    extend type Query @tag(a: """text""")
    input Input { n: Int @tag }
    enum Choice { A @tag }
    type Other { y: Int }
  `),
  );
  for (const key of ['source', 'document'])
    Object.defineProperty(native, key, {
      get() {
        throw new Error('Unexpected projection');
      },
    });
  const unrelated = native.types.get('Other')!;
  Object.defineProperty(unrelated, 'directives', {
    get() {
      throw new Error('Read unrelated directives');
    },
  });
  const conversion = vi.spyOn(language, 'fromNativeNode');
  try {
    const schema = wrapSchema(native);
    const query = schema.getQueryType()!;
    const field = query.getFields().x;
    const input = schema.getType('Input'),
      choice = schema.getType('Choice');
    if (!isInputObjectType(input) || !isEnumType(choice))
      throw new Error('Expected input and enum');
    const entries = [
      field.args[0],
      input.getFields().n,
      choice.getValues()[0],
      schema.getDirective('filter')!.args[0],
    ];
    expect(conversion).not.toHaveBeenCalled();
    expect(schema.astNode?.operationTypes[0].type.name.value).toBe('Query');
    expect(query.astNode).not.toHaveProperty('fields');
    expect(query.astNode?.directives?.map(d => d.arguments?.[0].value.kind)).toEqual([
      'EnumValue',
      'StringValue',
    ]);
    expect(query.extensionASTNodes[0].directives?.[0].arguments?.[0].value).toMatchObject({
      block: true,
      value: 'text',
    });
    expect(field.astNode?.directives?.[0].arguments).toMatchObject([
      {
        value: {
          kind: 'ObjectValue',
          fields: [
            {
              value: {
                values: [{ value: '1' }, { value: '1.20' }, { kind: 'NullValue' }, { value: true }],
              },
            },
          ],
        },
      },
    ]);
    for (const entry of entries) {
      expect(entry.astNode?.directives?.[0].name.value).toBe('tag');
      expect(language.print(entry.astNode!)).toContain('@tag');
    }
    expect(language.print(field.astNode!)).toContain('Int');
  } finally {
    conversion.mockRestore();
  }
});

test('resolves native field records once with live hooks, cycles and lazy input defaults', () => {
  const schema = buildSchema('scalar Token type Query { self(id: Token = "X"): Query }');
  const query = schema.getQueryType()!;
  const token = schema.getType('Token')!;
  if (!isScalarType(token)) throw new Error('Expected Token');
  const coerce = (token.parseLiteral = vi.fn(() => 'coerced'));
  const field = query.getFields().self;
  expect(field.type).toBe(query);
  expect(query.getFields().self).toBe(field);
  expect(coerce).not.toHaveBeenCalled();
  field.resolve = () => 1;
  field.subscribe = () => 2;
  expect(field.args[0].defaultValue).toBe('coerced');
  expect(query.toConfig().fields.self.resolve).toBe(field.resolve);
  expect(query.toConfig().fields.self.subscribe).toBe(field.subscribe);
  expect(coerce).toHaveBeenCalledTimes(1);
});

test('takes live hooks at extension without opening cold fields or evaluating defaults', () => {
  const base = buildSchema(
    'scalar Token type Cold { x: Int } type Query { value(key: Token = "X"): Token }',
  );
  const cold = vi.spyOn(base.getType('Cold') as GraphQLObjectType, 'getFields');
  const token = base.getType('Token');
  if (!isScalarType(token)) throw new Error('Expected Token');
  const parseValue = (token.parseValue = vi.fn((value: unknown) => value));
  const original = base.getQueryType()!.getFields().value;
  original.args[0].extensions = { [Symbol('key')]: true };
  const resolve = (original.resolve = () => 'first');
  const subscribe = (original.subscribe = () => 'source');
  const first = extendSchema(base, parse('extend type Query { next: Token }'));
  original.resolve = () => 'later';
  const last = extendSchema(first, parse('extend type Query { other: Token }'));
  const child = last.getQueryType()!.getFields().value;
  expect(child.resolve).toBe(resolve);
  expect(child.subscribe).toBe(subscribe);
  expect(child.extensions).toBe(original.extensions);
  expect(child.args[0].extensions).toBe(original.args[0].extensions);
  expect(cold).not.toHaveBeenCalled();
  expect(parseValue).not.toHaveBeenCalled();
  if (!isScalarType(child.type)) throw new Error('Expected child scalar');
  expect(child.type.parseValue).toBe(parseValue);
  child.type.parseValue = value => 'child:' + value;
  expect(child.args[0].defaultValue).toBe('child:X');
  expect(original.args[0].defaultValue).toBe('X');
});

test('preserves supplied metadata and runtime values across untouched intermediate views', () => {
  const config = buildSchema(`
    directive @tag(arg: Int = 1) repeatable on OBJECT | FIELD_DEFINITION | ARGUMENT_DEFINITION
    type Query @tag { value(x: Int = 4 @tag): Color @tag }
    extend type Query @tag { other: Int }
    enum Color { RED }
    input In { x: Int }
  `).toConfig();
  const query = config.query!;
  const field = query.getFields().value;
  const input = config.types.find(type => type.name === 'In');
  const color = field.type;
  if (!isEnumType(color) || !isInputObjectType(input)) throw new Error('Expected enum and input');
  const value = (color.getValues()[0].value = { red: true });
  const schema = new GraphQLSchema(config);
  const first = extendSchema(schema, parse('extend type Query { y: Int }'));
  expect(first.getQueryType()!.extensionASTNodes).toBe(query.extensionASTNodes);
  const last = extendSchema(first, parse('extend type Query @tag { z: Int }'));
  const child = last.getQueryType()!;
  expect(child.astNode).toBe(query.astNode);
  expect(child.extensionASTNodes[0]).toBe(query.extensionASTNodes[0]);
  expect(child.extensionASTNodes).toHaveLength(2);
  const result = child.getFields().value;
  expect(result.astNode).toBe(field.astNode);
  expect(result.args[0].astNode).toBe(field.args[0].astNode);
  expect(result.args[0].defaultValue).toBe(4);
  expect(last.getDirective('tag')!.args[0].extensions).toBe(
    schema.getDirective('tag')!.args[0].extensions,
  );
  const next = last.getType('In');
  if (!isEnumType(result.type) || !isInputObjectType(next))
    throw new Error('Expected enum and input');
  expect(result.type.getValues()[0].value).toBe(value);
  expect(next.getFields().x.extensions).toBe(input.getFields().x.extensions);
});

test('keeps literal defaults lazy after a config round trip and extension', () => {
  const base = buildSchema('scalar Token type Query { value(key: Token = "X"): Token }');
  const token = base.getType('Token');
  if (!isScalarType(token)) throw new Error('Expected Token');
  const coerce = (token.parseLiteral = vi.fn(() => 'coerced'));
  const child = extendSchema(
    new GraphQLSchema(base.toConfig()),
    parse('extend type Query { next: Token }'),
  );
  const arg = child.getQueryType()!.getFields().value.args[0];
  expect(coerce).not.toHaveBeenCalled();
  expect(arg.defaultValue).toBe('coerced');
  expect(coerce).toHaveBeenCalledTimes(1);
});

test.each(['production', 'development'])(
  'guards only owned directive locations shared with introspection (%s)',
  async mode => {
    vi.stubEnv('NODE_ENV', mode);
    vi.resetModules();
    const gql = await import('../../index').finally(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });
    const source = 'directive @tag on FIELD type Query { hello: String }';
    const schema = gql.buildSchema(source);
    const locations = (graph: GraphQLSchema, name: string) =>
      gql.introspectionFromSchema(graph).__schema.directives.find(node => node.name === name)!
        .locations;
    const skip = locations(schema, 'skip');
    expect(skip).toBe(locations(gql.buildSchema(source), 'skip'));
    const foreign = structuredClone(gql.parse(source));
    const directive = foreign.definitions[0];
    if (directive.kind !== 'DirectiveDefinition') throw new Error('Expected a directive');
    const cached = ['FIELD'];
    Object.defineProperty(directive.locations, 'map', { value: () => cached });
    const converted = gql.buildASTSchema(foreign);
    const translated = locations(converted, 'tag');
    expect(translated).toEqual(cached);
    expect(translated).not.toBe(cached);
    expect(translated).toBe(locations(converted, 'tag'));
    expect(Object.isFrozen(cached)).toBe(false);
    const tag = locations(schema, 'tag');
    expect(tag).toBe(locations(schema, 'tag'));
    for (const list of [
      skip,
      tag,
      translated,
      locations(gql.lexicographicSortSchema(schema), 'tag'),
    ]) {
      expect(Object.isFrozen(list)).toBe(mode === 'development');
      if (mode === 'development') expect(Reflect.set(list, 0, 'QUERY')).toBe(false);
    }
    const provided = ['FIELD'] as const;
    const custom = new gql.GraphQLSchema({
      query: schema.getQueryType(),
      directives: [new gql.GraphQLDirective({ name: 'custom', locations: provided })],
    });
    expect(locations(custom, 'custom')).toBe(provided);
    expect(Object.isFrozen(provided)).toBe(false);
  },
);
