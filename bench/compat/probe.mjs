import assert from 'node:assert/strict';
import { directiveConsumers } from './directive-consumers.mjs';
import { checkGraphQLHTTP, checkGraphQLTools, checkGraphQLWS, checkMercurius } from './extra-consumers.mjs';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkApollo, checkApolloOptions, checkEnvelop, checkYoga } from './server-requests.mjs';

const require = createRequire(import.meta.url);
const expected = process.argv[2] === 'shim' ? '@gqqql/graphql-js' : 'graphql';

function manifestFor(entry, name) {
  for (let directory = dirname(entry); directory !== dirname(directory); directory = dirname(directory)) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
      if (manifest.name === name) return { manifest, directory };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('Could not find package manifest for ' + name);
}

const graphqlURL = import.meta.resolve('graphql');
const graphqlCJS = require.resolve('graphql');
const { manifest, directory } = manifestFor(fileURLToPath(graphqlURL), expected);
assert.equal(manifestFor(graphqlCJS, expected).directory, directory);
console.log('Resolved GraphQL:', manifest.name + '@' + manifest.version);

const packages = [
  'graphql-yoga', '@envelop/core', '@apollo/server', '@graphql-tools/schema', 'graphql-http', 'graphql-ws', 'mercurius',
  '@envelop/extended-validation', '@envelop/response-cache', '@graphql-yoga/plugin-apollo-usage-report', '@graphql-tools/utils',
];
const seen = new Set();
function check(name, resolveFrom) {
  const paths = createRequire(resolveFrom).resolve.paths(name + "/package.json");
  const linked = paths?.map(path => join(path, name, 'package.json')).find(existsSync);
  assert(linked, 'Missing installed dependency ' + name);
  const entry = realpathSync(linked);
  if (seen.has(entry)) return;
  seen.add(entry);
  const pkg = JSON.parse(readFileSync(entry, 'utf8'));
  const parent = pathToFileURL(entry);
  const dependencies = pkg.dependencies ?? {};
  if (pkg.peerDependencies?.graphql || dependencies.graphql) {
    assert.equal(import.meta.resolve('graphql', parent), graphqlURL, name + ' ESM resolution');
    assert.equal(createRequire(parent).resolve('graphql'), graphqlCJS, name + ' CJS resolution');
    console.log(name + '@' + pkg.version + ' shares GraphQL (peer ' + pkg.peerDependencies?.graphql + ')');
  }
  for (const dependency of Object.keys(dependencies)) {
    if (dependency !== 'graphql') check(dependency, parent);
  }
}
for (const name of packages) check(name, import.meta.url);

const graphql = await import('graphql');
if (expected === '@gqqql/graphql-js') {
  const commonJS = require('graphql');
  assert.equal(graphql.GraphQLError, commonJS.GraphQLError);
  assert.equal(graphql.GraphQLSchema, commonJS.GraphQLSchema);
  assert.equal((await import('graphql/language/lexer.js')).Lexer, graphql.Lexer);
  assert.equal(require('graphql/language/lexer').Lexer, graphql.Lexer);
  assert.equal((await import('graphql/execution')).execute, graphql.execute);
  assert.equal(require('graphql/execution').defaultFieldResolver, graphql.defaultFieldResolver);
}
async function probe(name, run) {
  try {
    await run();
    console.log(name + ' passed');
  } catch (error) {
    console.error(name + ' failed:', error);
    process.exitCode = 1;
  }
}

