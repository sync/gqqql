// @ref LLP 0011#variable-and-argument-adaptation
import assert from 'node:assert/strict';
import fc from 'fast-check';
import * as g from '@gqqql/graphql-js';
import { matrix } from '../harness/property.mjs';

const scalars = [
  [g.GraphQLID, '42', 'IntValue'],
  [g.GraphQLID, '01', 'StringValue'],
  [g.GraphQLFloat, 0.5, 'FloatValue'],
  [g.GraphQLString, '# 🌍', 'StringValue'],
  [g.GraphQLBoolean, false, 'BooleanValue'],
  [g.GraphQLInt, -2, 'IntValue'],
];

const defaults = {
  enum: {
    type: new g.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: 7 } } }),
    value: 'DARK', source: 'DARK', expected: 7,
  },
  scalar: {
    type: new g.GraphQLScalarType({
      name: 'Token',
      coerceInputValue: value => 'input:' + value,
      coerceInputLiteral: node => 'literal:' + node.value,
      coerceOutputValue: value => 'output:' + value,
    }),
    value: 'x', source: '"x"', expected: 'input:x', fromLiteral: 'literal:x',
  },
  boolean: { type: g.GraphQLBoolean, value: false, source: 'false', expected: false },
  integer: { type: g.GraphQLInt, value: 0, source: '0', expected: 0 },
  string: { type: g.GraphQLString, value: '', source: '""', expected: '' },
};

