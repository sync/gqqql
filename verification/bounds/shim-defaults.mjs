// @ref LLP 0011#variable-and-argument-adaptation
import assert from 'node:assert/strict';
import * as g from '@gqqql/graphql-js';
import { defaultHistories } from './shim-default-histories.mjs';
import { matrix } from '../harness/property.mjs';

function fixture(x) {
  const args = { x };
  const query = new g.GraphQLObjectType({
    name: 'Query',
    fields: { find: { type: g.GraphQLString, args, resolve: (_, args) => JSON.stringify(args.x) } },
  });
  const tag = new g.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args });
  return new g.GraphQLSchema({ query, directives: [...g.specifiedDirectives, tag] });
}

function readers(schema, omitted = true) {
  const field = schema.getQueryType().getFields().find;
  const signature = omitted ? '' : 'query($missing: ' + g.getNullableType(field.args[0].type) + ') ';
  const arg = omitted ? '' : '(x: $missing)';
  const document = g.parse(signature + '{ find' + arg + ' @tag' + arg + ' }');
  const node = document.definitions[0].selectionSet.selections[0];
  const tag = schema.getDirective('tag');
  return {
    argument: () => g.getArgumentValues(field, node),
    directive: () => g.getDirectiveValues(tag, node),
    execution: () => g.executeSync({ schema, document }),
  };
}

function check(schema, expected, observe) {
  for (const omitted of [true, false]) {
    const read = readers(schema, omitted);
    for (const key of ['argument', 'directive']) {
      const args = read[key]();
      observe(key, [omitted, args.x]);
      assert.deepEqual({ ...args }, { x: expected });
    }
    const result = read.execution();
    observe('execution', [omitted, result.data?.find]);
    assert.equal(result.errors, undefined);
    assert.equal(result.data.find, JSON.stringify(expected));
  }
}

function checkDeepDefault(schema, leaf, observe) {
  schema.getQueryType().getFields().find.resolve = (_, { x }) => String(leaf(x));
  const errors = g.validateSchema(schema);
  observe('validation', errors.length);
  assert.deepEqual(errors, []);
  const read = readers(schema);
  for (const key of ['argument', 'directive']) {
    let n;
    assert.doesNotThrow(() => { n = leaf(read[key]().x); });
    observe('helper', [key, n]);
    assert.equal(n, 7);
  }
  const result = read.execution();
  observe('execution', result.data?.find);
  assert.equal(result.data.find, '7');
}

function nestedLiteral(depth, literal) {
  for (let i = 0; i < depth; i++) literal = {
    kind: 'ObjectValue', fields: [{ kind: 'ObjectField', name: { kind: 'Name', value: 'child' }, value: literal }],
  };
  return literal;
}