await probe('Split subscription execution with event-local loaders', async () => {
  const { buildSchema, parse, validateSubscriptionArgs, createSourceEventStream, executeSubscriptionEvent } = graphql;
  if (expected === '@gqqql/graphql-js') {
    for (const name of ['validateSubscriptionArgs', 'createSourceEventStream', 'executeSubscriptionEvent']) {
      assert.equal(require('graphql/execution/execute')[name], graphql[name]);
      assert.equal((await import('graphql/execution/execute.js'))[name], graphql[name]);
      assert.equal((await import('graphql/execution'))[name], graphql[name]);
    }
  }
  const schema = buildSchema('type Query { n: Int } type Subscription { n: Int }');
  const field = schema.getSubscriptionType().getFields().n;
  let opened = 0;
  field.subscribe = async function* () {
    opened++;
    yield { n: 1 };
    yield { n: 2 };
  };
  field.resolve = (root, _, cache, info) => {
    assert.equal(root, info.rootValue);
    if (!cache.has('key')) cache.set('key', root.n);
    return cache.get('key');
  };
  const args = validateSubscriptionArgs({ schema, document: parse('subscription { n }') });
  assert('schema' in args);
  const run = rootValue => executeSubscriptionEvent({ ...args, rootValue, contextValue: new Map() });
  assert.equal((await run({ n: 3 })).data.n, 3);
  assert.equal(opened, 0);
  const source = await createSourceEventStream(args);
  assert(Symbol.asyncIterator in source);
  const events = [];
  for await (const event of source) events.push((await run(event)).data.n);
  assert.deepEqual(events, [1, 2]);
  assert.equal(opened, 1);
});

await probe('Subscription schema admission and experimental error propagation', async () => {
  const { buildSchema, parse, validateSubscriptionArgs, executeSubscriptionEvent } = graphql;
  const document = parse('subscription @experimental_disableErrorPropagation { n }');
  const sdl = 'directive @experimental_disableErrorPropagation on SUBSCRIPTION type Subscription { n: Int! }';
  assert.throws(() => validateSubscriptionArgs({ schema: buildSchema(sdl), document }), /query/i);
  const schema = buildSchema(sdl + ' type Query { n: Int }');
  const args = validateSubscriptionArgs({ schema, document });
  assert.equal(args.errorPropagation, false);
  const result = await executeSubscriptionEvent({ ...args, rootValue: { n: null } });
  assert.deepEqual({ ...result.data }, { n: null });
  assert.deepEqual(result.errors[0].path, ['n']);
});

await probe('Leaf assertions and required input fields', async () => {
  const { GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLEnumType, GraphQLInputObjectType } = graphql;
  const choice = new GraphQLEnumType({ name: 'Choice', values: { YES: {} } });
  const type = new GraphQLNonNull(GraphQLInt);
  const list = new GraphQLList(type);
  const fields = new GraphQLInputObjectType({
    name: 'Filter',
    fields: {
      required: { type },
      outer: { type: new GraphQLNonNull(list) },
      optional: { type: list },
      literal: { type, default: { literal: graphql.parseConstValue('0') } },
      value: { type, default: { value: 0 } },
      zero: { type, defaultValue: 0 },
      flag: { type: new GraphQLNonNull(graphql.GraphQLBoolean), defaultValue: false },
      empty: { type, defaultValue: null },
    },
  }).getFields();
  const paths = expected === 'graphql' ? ['graphql'] : [
    'graphql', 'graphql/index', 'graphql/index.js', 'graphql/type', 'graphql/type.js',
    'graphql/type/index', 'graphql/type/index.js', 'graphql/type/definition', 'graphql/type/definition.js',
  ];
  for (const path of paths) {
    for (const api of [await import(path), require(path)]) {
      if (expected !== 'graphql') {
        assert.equal(api.assertLeafType, graphql.assertLeafType);
        assert.equal(api.isRequiredInputField, graphql.isRequiredInputField);
      }
      for (const leaf of [GraphQLInt, choice]) assert.equal(api.assertLeafType(leaf), leaf);
      for (const other of [list, type, null]) assert.throws(() => api.assertLeafType(other), /leaf type/);
      for (const [name, field] of Object.entries(fields)) {
        assert.equal(api.isRequiredInputField(field), name === 'required' || name === 'outer', name);
      }
    }
  }
});