export function shimValueProperties({ property }) {
  property({
    name: 'shim typed literals',
    states: ['kind', 'list', 'required', 'variable'],
    ...matrix({ scalar: Object.keys(scalars), depth: [1, 2, 9, 40] }),
    draws: 0,
    predicate({ scalar, depth }, observe) {
      const [type, value, kind] = scalars[scalar];
      const node = g.astFromValue(value, type);
      observe('kind', node.kind);
      assert.equal(node.kind, kind);
      assert.equal(g.valueFromAST(node, type), value);
      let wrapper = type;
      let items = value;
      let singleton = value;
      for (let i = 0; i < depth; i++) {
        wrapper = new g.GraphQLList(wrapper);
        items = i ? [items, [], null] : [value, null];
        singleton = [singleton];
      }
      const literal = g.astFromValue(items, wrapper);
      observe('list', literal?.kind);
      assert.equal(literal?.kind, g.Kind.LIST);
      let inner = literal;
      for (let i = 1; i < depth; i++) inner = inner.values[0];
      assert.deepEqual(
        inner.values.map(item => item.kind),
        [kind, g.Kind.NULL],
      );
      assert.deepEqual(g.valueFromAST(literal, wrapper), items);
      assert.deepEqual(g.valueFromAST(g.parseConstValue(g.print(literal)), wrapper), items);
      assert.deepEqual(g.valueFromAST(node, wrapper), singleton);
      const required = new g.GraphQLNonNull(wrapper);
      observe('required', String(required));
      assert.equal(g.astFromValue(null, required), null);
      assert.equal(g.astFromValue(undefined, wrapper), null);
      assert.equal(g.valueFromAST(g.parseValue('null'), required), undefined);
      const variable = g.parseValue('$v');
      observe('variable', variable.name.value);
      assert.equal(g.valueFromAST(variable, wrapper, { v: items }), items);
      assert.equal(g.valueFromAST(variable, required, { v: null }), undefined);
      assert.deepEqual(g.valueFromAST(g.parseValue('[$v]'), wrapper, {}), [null]);
      assert.equal(
        g.valueFromAST(g.parseValue('[$v]'), new g.GraphQLList(required), {}),
        undefined,
      );
    },
  });

  property({
    name: 'shim scalar variables',
    states: ['literal', 'ordinary', 'substituted'],
    examples: [false, true, -3.5, null, [[0, 1], []], { a: ['x', true, null] }],
    arbitrary: fc.array(
      fc.oneof(fc.integer(), fc.boolean(), fc.string({ maxLength: 12 }), fc.constant(null)),
      { maxLength: 7 },
    ),
    draws: 24,
    predicate(value, observe) {
      const expression = g.parseValue(
        '{ data: [$x, {nested: $x}, $missing], omit: $missing, tag: OK }',
      );
      const variables = Object.assign(Object.create({ missing: 4 }), { x: value });
      const scalar = new g.GraphQLScalarType({
        name: 'JSON',
        coerceInputLiteral(node) {
          observe('literal', node.kind);
          g.visit(node, { Variable: () => assert.fail('Variable in constant input') });
          return g.valueFromASTUntyped(node);
        },
      });
      const ordinary = g.valueFromASTUntyped(expression, variables);
      observe('ordinary', ordinary.tag);
      assert.equal(Object.getPrototypeOf(ordinary), null);
      assert.equal(ordinary.data[0], value);
      assert.equal(ordinary.data[1].nested, value);
      assert.equal(ordinary.data[2], undefined);
      const result = scalar.parseLiteral(expression, variables);
      observe('substituted', Object.keys(result));
      assert.deepEqual(JSON.parse(JSON.stringify(result)), {
        data: [value, { nested: value }, null],
        tag: 'OK',
      });
    },
  });

  property({
    name: 'shim variable projections',
    states: ['signature', 'arguments', 'directive', 'invalid'],
    ...matrix({
      supplied: [true, false],
      mapped: [true, false],
      optional: [true, false],
      skip: [true, false],
    }),
    draws: 0,
    predicate({ supplied, mapped, optional, skip }, observe) {
      const schema = g.buildSchema(`
        enum Color { RED BLUE }
        input Options { colors: [[Color]] n: Int = 7 }
        type Query { paint(o: Options!, x: Int = 3): Color }
      `);
      const { variableDefinitions, selectionSet } = g.parse(`
        query Q($o: Options! = { colors: [[RED]] }, $x: Int, $skip: Boolean!) {
          paint(o: $o, x: $x) @skip(if: $skip)
        }
      `).definitions[0];
      const color = schema.getType('Color');
      const marker = mapped ? { color: 'RED' } : 'RED';
      color.getValue('RED').value = marker;
      const inputs = {
        skip,
        ...(supplied && { o: { colors: [['BLUE', 'RED'], null] } }),
        ...(optional && { x: null }),
      };
      const result = g.getVariableValues(schema, variableDefinitions, inputs);
      assert.equal(result.errors, undefined);
      const { sources, coerced } = result.variableValues;
      observe('signature', Object.keys(sources));
      assert.equal(sources.o.value, inputs.o);
      assert.equal(sources.o.signature.default.literal, variableDefinitions[0].defaultValue);
      assert.equal(g.getNamedType(sources.o.signature.type), schema.getType('Options'));
      assert.equal(Object.hasOwn(sources.x, 'value'), optional);
      assert.equal(coerced.o.colors[0].at(-1), marker);
      assert.equal(coerced.o.n, 7);
      assert.equal(inputs.o?.colors[0][1], supplied ? 'RED' : undefined);
      const field = schema.getQueryType().getFields().paint;
      const node = selectionSet.selections[0];
      for (const values of [result.variableValues, coerced]) {
        const args = g.getArgumentValues(field, node, values);
        observe('arguments', args.x);
        assert.equal(Object.getPrototypeOf(args), null);
        assert.equal(args.o, coerced.o);
        assert.equal(args.x, optional ? null : 3);
        const directive = g.getDirectiveValues(g.GraphQLSkipDirective, node, values);
        observe('directive', directive.if);
        assert.deepEqual({ ...directive }, { if: skip });
        assert.equal(g.getDirectiveValues(g.GraphQLIncludeDirective, node, values), undefined);
      }
      const errors = g.getVariableValues(schema, variableDefinitions, {
        ...inputs,
        o: null,
      }).errors;
      observe('invalid', errors.length);
      assert.ok(errors[0] instanceof g.GraphQLError);
      assert.throws(() => g.getArgumentValues(field, node, {}), g.GraphQLError);
    },
  });

  property({
    name: 'shim programmatic defaults',
    states: ['printed', 'argument', 'directive', 'execution'],
    ...matrix({
      kind: Object.keys(defaults),
      form: ['value', 'literal'],
      schemaMode: ['original', 'rebuilt', 'extended'],
      input: ['omitted', 'absent variable', 'null'],
    }),
    draws: 0,
    predicate({ kind, form, schemaMode, input }, observe) {
      const { type, value, source, expected, fromLiteral = expected } = defaults[kind];
      const fallback = form === 'value' ? { value } : { literal: g.parseConstValue(source) };
      const args = { x: { type, default: fallback } };
      const tag = new g.GraphQLDirective({ name: 'tag', locations: [g.DirectiveLocation.FIELD], args });
      const query = new g.GraphQLObjectType({
        name: 'Query',
        fields: { find: { type: g.GraphQLString, args, resolve: (_, args) => JSON.stringify(args.x) } },
      });
      let schema = new g.GraphQLSchema({ query, directives: [tag] });
      if (schemaMode === 'rebuilt') schema = new g.GraphQLSchema(schema.toConfig());
      if (schemaMode === 'extended')
        schema = g.extendSchema(schema, g.parse('extend type Query { other: String }'));

      const printed = g.printSchema(schema);
      observe('printed', printed);
      assert.ok(printed.includes('find(x: ' + type.name + ' = ' + source + ')'));
      const variable = input === 'absent variable';
      const signature = variable ? '($x: ' + type.name + ')' : '';
      const arg = variable ? '(x: $x)' : input === 'null' ? '(x: null)' : '';
      const document = g.parse('query' + signature + ' { find' + arg + ' @tag' + arg + ' }');
      const node = document.definitions[0].selectionSet.selections[0];
      const x = input === 'null' ? null : form === 'value' ? expected : fromLiteral;
      const field = schema.getQueryType().getFields().find;
      const argument = g.getArgumentValues(field, node, {});
      observe('argument', argument.x);
      assert.deepEqual({ ...argument }, { x });
      const directive = g.getDirectiveValues(schema.getDirective('tag'), node, {});
      observe('directive', directive?.x);
      assert.deepEqual({ ...directive }, { x });
      const result = g.executeSync({ schema, document });
      observe('execution', result.data?.find);
      assert.equal(result.errors, undefined);
      assert.equal(result.data.find, JSON.stringify(x));
    },
  });

  property({
    name: 'shim composite defaults',
    states: ['argument', 'directive', 'execution', 'calls'],
    ...matrix({
      container: ['array', 'set', 'generator'],
      schemaMode: ['original', 'rebuilt', 'extended'],
      printable: [true, false],
    }),
    draws: 0,
    predicate({ container, schemaMode, printable }, observe) {
      let calls = 0;
      const token = new g.GraphQLScalarType({
        name: 'Token',
        coerceInputValue(input) {
          calls++;
          return String(input);
        },
      });
      const filter = new g.GraphQLInputObjectType({
        name: 'Filter',
        fields: {
          optional: { type: g.GraphQLInt },
          list: { type: new g.GraphQLList(defaults.enum.type) },
          token: { type: token },
          zero: { type: g.GraphQLFloat },
        },
      });
      function argument() {
        const list = container === 'array' ? ['DARK'] : new Set(['DARK']);
        const value = {
          optional: undefined,
          unknown: undefined,
          list: container === 'generator' ? list.values() : list,
          token: printable ? 't' : Symbol('t'),
          zero: -0,
        };
        return { x: { type: filter, default: { value }, defaultValue: { optional: 2 } } };
      }
      const tag = new g.GraphQLDirective({
        name: 'tag', locations: [g.DirectiveLocation.FIELD], args: argument(),
      });
      const query = new g.GraphQLObjectType({
        name: 'Query',
        fields: {
          find: {
            type: g.GraphQLBoolean,
            args: argument(),
            resolve: (_, { x }) => Object.is(x.zero, -0) && x.list[0] === 7 &&
              x.token === (printable ? 't' : 'Symbol(t)') && !Object.hasOwn(x, 'optional'),
          },
        },
      });
      let schema = new g.GraphQLSchema({ query, directives: [tag] });
      if (schemaMode === 'rebuilt') schema = new g.GraphQLSchema(schema.toConfig());
      if (schemaMode === 'extended')
        schema = g.extendSchema(schema, g.parse('extend type Query { other: String }'));
      const expected = { list: [7], token: printable ? 't' : 'Symbol(t)', zero: -0 };
      const document = g.parse('{ find @tag }');
      const node = document.definitions[0].selectionSet.selections[0];
      const field = schema.getQueryType().getFields().find;
      for (let i = 0; i < 2; i++) {
        let x;
        assert.doesNotThrow(() => { x = g.getArgumentValues(field, node).x; });
        observe('argument', x);
        assert.deepEqual({ ...x }, expected);
        const directive = g.getDirectiveValues(schema.getDirective('tag'), node);
        observe('directive', directive?.x);
        assert.deepEqual({ ...directive?.x }, expected);
        const result = g.executeSync({ schema, document });
        observe('execution', result.data?.find);
        assert.equal(result.errors, undefined);
        assert.equal(result.data.find, true);
        observe('calls', calls);
        assert.equal(calls, 4);
      }
      if (printable) assert.ok(g.printSchema(schema).includes('list: [DARK]'));
      else assert.throws(() => g.printSchema(schema), /Invalid default value/);
    },
  });

  property({
    name: 'shim default histories',
    states: ['printed', 'standalone', 'executed', 'hooks'],
    ...matrix({
      source: ['null', '[1, 2]', '"printed"'],
      form: ['value', 'literal'],
      shape: ['scalar', 'singleton', 'list'],
      order: ['ESESP', 'SSEEP', 'PSEES', 'VEPSS'],
    }),
    draws: 0,
    predicate({ source, form, shape, order }, observe) {
      const calls = [];
      const token = new g.GraphQLScalarType({
        name: 'Token',
        coerceInputValue: raw => calls.push('input:' + raw),
        coerceInputLiteral: node => calls.push('literal:' + node.value),
        valueToLiteral(raw) {
          prints++;
          assert.equal(raw, 'x');
          return g.parseConstValue(source);
        },
      });
      let prints = 0;
      const type = shape === 'scalar' ? token : new g.GraphQLList(new g.GraphQLNonNull(token));
      const list = shape === 'list';
      const fallback = form === 'value'
        ? { value: list ? ['x'] : 'x' }
        : { literal: g.parseConstValue(list ? '["x"]' : '"x"') };
      const query = new g.GraphQLObjectType({
        name: 'Query',
        fields: { find: {
          type: g.GraphQLString,
          args: { x: { type, default: fallback } },
          resolve: (_, { x }) => JSON.stringify(x),
        } },
      });
      const schema = new g.GraphQLSchema({ query });
      const document = g.parse('{ find }');
      const field = query.getFields().find;
      const node = document.definitions[0].selectionSet.selections[0];
      let validated = false;
      let runtime;
      let printed = false;
      for (const action of order) {
        if (action === 'V' || action === 'E') validated = true;
        if (action === 'P') {
          printed = true;
          const leaf = form === 'value' ? source : '"x"';
          const sdl = g.printSchema(schema);
          observe('printed', sdl);
          assert.ok(sdl.includes(' = ' + (list ? '[' + leaf + ']' : leaf) + '): String'));
        } else if (action === 'V') {
          assert.deepEqual(g.validateSchema(schema), []);
        } else {
          runtime ??= validated ? 2 : 1;
          const expected = shape === 'scalar' ? runtime : [runtime];
          if (action === 'S') {
            const args = g.getArgumentValues(field, node);
            observe('standalone', args.x);
            assert.deepEqual(args.x, expected);
          } else {
            const result = g.executeSync({ schema, document });
            observe('executed', result.data?.find);
            assert.equal(result.errors, undefined);
            assert.equal(result.data.find, JSON.stringify(expected));
          }
        }
        observe('hooks', [action, calls.length, prints]);
        const count = Number(validated) + Number(runtime !== undefined);
        assert.deepEqual(calls, Array(count).fill(form === 'value' ? 'input:x' : 'literal:x'));
        assert.equal(prints, Number(printed && form === 'value'));
      }
    },
  });

  property({
    name: 'shim default list positions',
    states: ['standalone', 'executed', 'printed'],
    ...matrix({ position: [0, 1, 2], absent: ['undefined', 'hole', 'null'] }),
    draws: 0,
    predicate({ position, absent }, observe) {
      const value = [1, 2, 3];
      const expected = [...value];
      expected[position] = null;
      if (absent === 'hole') delete value[position];
      else value[position] = absent === 'undefined' ? undefined : null;
      const args = { x: { type: new g.GraphQLList(g.GraphQLInt), default: { value } } };
      const query = new g.GraphQLObjectType({
        name: 'Query',
        fields: { find: { type: g.GraphQLString, args, resolve: (_, { x }) => JSON.stringify(x) } },
      });
      const schema = new g.GraphQLSchema({ query });
      const document = g.parse('{ find }');
      const node = document.definitions[0].selectionSet.selections[0];
      const actual = g.getArgumentValues(query.getFields().find, node);
      observe('standalone', actual.x);
      assert.deepEqual(actual.x, expected);
      const result = g.executeSync({ schema, document });
      observe('executed', result.data?.find);
      assert.equal(result.data.find, JSON.stringify(expected));
      const sdl = g.printSchema(schema);
      observe('printed', sdl);
      assert.ok(sdl.includes(' = ' + JSON.stringify(expected).replaceAll(',', ', ') + ')'));
    },
  });

  property({
    name: 'shim invalid defaults',
    states: ['argument', 'directive'],
    ...matrix({
      form: ['value', 'literal'],
      invalid: ['required', 'unknown', 'empty', 'multiple', 'null'],
    }),
    draws: 0,
    predicate({ form, invalid }, observe) {
      const type = new g.GraphQLInputObjectType({
        name: 'Options',
        isOneOf: invalid !== 'required' && invalid !== 'unknown',
        fields: {
          a: { type: invalid === 'required' ? new g.GraphQLNonNull(g.GraphQLInt) : g.GraphQLInt },
          b: { type: g.GraphQLInt },
        },
      });
      const [value, source] = {
        required: [{ b: 1 }, '{ b: 1 }'],
        unknown: [{ c: 1 }, '{ c: 1 }'],
        empty: [{}, '{}'],
        multiple: [{ a: 1, b: 2 }, '{ a: 1, b: 2 }'],
        null: [{ a: null }, '{ a: null }'],
      }[invalid];
      const fallback = form === 'value' ? { value } : { literal: g.parseConstValue(source) };
      const args = { x: { type, default: fallback } };
      const query = new g.GraphQLObjectType({
        name: 'Query', fields: { find: { type: g.GraphQLInt, args } },
      });
      const tag = new g.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args });
      const node = g.parse('{ find @tag }').definitions[0].selectionSet.selections[0];
      assert.throws(() => g.getArgumentValues(query.getFields().find, node));
      observe('argument', invalid);
      assert.throws(() => g.getDirectiveValues(tag, node));
      observe('directive', invalid);
    },
  });
}