export function shimDefaultProperties({ property }) {
  property({
    name: 'shim default reconstruction',
    states: ['argument', 'directive', 'execution', 'config'],
    ...matrix({
      route: ['extend', 'sort', 'extend-sort'],
      form: ['legacy', 'value', 'literal'],
      value: ['original', '', false, 0],
    }),
    draws: 0,
    predicate({ route, form, value }, observe) {
      const type = new g.GraphQLScalarType({
        name: 'Token',
        coerceInputValue: raw => 'input:' + raw,
        coerceInputLiteral: node => 'literal:' + node.value,
        coerceOutputValue: raw => 'output:' + raw,
        valueToLiteral: raw => g.parseConstValue(JSON.stringify('external:' + raw)),
      });
      const config = {
        legacy: { defaultValue: value },
        value: { default: { value } },
        literal: { default: { literal: g.parseConstValue(JSON.stringify(value)) } },
      }[form];
      const base = fixture({ type, ...config });
      let view = base;
      if (route.includes('extend')) view = g.extendSchema(view, g.parse('extend type Query { other: Int }'));
      if (route.includes('sort')) view = g.lexicographicSortSchema(view);
      const copied = view.getType('Token');
      copied.coerceOutputValue = raw => 'copy-output:' + raw;
      copied.valueToLiteral = raw => g.parseConstValue(JSON.stringify('copy-external:' + raw));
      const expected = form === 'legacy' ? value : (form === 'value' ? 'input:' : 'literal:') + value;
      for (const schema of [view, new g.GraphQLSchema(view.toConfig()), base]) {
        const arg = schema.getQueryType().getFields().find.args[0];
        observe('config', [route, form, arg.default !== undefined]);
        assert.deepEqual(arg.default, config.default);
        if (form === 'legacy') assert.equal(arg.defaultValue, value);
        check(schema, expected, observe);
        const prefix = schema === base ? '' : 'copy-';
        const source = JSON.stringify(form === 'legacy' ? prefix + 'output:' + value :
          form === 'value' ? prefix + 'external:' + value : value);
        const sdl = g.printSchema(schema);
        assert.ok(sdl.includes('find(x: Token = ' + source + ')'));
        assert.ok(sdl.includes('@tag(x: Token = ' + source + ')'));
        const result = g.introspectionFromSchema(schema).__schema;
        const field = result.types.find(type => type.name === 'Query').fields.find(field => field.name === 'find');
        assert.equal(field.args[0].defaultValue, source);
        assert.equal(result.directives.find(directive => directive.name === 'tag').args[0].defaultValue, source);
      }
    },
  });

  property({
    name: 'shim default boundaries',
    states: ['argument', 'directive', 'execution', 'validation', 'printed', 'reparsed'],
    ...matrix({ example: ['exponent', 'undefined', 'negative', 'integer', 'string', 'null'] }),
    draws: 0,
    predicate({ example }, observe) {
      const [type, value, expected, printed] = {
        exponent: [g.GraphQLID, 1e21, '1e+21', '"1e+21"'],
        undefined: [g.GraphQLInt, undefined, null, 'null'],
        negative: [g.GraphQLID, -1e22, '-1e+22', '"-1e+22"'],
        integer: [g.GraphQLID, 1e20, '100000000000000000000', '100000000000000000000'],
        string: [g.GraphQLID, '1e+21', '1e+21', '"1e+21"'],
        null: [g.GraphQLInt, null, null, 'null'],
      }[example];
      const schema = fixture({ type, default: { value } });
      const errors = g.validateSchema(schema);
      observe('validation', errors.length);
      assert.deepEqual(errors, []);
      assert.doesNotThrow(() => check(schema, expected, observe));
      const sdl = g.printSchema(schema);
      const rebuilt = g.buildSchema(sdl);
      const diagnostics = g.validateSchema(rebuilt);
      observe('reparsed', diagnostics.length);
      assert.deepEqual(diagnostics, []);
      const read = readers(rebuilt);
      assert.deepEqual({ ...read.argument() }, { x: expected });
      assert.deepEqual({ ...read.directive() }, { x: expected });
      observe('printed', printed);
      assert.ok(sdl.includes('find(x: ' + type.name + ' = ' + printed + ')'));
    },
  });

  property({
    name: 'shim default diagnostics',
    states: ['validation', 'repeated', 'standalone'],
    ...matrix({ bad: ['int', 'non-null', 'scalar', 'enum'] }),
    draws: 0,
    predicate({ bad }, observe) {
      const [type, value] = {
        int: [g.GraphQLInt, 'bad'],
        'non-null': [new g.GraphQLNonNull(g.GraphQLInt), undefined],
        scalar: [new g.GraphQLScalarType({ name: 'Token', coerceInputValue: () => undefined }), 'x'],
        enum: [new g.GraphQLEnumType({ name: 'Shade', values: { DARK: {} } }), 'LIGHT'],
      }[bad];
      const schema = fixture({ type, default: { value } });
      for (const stage of ['validation', 'repeated']) {
        let errors;
        assert.doesNotThrow(() => { errors = g.validateSchema(schema); });
        observe(stage, errors.length);
        assert.equal(errors.length, 2);
        assert.ok(errors.every(error => error instanceof g.GraphQLError && error.message.includes('x')));
      }
      const read = readers(schema);
      for (const [reader, coordinate] of [[read.argument, 'Query.find(x:)'], [read.directive, '@tag(x:)']]) {
        assert.throws(reader, error => error instanceof g.GraphQLError && error.message.includes(coordinate));
      }
      observe('standalone', bad);
    },
  });

  property({
    name: 'shim default OneOf hooks',
    states: ['argument', 'directive', 'execution'],
    ...matrix({ form: ['value', 'literal'], result: [null, false, '', 0] }),
    draws: 0,
    predicate({ form, result }, observe) {
      const token = new g.GraphQLScalarType({
        name: 'Token', coerceInputLiteral: () => result, coerceInputValue: () => result,
      });
      const type = new g.GraphQLInputObjectType({
        name: 'Choice', isOneOf: true, fields: { a: { type: token } },
      });
      const fallback = form === 'value' ? { value: { a: 'x' } } : { literal: g.parseConstValue('{a:"x"}') };
      const read = readers(fixture({ type, default: fallback }));
      for (const key of ['argument', 'directive']) {
        if (result === null) assert.throws(read[key], g.GraphQLError);
        else assert.deepEqual({ ...read[key]().x }, { a: result });
        observe(key, [form, result]);
      }
      const response = read.execution();
      observe('execution', response.data?.find);
      if (result === null) assert.equal(response.errors?.length, 1);
      else assert.equal(response.data.find, JSON.stringify({ a: result }));
    },
  });

  property({
    name: 'shim default OneOf enum',
    states: ['argument', 'directive', 'execution'],
    ...matrix({ form: ['value', 'literal'], depth: [0, 24], result: [null, false, '', 0] }),
    draws: 0,
    predicate({ form, depth, result }, observe) {
      const shade = new g.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: result } } });
      let type = new g.GraphQLInputObjectType({
        name: 'Choice', isOneOf: true, fields: { c: { type: shade } },
      });
      let value = { c: 'DARK' };
      let expected = { __proto__: null, c: result };
      for (let i = 0; i < depth; i++) {
        type = new g.GraphQLList(type);
        value = [value];
        expected = [expected];
      }
      const literal = g.parseConstValue('['.repeat(depth) + '{c:DARK}' + ']'.repeat(depth));
      const schema = fixture({ type, default: form === 'value' ? { value } : { literal } });
      if (result !== null) return check(schema, expected, observe);
      let called = false;
      schema.getQueryType().getFields().find.resolve = () => { called = true; return 'unexpected'; };
      for (const omitted of [true, false]) {
        const read = readers(schema, omitted);
        for (const key of ['argument', 'directive']) {
          assert.throws(read[key], g.GraphQLError);
          observe(key, [omitted, null]);
        }
        const response = read.execution();
        observe('execution', [omitted, called]);
        assert.equal(called, false);
        assert.deepEqual(response.errors?.[0].path, ['find']);
        assert.equal(response.data.find, null);
      }
    },
  });

  property({
    name: 'shim typed array iterators',
    states: ['argument', 'directive', 'execution', 'print'],
    ...matrix({ mode: ['override', 'absent', 'ordinary'], depth: [1, 2] }),
    draws: 0,
    predicate({ mode, depth }, observe) {
      let calls = 0;
      const array = [1, , 2];
      if (mode === 'override') array[Symbol.iterator] = function* () { calls++; yield 3; };
      if (mode === 'absent') array[Symbol.iterator] = undefined;
      const list = new g.GraphQLList(g.GraphQLInt);
      const type = depth === 1 ? list : new g.GraphQLList(list);
      const schema = fixture({ type, default: { value: depth === 1 ? array : [array] } });
      if (mode === 'absent') {
        const read = readers(schema);
        for (const key of ['argument', 'directive']) {
          assert.throws(read[key], g.GraphQLError);
          observe(key, mode);
        }
        assert.throws(read.execution);
        observe('execution', mode);
        assert.throws(() => g.printSchema(schema));
        observe('print', mode);
        return;
      }
      const expected = mode === 'override' ? [3] : [1, null, 2];
      check(schema, depth === 1 ? expected : [expected], observe);
      const printed = g.introspectionFromSchema(schema).__schema.types.find(t => t.name === 'Query').fields[0].args[0].defaultValue;
      observe('print', printed);
      assert.deepEqual(g.valueFromASTUntyped(g.parseConstValue(printed)), depth === 1 ? expected : [expected]);
      assert.ok(g.printSchema(schema).includes(' = ' + printed));
      assert.equal(calls, mode === 'override' ? 2 : 0);
    },
  });

  property({
    name: 'shim default SDL occurrences',
    states: ['validation', 'execution', 'standalone', 'calls'],
    ...matrix({
      order: ['ESES', 'SSEE', 'VEES', 'SVES'],
      shape: ['scalar', 'list', 'object'],
      value: ['true', 'false'],
    }),
    draws: 0,
    predicate({ order, shape, value }, observe) {
      const [type, source, wrap] = {
        scalar: ['Token', value, n => n],
        list: ['[Token]', '[' + value + ']', n => [n]],
        object: ['Box', '{a:' + value + '}', n => ({ a: n })],
      }[shape];
      const schema = g.buildSchema('scalar Token input Box { a: Token } type Query { find(x: ' +
        type + ' = ' + source + ', y: ' + type + ' = ' + source + '): String }');
      let calls = 0;
      schema.getType('Token').coerceInputLiteral = () => ++calls;
      const field = schema.getQueryType().getFields().find;
      field.resolve = (_, args) => JSON.stringify(args);
      const document = g.parse('{ find }');
      const node = document.definitions[0].selectionSet.selections[0];
      let validated = false;
      let expected;
      for (const action of order) {
        if (action === 'V' || action === 'E') validated = true;
        if (action === 'V') {
          assert.deepEqual(g.validateSchema(schema), []);
          observe('validation', calls);
        } else {
          expected ??= { x: wrap(validated ? 3 : 1), y: wrap(validated ? 4 : 2) };
          if (action === 'E') {
            const response = g.executeSync({ schema, document });
            observe('execution', response.data?.find);
            assert.equal(response.data?.find, JSON.stringify(expected));
          } else {
            const args = g.getArgumentValues(field, node);
            observe('standalone', JSON.stringify(args));
            assert.equal(JSON.stringify(args), JSON.stringify(expected));
          }
        }
        observe('calls', calls);
        assert.equal(calls, 2 * (Number(validated) + Number(!!expected)));
      }
    },
  });

  property({
    name: 'shim default replacements',
    states: ['before', 'prepared', 'execution', 'repeated', 'printed'],
    ...matrix({
      origin: ['sdl', 'programmatic'],
      before: ['unread', 'read'],
      form: ['iterator', 'literal'],
      initial: ['present', 'absent'],
    }),
    draws: 0,
    predicate({ origin, before, form, initial }, observe) {
      const present = initial === 'present';
      const arg = 'x: [Int]' + (present ? ' = [1]' : '');
      const schema = origin === 'sdl'
        ? g.buildSchema('directive @tag(' + arg + ') on FIELD type Query { find(' + arg + '): String }')
        : fixture({ type: new g.GraphQLList(g.GraphQLInt), ...(present && { default: { value: [1] } }) });
      const field = schema.getQueryType().getFields().find;
      field.resolve = (_, args) => JSON.stringify(args.x);
      const read = readers(schema);
      if (before === 'read') {
        for (const key of ['argument', 'directive']) {
          assert.deepEqual({ ...read[key]() }, present ? { x: [1] } : {});
        }
      }
      observe('before', [initial, before]);
      const consumed = [];
      function* once(name) {
        consumed.push(name);
        yield 2;
        yield 3;
      }
      for (const site of [field, schema.getDirective('tag')]) {
        site.args[0].default = form === 'iterator'
          ? { value: once(site.name) }
          : { literal: g.parseConstValue('[2, 3]') };
      }
      for (const stage of ['prepared', 'repeated']) {
        for (const key of ['argument', 'directive']) {
          const actual = read[key]();
          observe(stage, [key, actual.x]);
          assert.deepEqual(actual.x, [2, 3]);
        }
        const result = read.execution();
        observe('execution', result.data?.find);
        assert.equal(result.data?.find, '[2,3]');
      }
      assert.equal(consumed.length, form === 'iterator' ? 2 : 0);
      const text = g.printSchema(schema);
      observe('printed', text);
      assert.equal(text.split('x: [Int] = [2, 3]').length, 3);
      if (origin === 'sdl') {
        const expected = present ? { x: [1] } : {};
        for (const site of [field, schema.getDirective('tag')]) site.args[0].default = undefined;
        for (const key of ['argument', 'directive']) assert.deepEqual({ ...read[key]() }, expected);
        assert.equal(read.execution().data.find, present ? '[1]' : null);
      }
    },
  });

  property({
    name: 'shim default mixed failures',
    states: ['first', 'second', 'recovered'],
    ...matrix({ first: ['int', 'scalar'], site: ['field', 'input', 'directive'] }),
    draws: 0,
    predicate({ first, site }, observe) {
      const token = new g.GraphQLScalarType({ name: 'Token', coerceInputValue: () => undefined });
      const bad = type => ({ type, default: { value: 'bad' } });
      const a = bad(first === 'int' ? g.GraphQLInt : token);
      const b = bad(first === 'int' ? token : g.GraphQLInt);
      const fields = { a: { type: g.GraphQLInt, args: { x: a } } };
      const config = {};
      if (site === 'field') fields.b = { type: g.GraphQLInt, args: { x: b } };
      if (site === 'input') config.types = [new g.GraphQLInputObjectType({ name: 'Box', fields: { x: b } })];
      if (site === 'directive') config.directives = [new g.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args: { x: b } })];
      const schema = new g.GraphQLSchema({ ...config, query: new g.GraphQLObjectType({ name: 'Query', fields }) });
      const other = { field: 'Query.b(x:)', input: 'Box.x', directive: '@tag(x:)' }[site];
      for (const stage of ['first', 'second']) {
        const errors = g.validateSchema(schema);
        observe(stage, errors.map(error => error.message));
        assert.equal(errors.length, 2);
        for (const coordinate of ['Query.a(x:)', other]) {
          assert.ok(errors.some(error => error instanceof g.GraphQLError && error.message.includes(coordinate)));
        }
      }
      a.default = b.default = { value: 1 };
      token.coerceInputValue = x => x;
      const recovered = g.validateSchema(schema);
      observe('recovered', recovered.length);
      assert.deepEqual(recovered, []);

      // NOTE(@kitten): Edit a validated view to expose stale scalar validation after projection errors.
      const view = g.extendSchema(schema, g.parse('extend type Query { extra: Int }'));
      assert.deepEqual(g.validateSchema(view), []);
      const query = view.getQueryType().getFields();
      const left = query.a.args[0];
      const right = site === 'field' ? query.b.args[0] : site === 'input'
        ? view.getType('Box').getFields().x : view.getDirective('tag').args[0];
      view.getType('Token').coerceInputValue = value => value === 'bad' ? undefined : value;
      left.default = right.default = { value: 'bad' };
      const edited = g.validateSchema(view);
      observe('second', edited.map(error => error.message));
      assert.equal(edited.length, 2);
      for (const coordinate of ['Query.a(x:)', other]) {
        assert.ok(edited.some(error => error instanceof g.GraphQLError && error.message.includes(coordinate)));
      }
      left.default = right.default = { value: 2 };
      assert.deepEqual(g.validateSchema(view), []);
      assert.deepEqual(g.validateSchema(schema), []);
    },
  });

  property({
    name: 'shim internal composite defaults',
    states: ['helper', 'resolver', 'explicit'],
    ...matrix({ kind: ['object', 'list', 'scalarList'], mode: ['plain', 'extended', 'rebuilt'] }),
    draws: 0,
    predicate({ kind, mode }, observe) {
      const shade = new g.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: 7 } } });
      const box = new g.GraphQLInputObjectType({
        name: 'Box', fields: { n: { type: g.GraphQLInt, defaultValue: 2 }, color: { type: shade } },
      });
      const obj = { color: 7 };
      const [type, original, source, expected] = {
        object: [box, obj, '{ color: DARK }', { color: 7, n: 2 }],
        list: [new g.GraphQLList(box), [obj], '[{ color: DARK }]', [{ color: 7, n: 2 }]],
        scalarList: [new g.GraphQLList(g.GraphQLInt), [3], '[1]', [1]],
      }[kind];
      let schema = fixture({ type, defaultValue: original });
      if (mode !== 'plain') schema = g.extendSchema(schema, g.parse('extend type Query { extra: Int }'));
      if (mode === 'rebuilt') schema = new g.GraphQLSchema(schema.toConfig());
      const field = schema.getQueryType().getFields().find;
      const seen = [];
      field.resolve = (_, { x }) => { seen.push(x); return 'ok'; };
      for (const omitted of [true, false]) {
        const read = readers(schema, omitted);
        observe('helper', read.argument().x === original);
        assert.equal(read.argument().x, original);
        assert.equal(read.directive().x, original);
        assert.equal(read.execution().errors, undefined);
        observe('resolver', seen.at(-1) === original);
        assert.equal(seen.at(-1), original);
      }
      const response = g.executeSync({ schema, document: g.parse('{ find(x: ' + source + ') }') });
      assert.equal(response.errors, undefined);
      observe('explicit', seen.at(-1));
      assert.deepEqual(JSON.parse(JSON.stringify(seen.at(-1))), expected);
    },
  });

  property({
    name: 'shim SDL legacy transitions',
    states: ['initial', 'shadowed', 'legacy', 'replaced'],
    ...matrix({ first: ['legacy', 'clear'], warm: [false, true], kind: ['object', 'list'] }),
    draws: 0,
    predicate({ first, warm, kind }, observe) {
      const list = kind === 'list';
      const input = list ? '[Box] = [{}]' : 'Box = {}';
      const schema = g.buildSchema('input Box { n: Int = 2 } directive @tag(x: ' + input +
        ') on FIELD type Query { find(x: ' + input + '): Boolean }');
      const field = schema.getQueryType().getFields().find;
      const owners = [field.args[0], schema.getDirective('tag').args[0]];
      let expected = list ? [{}] : {};
      field.resolve = (_, args) => args.x === expected;
      function verify(stage, internal) {
        for (const omitted of [true, false]) {
          const read = readers(schema, omitted);
          for (const key of ['argument', 'directive']) {
            const value = read[key]().x;
            if (internal) assert.equal(value, expected);
            else assert.equal((list ? value[0] : value).n, 2);
          }
          const result = read.execution();
          observe(stage, [omitted, result.data?.find]);
          assert.equal(result.errors, undefined);
          assert.equal(result.data.find, internal);
        }
      }
      if (warm) verify('initial', false);
      else observe('initial', 'unread');
      if (first === 'legacy') {
        for (const owner of owners) owner.defaultValue = expected;
        verify('shadowed', false);
      } else observe('shadowed', 'clear first');
      for (const owner of owners) owner.default = undefined;
      if (first === 'clear') for (const owner of owners) owner.defaultValue = expected;
      verify('legacy', true);
      expected = list ? [{ n: 5 }] : { n: 5 };
      for (const owner of owners) owner.defaultValue = expected;
      verify('replaced', true);
    },
  });

  property({
    name: 'shim required scalar defaults',
    states: ['validation', 'argument', 'directive', 'execution', 'explicit'],
    ...matrix({ form: ['value', 'literal'], depth: [0, 1, 35], result: [null, false, 0, ''] }),
    draws: 0,
    predicate({ form, depth, result }, observe) {
      const token = new g.GraphQLScalarType({
        name: 'Token', coerceInputValue: () => result, coerceInputLiteral: () => result,
      });
      let type = new g.GraphQLNonNull(token);
      let expected = result;
      let raw = 'a';
      for (let i = 0; i < depth; i++) {
        type = new g.GraphQLList(type);
        expected = [expected];
        raw = [raw];
      }
      const source = JSON.stringify(raw);
      const schema = fixture({ type, default: form === 'value' ? { value: raw } : { literal: g.parseConstValue(source) } });
      const errors = g.validateSchema(schema);
      observe('validation', errors.length);
      assert.deepEqual(errors, []);
      check(schema, expected, observe);
      const explicit = g.executeSync({ schema, document: g.parse('{ find(x: ' + source + ') }') });
      observe('explicit', explicit.errors?.length ?? 0);
      if (result === null) assert.equal(explicit.errors?.length, 1);
      else assert.equal(explicit.data.find, JSON.stringify(expected));
    },
  });

  property({
    name: 'shim edited variable defaults',
    states: ['warm', 'first', 'repeat', 'explicit'],
    ...matrix({ kind: ['object', 'list'], first: ['variable', 'execution'] }),
    draws: 0,
    predicate({ kind, first }, observe) {
      const list = kind === 'list';
      const input = list ? '[Leaf] = [{}]' : 'Leaf = {}';
      const schema = g.buildSchema('input Leaf { n: Int = 2 } input Box { leaf: ' + input +
        ' } type Query { find(x: Box): Boolean }');
      const document = g.parse('query($x:Box) { find(x:$x) }');
      const defs = document.definitions[0].variableDefinitions;
      const field = schema.getType('Box').getFields().leaf;
      const original = Object.freeze(list ? [{}] : {});
      schema.getQueryType().getFields().find.resolve = (_, { x }) => x.leaf === original;
      const variable = (x = {}) => g.getVariableValues(schema, defs, { x }).variableValues.coerced.x.leaf;
      const execute = () => g.executeSync({ schema, document, variableValues: { x: {} } }).data.find;
      const prior = variable();
      observe('warm', prior);
      assert.equal((list ? prior[0] : prior).n, 2);
      field.default = undefined;
      field.defaultValue = original;
      for (const stage of ['first', 'repeat']) {
        const results = first === 'variable' ? [variable() === original, execute()] : [execute(), variable() === original];
        observe(stage, results);
        assert.deepEqual(results, [true, true]);
      }
      const explicit = variable({ leaf: list ? [{}] : {} });
      observe('explicit', explicit);
      assert.equal((list ? explicit[0] : explicit).n, 2);
    },
  });

  property({
    name: 'shim edited SDL reconstruction',
    states: ['config', 'standalone', 'execution', 'repeated'],
    ...matrix({ edit: ['clear', 'shadow'], route: ['extend', 'sort', 'extend-sort'], rebuild: [false, true] }),
    draws: 0,
    predicate({ edit, route, rebuild }, observe) {
      let schema = g.buildSchema('scalar Token input Box { n: Int = 2 } directive @tag(x: Token = true) on FIELD type Query { find(x: Token = true, box: Box = {}): Int }');
      const token = schema.getType('Token');
      let calls = 0;
      token.coerceInputLiteral = () => ++calls;
      token.coerceOutputValue = value => 'out:' + value;
      const field = schema.getQueryType().getFields().find;
      const box = field.args[1];
      const original = box.defaultValue;
      box.default = undefined;
      field.resolve = (_, args) => args.box === original ? args.x : -1;
      for (const site of [field, schema.getDirective('tag')]) {
        if (edit === 'clear') site.args[0].default = undefined;
        else site.args[0].defaultValue = 99;
      }
      if (route.includes('extend')) schema = g.extendSchema(schema, g.parse('extend type Query { other: Int }'));
      if (route.includes('sort')) schema = g.lexicographicSortSchema(schema);
      if (rebuild) schema = new g.GraphQLSchema(schema.toConfig());
      const read = readers(schema);
      for (const site of [schema.getQueryType().getFields().find, schema.getDirective('tag')]) {
        const arg = site.args.find(entry => entry.name === 'x');
        observe('config', [site.name, arg.default?.literal?.kind, arg.defaultValue]);
        if (edit === 'clear') assert.equal(arg.default, undefined);
        else {
          assert.equal(arg.default.literal.value, true);
          assert.equal(arg.defaultValue, 99);
        }
      }
      assert.equal(read.argument().box, original);
      const first = [read.argument().x, read.directive().x];
      observe('standalone', first);
      assert.notEqual(first[0], first[1]);
      assert.equal(calls, 2);
      const result = read.execution();
      observe('execution', result.data?.find);
      assert.equal(result.data.find, first[0]);
      const again = [read.argument().x, read.directive().x];
      observe('repeated', again);
      assert.deepEqual(again, first);
      assert.equal(calls, edit === 'clear' ? 2 : 4);
    },
  });

  property({
    name: 'shim copied dual defaults',
    states: ['active', 'legacy', 'cleared'],
    ...matrix({ origin: ['sdl', 'programmatic'], form: ['value', 'literal'], route: ['extend', 'sort', 'rebuild-extend'] }),
    draws: 0,
    predicate({ origin, form, route }, observe) {
      const fallback = origin === 'sdl' ? 1 : 99;
      const active = form === 'value' ? { value: 7 } : { literal: g.parseConstValue('7') };
      let schema = origin === 'sdl'
        ? g.buildSchema('directive @tag(x: Int = 1) on FIELD type Query { find(x: Int = 1): String }')
        : fixture({ type: g.GraphQLInt, default: active, defaultValue: fallback });
      if (origin === 'sdl') {
        const field = schema.getQueryType().getFields().find;
        field.resolve = (_, { x }) => String(x);
        for (const site of [field, schema.getDirective('tag')]) site.args[0].default = active;
      }
      if (route === 'rebuild-extend') schema = new g.GraphQLSchema(schema.toConfig());
      schema = route === 'sort' ? g.lexicographicSortSchema(schema) :
        g.extendSchema(schema, g.parse('extend type Query { other: Int }'));
      const read = readers(schema);
      const values = () => [read.argument().x, read.directive().x, read.execution().data.find];
      const before = values();
      observe('active', before);
      assert.deepEqual(before, [7, 7, '7']);
      for (const site of [schema.getQueryType().getFields().find, schema.getDirective('tag')]) {
        observe('legacy', site.args[0].defaultValue);
        assert.equal(site.args[0].defaultValue, fallback);
        site.args[0].default = undefined;
      }
      const after = values();
      observe('cleared', after);
      assert.deepEqual(after, [fallback, fallback, String(fallback)]);
    },
  });

  property({
    name: 'shim deep object defaults',
    states: ['validation', 'helper', 'execution'],
    ...matrix({ form: ['literal', 'value'], depth: [1, 33, 2048, 8192] }),
    draws: 0,
    predicate({ form, depth }, observe) {
      const box = new g.GraphQLInputObjectType({
        name: 'Box', fields: () => ({ child: { type: box }, n: { type: g.GraphQLInt } }),
      });
      let raw = { n: 7 };
      if (form === 'literal') raw = nestedLiteral(depth, g.parseConstValue('{ n: 7 }'));
      else for (let i = 0; i < depth; i++) raw = { child: raw };
      function leaf(value) {
        for (let i = 0; i < depth; i++) value = value.child;
        return value.n;
      }
      const schema = fixture({ type: box, default: { [form]: raw } });
      checkDeepDefault(schema, leaf, observe);
    },
  });

  property({
    name: 'shim nested fallback paths',
    states: ['validation', 'helper', 'execution'],
    ...matrix({ form: ['value', 'literal', 'opaque'], depth: [33, 2048, 8192] }),
    draws: 0,
    predicate({ form, depth }, observe) {
      let type, fallback;
      if (form === 'opaque') {
        const literal = nestedLiteral(depth, g.parseConstValue('7'));
        type = new g.GraphQLScalarType({ name: 'Token', coerceInputLiteral: node => node === literal ? 7 : undefined });
        fallback = { literal };
      } else {
        fallback = form === 'value' ? { value: {} } : { literal: g.parseConstValue('{}') };
        type = new g.GraphQLInputObjectType({ name: 'Leaf', fields: { n: { type: g.GraphQLInt, default: { value: 7 } } } });
        for (let i = 0; i < depth; i++) type = new g.GraphQLInputObjectType({
          name: 'Box' + i, fields: { child: { type, default: fallback } },
        });
      }
      function leaf(value) {
        if (form === 'opaque') return value;
        for (let i = 0; i < depth; i++) value = value.child;
        return value.n;
      }
      const schema = fixture({ type, default: fallback });
      checkDeepDefault(schema, leaf, observe);
    },
  });

  property({
    name: 'shim scalar projection depths',
    states: ['validation', 'argument', 'directive', 'execution', 'print', 'introspection'],
    ...matrix({ form: ['literal', 'external', 'printer'], depth: [1, 8192] }),
    draws: 0,
    predicate({ form, depth }, observe) {
      let value = 7;
      for (let i = 0; i < depth; i++) value = { child: value };
      const literal = nestedLiteral(depth, g.parseConstValue('7'));
      const type = new g.GraphQLScalarType({
        name: 'Token',
        coerceInputValue(raw) {
          if (form !== 'printer') for (let i = 0; i < depth; i++) raw = raw.child;
          return raw;
        },
        ...(form === 'printer' && { valueToLiteral: () => literal }),
      });
      const schema = fixture({ type, default: form === 'literal' ? { literal } : { value: form === 'printer' ? 7 : value } });
      const errors = g.validateSchema(schema);
      observe('validation', errors.length);
      assert.deepEqual(errors, []);
      check(schema, 7, observe);
      const source = g.printSchema(schema);
      observe('print', source.length);
      const arg = g.introspectionFromSchema(schema).__schema.types.find(type => type.name === 'Query').fields[0].args[0];
      observe('introspection', arg.defaultValue.length);
      assert.equal(arg.defaultValue.split('child').length, depth + 1);
      assert.ok(source.includes(arg.defaultValue));
    },
  });

  property({
    name: 'shim opaque printable defaults',
    states: ['coerced', 'printed', 'introspected'],
    ...matrix({ form: ['hole', 'undefined', 'infinity', 'set', 'map', 'number', 'invalid', 'iterator'] }),
    draws: 0,
    predicate({ form }, observe) {
      const [value, expected] = {
        hole: [{ a: [1, , 2] }, { a: [1, null, 2] }],
        undefined: [{ a: [1, undefined, 2] }, { a: [1, null, 2] }],
        infinity: [{ a: [1, Infinity, 2], b: NaN }, { a: [1, null, 2], b: null }],
        set: [{ a: new Set([1, 2]) }, { a: [1, 2] }],
        map: [new Map([['x', 1]]), [['x', 1]]],
        number: [-Infinity, null],
        iterator: [Object.assign([1, , 2], { *[Symbol.iterator]() { yield 3; } }), [3]],
        invalid: [{ a: [Symbol('unsupported')] }, undefined],
      }[form];
      const type = new g.GraphQLScalarType({ name: 'Token', coerceInputValue: raw => raw });
      const schema = fixture({ type, default: { value } });
      const read = readers(schema);
      observe('coerced', read.argument().x === value);
      assert.equal(read.directive().x, value);
      for (const [stage, print] of [
        ['printed', () => g.printSchema(schema)],
        ['introspected', () => g.introspectionFromSchema(schema).__schema.types.find(t => t.name === 'Query').fields[0].args[0].defaultValue],
      ]) {
        observe(stage, form);
        if (form === 'invalid') assert.throws(print);
        else {
          let text;
          assert.doesNotThrow(() => { text = print(); });
          if (stage === 'printed') assert.ok(text.includes('find(x: Token = '));
          else assert.deepEqual(JSON.parse(JSON.stringify(g.valueFromASTUntyped(g.parseConstValue(text)))), expected);
        }
      }
      assert.equal(read.argument().x, value);
    },
  });

  property({
    name: 'shim cyclic omitted defaults',
    states: ['argument', 'directive'],
    ...matrix({ form: ['value', 'literal'] }),
    draws: 0,
    predicate({ form }, observe) {
      const fallback = form === 'value' ? { value: {} } : { literal: g.parseConstValue('{}') };
      const box = new g.GraphQLInputObjectType({
        name: 'Box', fields: () => ({ child: { type: box, default: fallback } }),
      });
      const read = readers(fixture({ type: box, default: fallback }));
      for (const key of ['argument', 'directive']) {
        assert.throws(read[key], error => error instanceof g.GraphQLError && /cycle/.test(error.message));
        observe(key, form);
      }
    },
  });

  defaultHistories(property, fixture, readers);
}