await probe('Programmatic argument defaults', () => {
  const iterate = Object.assign(function* () { yield 3; }, { call: null });
  const shade = new graphql.GraphQLEnumType({
    name: 'Shade', values: { DARK: { value: 7 }, LIGHT: { value: 8 } },
  });
  const args = {
    shade: { type: shade, default: { value: 'DARK' }, defaultValue: 8 },
    n: {
      type: new graphql.GraphQLNonNull(graphql.GraphQLInt),
      default: { literal: graphql.parseConstValue('0') },
      defaultValue: 1,
    },
    list: { type: new graphql.GraphQLList(shade), default: { value: new Set(['DARK']) } },
    iterated: {
      type: new graphql.GraphQLList(graphql.GraphQLInt),
      default: { value: Object.assign([1, , 2], { [Symbol.iterator]: iterate }) },
    },
  };
  const query = new graphql.GraphQLObjectType({
    name: 'Query',
    fields: { find: { type: graphql.GraphQLInt, args, resolve: (_, values) => values.shade + values.iterated[0] } },
  });
  const tag = new graphql.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args });
  const schema = new graphql.GraphQLSchema({ query, directives: [tag] });
  const document = graphql.parse('{ find @tag }');
  const field = document.definitions[0].selectionSet.selections[0];
  assert.match(graphql.printSchema(schema), /find\(shade: Shade = DARK/);
  assert.match(graphql.printSchema(schema), /iterated: \[Int\] = \[3\]/);
  const expected = { shade: 7, n: 0, list: [7], iterated: [3] };
  assert.deepEqual({ ...graphql.getArgumentValues(query.getFields().find, field) }, expected);
  assert.deepEqual({ ...graphql.getDirectiveValues(tag, field) }, expected);
  assert.equal(graphql.executeSync({ schema, document }).data.find, 10);
});

await probe('Legacy sparse default identity and printing', () => {
  const box = new graphql.GraphQLInputObjectType({ name: 'Box', fields: { n: { type: graphql.GraphQLInt } } });
  const record = { n: undefined };
  const list = [1, , 2];
  const args = { x: { type: box, defaultValue: record }, y: { type: new graphql.GraphQLList(graphql.GraphQLInt), defaultValue: list } };
  const query = new graphql.GraphQLObjectType({
    name: 'Query', fields: { find: {
      type: graphql.GraphQLBoolean, args, resolve: (_, { x, y }) => x === record && y === list,
    } },
  });
  const schema = new graphql.GraphQLSchema({ query });
  assert.match(graphql.printSchema(schema), /x: Box = \{\s*\}, y: \[Int\] = \[1, 2\]/);
  assert.equal(graphql.executeSync({ schema, document: graphql.parse('{find}') }).data.find, true);
});

await probe('OneOf defaults after enum mapping', () => {
  const shade = new graphql.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: null } } });
  const type = new graphql.GraphQLInputObjectType({
    name: 'Choice', isOneOf: true, fields: { c: { type: shade } },
  });
  const document = graphql.parse('{ find @tag }');
  const node = document.definitions[0].selectionSet.selections[0];
  for (const fallback of [{ value: { c: 'DARK' } }, { literal: graphql.parseConstValue('{c:DARK}') }]) {
    let called = false;
    const args = { x: { type, default: fallback } };
    const query = new graphql.GraphQLObjectType({
      name: 'Query', fields: { find: { type: graphql.GraphQLInt, args, resolve() { called = true; return 1; } } },
    });
    const tag = new graphql.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args });
    const schema = new graphql.GraphQLSchema({ query, directives: [...graphql.specifiedDirectives, tag] });
    assert.deepEqual(graphql.validateSchema(schema), []);
    assert.throws(() => graphql.getArgumentValues(query.getFields().find, node), graphql.GraphQLError);
    assert.throws(() => graphql.getDirectiveValues(tag, node), graphql.GraphQLError);
    const response = graphql.executeSync({ schema, document });
    assert.deepEqual(response.errors?.[0].path, ['find']);
    assert.equal(called, false);
  }
});

await probe('Scalar default validation, execution and printing order', () => {
  for (const order of ['SSEE', 'EESS']) {
    let calls = 0;
    let prints = 0;
    const token = new graphql.GraphQLScalarType({
      name: 'Token',
      coerceInputValue: () => ++calls,
      valueToLiteral() {
        prints++;
        return graphql.parseConstValue('[3, 4]');
      },
    });
    const args = { x: { type: new graphql.GraphQLList(token), default: { value: 'x' } } };
    const query = new graphql.GraphQLObjectType({
      name: 'Query',
      fields: { find: {
        type: graphql.GraphQLString, args, resolve: (_, { x }) => JSON.stringify(x),
      } },
    });
    const schema = new graphql.GraphQLSchema({ query });
    const document = graphql.parse('{ find }');
    const field = document.definitions[0].selectionSet.selections[0];
    const expected = order.startsWith('E') ? [2] : [1];
    for (const action of order) {
      if (action === 'S') {
        assert.deepEqual(graphql.getArgumentValues(query.getFields().find, field).x, expected);
      } else {
        assert.equal(graphql.executeSync({ schema, document }).data.find, JSON.stringify(expected));
      }
    }
    assert.equal(calls, 2);
    assert.equal(prints, 0);
    assert.match(graphql.printSchema(schema), /find\(x: \[Token\] = \[3, 4\]\)/);
    assert.equal(prints, 1);
  }
});

await probe('Exact bigint inputs in numeric defaults', () => {
  const args = {
    i: { type: graphql.GraphQLInt, default: { value: -2147483648n } },
    f: { type: graphql.GraphQLFloat, default: { value: 2n ** 60n } },
  };
  const query = new graphql.GraphQLObjectType({ name: 'Query', fields: {
    find: { type: graphql.GraphQLBoolean, args, resolve: (_, { i, f }) => i === -2147483648 && f === 2 ** 60 },
  } });
  const schema = new graphql.GraphQLSchema({ query });
  const document = graphql.parse('{find}');
  const node = document.definitions[0].selectionSet.selections[0];
  assert.deepEqual({ ...graphql.getArgumentValues(query.getFields().find, node) }, { i: -2147483648, f: 2 ** 60 });
  assert.equal(graphql.executeSync({ schema, document }).data.find, true);
  assert.throws(() => graphql.GraphQLFloat.coerceInputValue(2n ** 60n + 1n));
});

await probe('Distinct iterable positions and shared default results', () => {
  let iterations = 0;
  const together = { *[Symbol.iterator]() { yield ++iterations; } };
  const list = new graphql.GraphQLList(graphql.GraphQLInt);
  const box = new graphql.GraphQLInputObjectType({ name: 'Box', fields: { a: { type: list }, b: { type: list } } });
  let reference;
  const query = new graphql.GraphQLObjectType({ name: 'Query', fields: {
    find: { type: graphql.GraphQLBoolean, args: { x: { type: box, default: { value: { a: together, b: together } } } },
      resolve: (_, args) => reference === args.x },
  } });
  const schema = new graphql.GraphQLSchema({ query });
  const document = graphql.parse('{find}');
  const field = query.getFields().find;
  const read = () => graphql.getArgumentValues(field, document.definitions[0].selectionSet.selections[0]).x;
  reference = read();
  assert.deepEqual({ ...reference }, { a: [1], b: [2] });
  assert.equal(iterations, 2);
  assert.equal(read(), reference);
  assert.equal(graphql.executeSync({ schema, document }).data.find, true);
});

await probe('Legacy AST input fields and v17 argument defaults', () => {
  const box = new graphql.GraphQLInputObjectType({ name: 'Box', fields: {
    v: { type: graphql.GraphQLInt, default: { value: 0 } },
    l: { type: graphql.GraphQLInt, default: { literal: graphql.parseConstValue('1') } },
    old: { type: graphql.GraphQLInt, defaultValue: 2 },
  } });
  const query = new graphql.GraphQLObjectType({ name: 'Query', fields: {
    find: { type: graphql.GraphQLInt, args: { x: { type: box } } },
  } });
  const node = graphql.parse('{find(x:{})}').definitions[0].selectionSet.selections[0];
  assert.deepEqual({ ...graphql.valueFromAST(node.arguments[0].value, box) }, { old: 2 });
  const args = graphql.getArgumentValues(query.getFields().find, node);
  assert.deepEqual({ ...args.x }, { v: 0, l: 1, old: 2 });
});

await probe('Invalid external defaults on assumed-valid copies', () => {
  const query = new graphql.GraphQLObjectType({ name: 'Query', fields: {
    ok: { type: graphql.GraphQLInt, resolve: () => 1 },
    bad: { type: graphql.GraphQLInt, args: { x: { type: graphql.GraphQLInt, default: { value: 'bad' } } },
      resolve: (_, { x }) => x },
  } });
  const base = new graphql.GraphQLSchema({ query, assumeValid: true });
  const extension = graphql.parse('extend type Query { extra: Int }');
  for (const schema of [base, graphql.lexicographicSortSchema(base),
    graphql.extendSchema(base, extension, { assumeValid: true })]) {
    const result = graphql.executeSync({ schema, document: graphql.parse('{ok bad(x:2) omitted:bad}') });
    assert.deepEqual({ ...result.data }, { ok: 1, bad: 2, omitted: null });
    assert.deepEqual(result.errors.map(error => error.path), [['omitted']]);
  }
});

await probe('Extension repairs an assumed-valid enum default', () => {
  const type = new graphql.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: 7 } } });
  const query = new graphql.GraphQLObjectType({ name: 'Query', fields: {
    find: { type, args: { x: { type, default: { value: 'LIGHT' } } }, resolve: (_, args) => args.x },
  } });
  const base = new graphql.GraphQLSchema({ query, assumeValid: true });
  const document = graphql.parse('{find}');
  const node = document.definitions[0].selectionSet.selections[0];
  for (const assumeValid of [true, false]) {
    const schema = graphql.extendSchema(base, graphql.parse('extend enum Shade { LIGHT }'), { assumeValid });
    assert.deepEqual(graphql.validateSchema(schema), []);
    assert.equal(graphql.getArgumentValues(schema.getQueryType().getFields().find, node).x, 'LIGHT');
    assert.equal(graphql.executeSync({ schema, document }).data.find, 'LIGHT');
  }
});

await probe('Default coercion boundaries and schema reconstruction', () => {
  const token = new graphql.GraphQLScalarType({
    name: 'Token',
    valueToLiteral: value => graphql.parseConstValue(JSON.stringify('external:' + value)),
    coerceOutputValue: value => 'legacy:' + value,
  });
  const query = new graphql.GraphQLObjectType({
    name: 'Query',
    fields: { find: {
      type: graphql.GraphQLString,
      args: {
        key: { type: graphql.GraphQLID, default: { value: 1e21 } },
        count: { type: graphql.GraphQLInt, default: { value: undefined } },
        token: { type: token, defaultValue: 'original' },
      },
      resolve: (_, { key, count, token }) => JSON.stringify([key, count, token]),
    } },
  });
  const original = new graphql.GraphQLSchema({ query });
  const extended = graphql.extendSchema(original, graphql.parse('extend type Query { extra: Int }'));
  const document = graphql.parse('{ find }');
  const node = document.definitions[0].selectionSet.selections[0];
  for (const schema of [original, extended, new graphql.GraphQLSchema(extended.toConfig())]) {
    const field = schema.getQueryType().getFields().find;
    assert.deepEqual({ ...graphql.getArgumentValues(field, node) }, {
      key: '1e+21', count: null, token: 'original',
    });
    assert.equal(graphql.executeSync({ schema, document }).data.find, '["1e+21",null,"original"]');
    assert.ok(graphql.printSchema(schema).includes('token: Token = "legacy:original"'));
  }
});

await probe('Per-occurrence SDL Boolean defaults', () => {
  const schema = graphql.buildSchema('scalar Token type Query { find(x: Token = true, y: [Token] = [true]): String }');
  let calls = 0;
  schema.getType('Token').coerceInputLiteral = () => ++calls;
  const field = schema.getQueryType().getFields().find;
  field.resolve = (_, { x, y }) => JSON.stringify([x, y]);
  const document = graphql.parse('{ find }');
  const node = document.definitions[0].selectionSet.selections[0];
  assert.equal(graphql.executeSync({ schema, document }).data.find, '[3,[4]]');
  assert.deepEqual({ ...graphql.getArgumentValues(field, node) }, { x: 3, y: [4] });
  assert.equal(calls, 4);
});

await probe('Schema diagnostics and coerced OneOf values', () => {
  const token = new graphql.GraphQLScalarType({
    name: 'Token', coerceInputValue: () => null, coerceInputLiteral: () => null,
  });
  const choice = new graphql.GraphQLInputObjectType({
    name: 'Choice', isOneOf: true, fields: { a: { type: token } },
  });
  const args = {
    x: { type: choice, default: { value: { a: 'x' } } },
    bad: { type: graphql.GraphQLInt, default: { value: 'bad' } },
  };
  const query = new graphql.GraphQLObjectType({
    name: 'Query', fields: { find: { type: graphql.GraphQLString, args } },
  });
  const errors = graphql.validateSchema(new graphql.GraphQLSchema({ query }));
  assert.ok(errors.some(error => error instanceof graphql.GraphQLError && error.message.includes('bad')));
  const node = graphql.parse('{ find(bad: 1) }').definitions[0].selectionSet.selections[0];
  assert.throws(() => graphql.getArgumentValues(query.getFields().find, node));
});

await probe('Replacement and internal argument defaults', () => {
  const document = graphql.parse('{ find @tag }');
  const node = document.definitions[0].selectionSet.selections[0];
  const schema = graphql.buildSchema('directive @tag(x: Int = 1) on FIELD type Query { find(x: Int = 1): Int }');
  const field = schema.getQueryType().getFields().find;
  const tag = schema.getDirective('tag');
  for (const site of [field, tag]) site.args[0].default = { value: 2 };
  assert.equal(graphql.getArgumentValues(field, node).x, 2);
  assert.equal(graphql.getDirectiveValues(tag, node).x, 2);
  const box = new graphql.GraphQLInputObjectType({
    name: 'Box', fields: { n: { type: graphql.GraphQLInt, defaultValue: 2 } },
  });
  const original = {};
  const query = new graphql.GraphQLObjectType({
    name: 'Query', fields: { find: {
      type: graphql.GraphQLString,
      args: { x: { type: new graphql.GraphQLList(graphql.GraphQLInt) }, box: { type: box, defaultValue: original } },
      resolve: (_, args) => JSON.stringify([args.x, args.box === original]),
    } },
  });
  const find = query.getFields().find;
  find.args[0].default = { value: [2, 3].values() };
  for (let i = 0; i < 2; i++) assert.deepEqual(graphql.getArgumentValues(find, node).x, [2, 3]);
  const result = graphql.executeSync({ schema: new graphql.GraphQLSchema({ query }), document });
  assert.equal(result.data.find, '[[2,3],true]');
});

await probe('Mixed invalid defaults and public helper errors', () => {
  const token = new graphql.GraphQLScalarType({ name: 'Token', coerceInputValue: () => undefined });
  const args = { a: { type: graphql.GraphQLInt, default: { value: 'bad' } },
    b: { type: token, default: { value: 'bad' } } };
  const query = new graphql.GraphQLObjectType({
    name: 'Query', fields: { find: { type: graphql.GraphQLString, args } },
  });
  const tag = new graphql.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args });
  const node = graphql.parse('{ find @tag }').definitions[0].selectionSet.selections[0];
  assert.throws(() => graphql.getArgumentValues(query.getFields().find, node), graphql.GraphQLError);
  assert.throws(() => graphql.getDirectiveValues(tag, node), graphql.GraphQLError);
  const errors = graphql.validateSchema(new graphql.GraphQLSchema({ query }));
  for (const name of ['a', 'b']) {
    assert.ok(errors.some(error => error.message.includes('Query.find(' + name + ':)')));
  }
});

await probe('SDL default precedence and legacy object identity', () => {
  const schema = graphql.buildSchema('input Box { n: Int = 2 } type Query { find(x: Box = {}): Boolean }');
  const field = schema.getQueryType().getFields().find;
  const document = graphql.parse('{ find }');
  const node = document.definitions[0].selectionSet.selections[0];
  const original = {};
  field.args[0].defaultValue = original;
  assert.equal(graphql.getArgumentValues(field, node).x.n, 2);
  const legacy = graphql.buildSchema('input Box { n: Int = 2 } type Query { find(x: Box = {}): Boolean }');
  const find = legacy.getQueryType().getFields().find;
  find.args[0].default = undefined;
  find.args[0].defaultValue = original;
  find.resolve = (_, args) => args.x === original;
  assert.equal(graphql.getArgumentValues(find, node).x, original);
  assert.equal(graphql.executeSync({ schema: legacy, document }).data.find, true);
});

await probe('Required scalar default with a null hook result', () => {
  const token = new graphql.GraphQLScalarType({
    name: 'Token', coerceInputValue: () => null, coerceInputLiteral: () => null,
  });
  for (const value of [{ value: 'a' }, { literal: graphql.parseConstValue('"a"') }]) {
    const query = new graphql.GraphQLObjectType({
      name: 'Query', fields: { find: { type: graphql.GraphQLBoolean,
        args: { x: { type: new graphql.GraphQLNonNull(token), default: value } },
        resolve: (_, args) => args.x === null,
      } },
    });
    const schema = new graphql.GraphQLSchema({ query });
    const document = graphql.parse('{ find }');
    const node = document.definitions[0].selectionSet.selections[0];
    assert.deepEqual(graphql.validateSchema(schema), []);
    assert.equal(graphql.getArgumentValues(query.getFields().find, node).x, null);
    assert.equal(graphql.executeSync({ schema, document }).data.find, true);
  }
});

await probe('Undefined input members and untyped scalar printing', () => {
  const token = new graphql.GraphQLScalarType({ name: 'Token', coerceInputValue: value => value });
  const box = new graphql.GraphQLInputObjectType({ name: 'Box', fields: { n: { type: graphql.GraphQLInt, defaultValue: 2 } } });
  const original = { a: [1, undefined, , Infinity, 2], b: new Set([3, 4]), c: Object.assign([1, 2], { *[Symbol.iterator]() { yield 3; } }) };
  const query = new graphql.GraphQLObjectType({
    name: 'Query', fields: { find: {
      type: graphql.GraphQLBoolean,
      args: { x: { type: token, default: { value: original } }, box: { type: box, default: { value: { unknown: undefined } } } },
      resolve: (_, args) => args.x === original && args.box.n === 2,
    } },
  });
  const schema = new graphql.GraphQLSchema({ query });
  assert.deepEqual(graphql.validateSchema(schema), []);
  const printed = graphql.introspectionFromSchema(schema).__schema.types.find(t => t.name === 'Query').fields[0].args[0].defaultValue;
  const value = graphql.valueFromASTUntyped(graphql.parseConstValue(printed));
  assert.deepEqual({ ...value }, { a: [1, null, null, null, 2], b: [3, 4], c: [3] });
  assert.equal(graphql.executeSync({ schema, document: graphql.parse('{ find }') }).data.find, true);
});

await probe('Object checks after abstract resolution', () => {
  const schema = graphql.buildSchema('type Query { item: Item } union Item = Row type Row { value: String }');
  schema.getType('Row').isTypeOf = (row, context) => row.owner === context.user;
  const result = graphql.executeSync({
    schema,
    document: graphql.parse('{ item { ... on Row { value } } }'),
    contextValue: { user: 'reader' },
    rootValue: { item: { __typename: 'Row', owner: 'other', value: 'private' } },
  });
  assert.equal(result.data.item, null);
  assert.deepEqual(result.errors.map(error => error.path), [['item']]);
});

await probe('Returned errors in a projected object list', async () => {
  const schema = graphql.buildSchema('type Query { rows: [Row] } type Row { message: String }');
  const denied = new Error('denied');
  const result = await graphql.execute({
    schema, document: graphql.parse('{ items: rows { message } }'),
    rootValue: { rows: [{ message: 'kept' }, denied] },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result.data)), { items: [{ message: 'kept' }, null] });
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].message, 'denied');
  assert.deepEqual(result.errors[0].path, ['items', 1]);
  assert.equal(result.errors[0].originalError, denied);
});

if (expected === '@gqqql/graphql-js') {
  await probe('Workspace runtime profile at the shim boundary', async () => {
    const esm = await import('@gqqql/runtime');
    const cjs = require('@gqqql/runtime');
    const sdl = 'type Query { numbers: [Int!]! item(n: Int!): Int! }';
    const stream = graphql.parse('{ numbers @stream(initialCount: 1) }');
    for (const runtime of [esm, cjs]) {
      const off = runtime.createGraphQL({ features: { oneOf: false } });
      const schema = graphql.wrapSchema(off.schemaFromSDL(sdl));
      const result = await graphql.experimentalExecuteIncrementally({
        schema, document: stream, rootValue: { numbers: [1, 2] },
      });
      assert.match(result.errors[0].message, /disabled/);
      const sorted = await graphql.experimentalExecuteIncrementally({
        schema: graphql.lexicographicSortSchema(schema), document: stream, rootValue: { numbers: [1, 2] },
      });
      assert.match(sorted.errors[0].message, /disabled/);
      const on = runtime.createGraphQL({ features: { fragmentArguments: true, incrementalDelivery: true } });
      const enabled = graphql.wrapSchema(on.schemaFromSDL(sdl));
      const invalid = graphql.parse('{ item(n: 1) @stream }');
      const unbound = graphql.buildSchema('directive @stream(initialCount: Int = 0) on FIELD ' + sdl);
      for (const target of [enabled, unbound]) {
        assert.match(graphql.validate(target, invalid)[0].message, /list field/);
        assert.deepEqual(graphql.validate(target, stream), []);
      }
      const fragment = '{ ...F(n: 3) } fragment F($n: Int!) on Query { item(n: $n) }';
      const query = await graphql.graphql({ schema: enabled, source: fragment, rootValue: { item: ({ n }) => n } });
      assert.equal(JSON.stringify(query), '{"data":{"item":3}}');
      const staged = await graphql.experimentalExecuteIncrementally({
        schema: enabled, document: stream, rootValue: { numbers: [1, 2] },
      });
      assert.equal(JSON.stringify(staged.initialResult.data), '{"numbers":[1]}');
      await staged.subsequentResults.return?.();
    }
  });
}

if (expected === '@gqqql/graphql-js') {
  await probe('Apollo options, custom validation and scalar errors', checkApolloOptions);
}

await probe('GraphQL Tools document compaction contract', () => {
  const source = 'query Greeting { # ignored\n greeting, __typename }';
  assert.equal(graphql.stripIgnoredCharacters(source), 'query Greeting{greeting __typename}');
});

for (const [name, run] of directiveConsumers(expected === '@gqqql/graphql-js')) await probe(name, run);

await probe('Yoga HTTP queries, mutations, masking, introspection, subscriptions and incremental delivery', checkYoga);
await probe('Envelop HTTP engine, masking, formatting and streaming', checkEnvelop);
await probe('Apollo HTTP queries, mutations, masking and introspection', checkApollo);

await probe('GraphQL Tools executable schema over HTTP', checkGraphQLTools);
await probe('graphql-http HTTP queries, mutations, errors and introspection', checkGraphQLHTTP);
await probe('graphql-ws queries, mutations, errors and completed subscriptions', checkGraphQLWS);
await probe('Mercurius HTTP operations, errors, introspection and WebSocket subscription', checkMercurius);
