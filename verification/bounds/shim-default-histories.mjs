// @ref LLP 0011#variable-and-argument-adaptation
import assert from 'node:assert/strict';
import * as g from '@gqqql/graphql-js';
import fc from 'fast-check';
import { combinations } from '../harness/combinations.mjs';
import { factors } from '../harness/property.mjs';

// @ref LLP 0021#generate-the-domain
function histories(domains, pins, sequence) {
  let id = 0;
  const axes = Object.entries(domains).map(([path, values], index) => {
    const axis = { path, index };
    axis.options = values.map((value, index) => ({ axis, index, value, id: id++ }));
    return axis;
  });
  const { vectors, verify } = combinations(axes);
  const examples = vectors.map(row => Object.fromEntries(
    axes.map((axis, i) => [axis.path, axis.options[row[i]].value]),
  ));
  const { arbitrary } = factors(domains);
  return {
    arbitrary: sequence
      ? fc.tuple(arbitrary, fc.array(fc.constantFrom(...sequence), { minLength: 1, maxLength: 6 }))
          .map(([row, steps]) => ({ ...row, steps }))
      : arbitrary,
    axes({ steps, ...row }) {
      return sequence ? { ...row, next: steps[0], last: steps.at(-1), length: steps.length } : row;
    },
    examples: [...pins, ...examples].map(row => sequence ? { ...row, steps: sequence } : row),
    draws: 128,
    verifyInputs(inputs) {
      verify(inputs.map(row => axes.map(axis => domains[axis.path].indexOf(row[axis.path]))));
    },
    outcome: (_, events) => events.map(event => event.value),
  };
}

function nested(depth, value) {
  while (depth--) value = [value];
  return value;
}

function brackets(depth, text) {
  return '['.repeat(depth) + text + ']'.repeat(depth);
}

function rebuild(schema, route) {
  if (route === 'extend') return g.extendSchema(schema, g.parse('extend type Query { extra: Int }'));
  if (route === 'sort') return g.lexicographicSortSchema(schema);
  if (route === 'config') return new g.GraphQLSchema(schema.toConfig());
  return schema;
}

export function defaultHistories(property, fixture, readers) {
  property({
    name: 'shim histories OneOf requests',
    states: ['standalone', 'dispatch', 'result'],
    ...histories({
      entry: ['executeSync', 'graphqlSync', 'execute', 'graphql'],
      operation: ['query', 'mutation'],
      source: ['provided', 'variable default', 'field default'],
      selection: ['skip', 'include', 'alias'],
      depth: [0, 1, 16, 33],
      member: ['single', 'list'],
      mapped: [null, false, 0, '', 7],
    }, [
      { entry: 'graphqlSync', operation: 'mutation', source: 'provided', selection: 'skip', depth: 0, member: 'single', mapped: null },
      { entry: 'executeSync', operation: 'query', source: 'variable default', selection: 'include', depth: 33, member: 'single', mapped: null },
      { entry: 'execute', operation: 'mutation', source: 'field default', selection: 'alias', depth: 1, member: 'single', mapped: null },
    ]),
    async predicate({ entry, operation, source, selection, depth, member, mapped }, observe) {
      const shade = new g.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: mapped } } });
      const list = member === 'list';
      const choice = new g.GraphQLInputObjectType({
        name: 'Choice', isOneOf: true, fields: { c: { type: list ? new g.GraphQLList(shade) : shade } },
      });
      const selected = { c: list ? ['DARK'] : 'DARK' };
      const expected = { c: list ? [mapped] : mapped };
      const fieldDefault = source === 'field default';
      let type = fieldDefault ? new g.GraphQLInputObjectType({
        name: 'Outer', fields: { pick: { type: choice, default: { value: selected } } },
      }) : choice;
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const calls = [];
      const fields = {
        marker: { type: g.GraphQLBoolean, resolve: () => { calls.push('marker'); return true; } },
        find: { type: g.GraphQLString, args: { x: { type } }, resolve: (_, { x }) => {
          calls.push('find');
          return JSON.stringify(x);
        } },
      };
      const schema = new g.GraphQLSchema({
        query: new g.GraphQLObjectType({ name: 'Query', fields }),
        mutation: new g.GraphQLObjectType({ name: 'Mutation', fields }),
      });
      const literal = brackets(depth, list ? '{c:[DARK]}' : '{c:DARK}');
      const fallback = source === 'variable default' ? ' = ' + literal : '';
      const suffix = selection === 'skip' ? ' @skip(if: true)' : selection === 'alias' ? ' other: find(x:$x)' : '';
      const text = operation + '($x:' + type + fallback + ') { marker find(x:$x)' + suffix + ' }';
      const document = g.parse(text);
      const variableValues = fallback ? {} : { x: nested(depth, fieldDefault ? {} : selected) };
      const invalid = !list && mapped === null;
      const value = JSON.stringify(nested(depth, fieldDefault ? { pick: expected } : expected));
      assert.deepEqual(g.validate(schema, document), []);
      const read = g.getVariableValues(schema, document.definitions[0].variableDefinitions, variableValues);
      observe('standalone', !!read.errors);
      if (invalid) assert.equal(read.errors?.length, 1);
      else assert.equal(JSON.stringify(read.variableValues.coerced.x), value);
      const response = await g[entry]({ schema, source: text, document, variableValues });
      observe('dispatch', calls);
      observe('result', response.errors?.length ?? 0);
      if (invalid) {
        assert.deepEqual(calls, []);
        assert.equal(response.data, undefined);
        assert.equal(response.errors?.length, 1);
        assert.equal(response.errors[0].path, undefined);
        assert.ok(response.errors[0].message.includes('OneOf'));
      } else {
        assert.equal(response.errors, undefined);
        assert.equal(response.data.marker, true);
        assert.equal(response.data.find, selection === 'skip' ? undefined : value);
        if (selection === 'alias') assert.equal(response.data.other, value);
      }
    },
  });

  property({
    name: 'shim histories nested edits',
    states: ['warm', 'edit', 'read', 'execute'],
    ...histories({
      warm: ['argument', 'directive', 'legacy', 'execution', 'cold'],
      list: [false, true],
      depth: [0, 1, 3],
      first: ['helper', 'validate', 'execute'],
      edit: ['value', 'literal', 'legacy', 'clear'],
      copy: ['same', 'extend', 'sort', 'config'],
      omitted: [true, false],
    }, [
      { warm: 'argument', list: false, depth: 0, first: 'helper', edit: 'value', copy: 'same', omitted: true },
      { warm: 'directive', list: true, depth: 1, first: 'execute', edit: 'legacy', copy: 'sort', omitted: false },
    ], ['literal', 'value', 'legacy', 'clear']),
    predicate({ warm, list, depth, first, edit, copy, omitted, steps }, observe) {
      let types = 'input Box0 { n: Int = 1 } ';
      for (let i = 1; i <= depth; i++) types += 'input Box' + i + ' { child: Box' + (i - 1) + ' = {} } ';
      const arg = 'x:' + brackets(+list, 'Box' + depth) + '=' + brackets(+list, '{}');
      const schema = g.buildSchema(types + 'directive @tag(' + arg + ') on FIELD type Query { find(' + arg + '): String }');
      const find = schema.getQueryType().getFields().find;
      find.resolve = (_, { x }) => JSON.stringify(x);
      const read = readers(schema, omitted);
      const expected = n => {
        let value = n === undefined ? {} : { n };
        for (let i = 0; i < depth; i++) value = { child: value };
        return JSON.stringify(nested(+list, value));
      };
      if (warm === 'legacy') assert.equal(JSON.stringify(find.args[0].defaultValue), expected(1));
      else if (warm === 'execution') assert.equal(read.execution().data.find, expected(1));
      else if (warm !== 'cold') assert.equal(JSON.stringify(read[warm]().x), expected(1));
      observe('warm', warm);
      const field = schema.getType('Box0').getFields().n;
      for (const step of [edit, ...steps]) {
        if (step === 'legacy' || step === 'clear') {
          field.default = undefined;
          field.defaultValue = step === 'clear' ? undefined : 4;
        } else field.default = step === 'value' ? { value: 0 } : { literal: g.parseConstValue('3') };
        const target = expected({ legacy: 4, value: 0, literal: 3 }[step]);
        observe('edit', step);
        if (first === 'validate') assert.deepEqual(g.validateSchema(schema), []);
        if (first === 'execute') assert.equal(read.execution().data.find, target);
        for (const view of copy === 'same' ? [schema] : [schema, rebuild(schema, copy)]) {
          const current = view === schema ? read : readers(view, omitted);
          assert.equal(JSON.stringify(view.getQueryType().getFields().find.args[0].defaultValue), target);
          for (const key of ['argument', 'directive']) {
            const actual = JSON.stringify(current[key]().x);
            observe('read', [key, actual]);
            assert.equal(actual, target);
          }
          const result = current.execution();
          observe('execute', result.data?.find);
          assert.equal(result.errors, undefined);
          assert.equal(result.data.find, target);
        }
      }
    },
  });

  property({
    name: 'shim histories interleaved edits',
    states: ['warm', 'project', 'fallback', 'execution', 'explicit', 'edited'],
    ...histories({
      override: ['none', 'value', 'literal'],
      write: ['direct', 'iterator', 'accessor', 'shadow', 'chain'],
      warm: ['both', 'cold', 'argument', 'directive'],
      copy: ['same', 'extend', 'sort'],
      first: ['execute', 'print', 'validate', 'helper', 'sort', 'extend'],
      clear: ['before', 'after'],
      order: ['earlier', 'later'],
      list: [false, true],
      legacy: [false, true],
      omitted: [true, false],
    }, [
      { override: 'value', write: 'direct', warm: 'both', copy: 'same', first: 'execute', clear: 'before', order: 'earlier', list: false, legacy: false, omitted: true },
      { override: 'none', write: 'iterator', warm: 'cold', copy: 'same', first: 'execute', clear: 'after', order: 'earlier', list: false, legacy: false, omitted: true },
      { override: 'literal', write: 'shadow', warm: 'both', copy: 'extend', first: 'validate', clear: 'before', order: 'earlier', list: true, legacy: false, omitted: false },
      { override: 'value', write: 'direct', warm: 'both', copy: 'sort', first: 'helper', clear: 'after', order: 'later', list: false, legacy: false, omitted: true },
      { override: 'none', write: 'iterator', warm: 'both', copy: 'same', first: 'extend', clear: 'before', order: 'earlier', list: false, legacy: false, omitted: true },
      { override: 'none', write: 'iterator', warm: 'cold', copy: 'same', first: 'helper', clear: 'before', order: 'earlier', list: false, legacy: false, omitted: true },
      { override: 'none', write: 'chain', warm: 'cold', copy: 'same', first: 'sort', clear: 'before', order: 'earlier', list: false, legacy: false, omitted: true },
    ]),
    predicate({ override, write, warm, copy, first, clear, order, list, legacy, omitted }, observe) {
      const fields = 'a: Int = 1 b: [Int] = [0] m: [Int] = [0] z: Int = 1';
      const key = order === 'earlier' ? 'a' : 'z';
      const arg = 'x:' + brackets(+list, 'Box') + '=' + brackets(+list, '{}');
      let schema = g.buildSchema('input Box { ' + fields + ' } directive @tag(' + arg +
        ') on FIELD type Query { find(' + arg + '): String }');
      const owners = () => [schema.getQueryType().getFields().find.args[0], schema.getDirective('tag').args[0]];
      const wrap = value => nested(+list, value);
      const pair = value => {
        const item = list ? value[0] : value;
        return [item[key], item.m[0]];
      };
      schema.getQueryType().getFields().find.resolve = (_, { x }) => JSON.stringify(pair(x));
      for (const owner of owners()) {
        if (warm === 'both') assert.deepEqual(pair(owner.defaultValue), [1, 0]);
        if (override === 'value') owner.default = { value: wrap({ a: 8, z: 8, m: [8] }) };
        if (override === 'literal') owner.default = { literal: g.parseConstValue(brackets(+list, '{a:8,z:8,m:[8]}')) };
      }
      schema = rebuild(schema, copy);
      let read = readers(schema, omitted);
      for (const [i, owner] of owners().entries()) {
        if (warm === 'both' || warm === ['argument', 'directive'][i]) assert.deepEqual(pair(owner.defaultValue), [1, 0]);
      }
      observe('warm', warm);
      const explicit = wrap({ a: 9, z: 9, m: [9] });
      const restore = () => {
        for (const owner of owners()) {
          if (legacy) owner.defaultValue = explicit;
          if (override !== 'none' || legacy) owner.default = undefined;
        }
      };
      const box = schema.getType('Box').getFields();
      const target = box[key];
      target.default = { value: 2 };
      let calls = 0;
      let iterations = 0;
      function edit() {
        calls++;
        target.default = { value: 3 };
      }
      function* iterate() {
        iterations++;
        if (write === 'chain') {
          box.b.default = { value: { *[Symbol.iterator]() { edit(); yield 5; } } };
        } else if (write !== 'accessor') edit();
        yield 4;
      }
      if (write === 'shadow') iterate.call = null;
      const iterable = write === 'accessor' ? { get [Symbol.iterator]() { edit(); return iterate; } } : { [Symbol.iterator]: iterate };
      if (write === 'direct') edit();
      box.m.default = { value: write === 'direct' ? [4] : iterable };
      if (clear === 'before') restore();
      if (first === 'helper') read.argument();
      if (first === 'extend' || first === 'sort') {
        assert.doesNotThrow(() => {
          schema = first === 'extend'
            ? g.extendSchema(schema, g.parse('extend type Query { after: Int }'))
            : g.lexicographicSortSchema(schema);
        });
        read = readers(schema, omitted);
      } else if (first === 'print') assert.doesNotThrow(() => g.printSchema(schema));
      else if (first === 'validate') assert.deepEqual(g.validateSchema(schema), []);
      else assert.equal(read.execution().errors, undefined);
      observe('project', [first, calls]);
      assert.equal(calls, 1);
      if (clear === 'after') restore();
      const expected = legacy ? [9, 9] : [3, 4];
      for (let i = 0; i < 2; i++) {
        for (const [j, owner] of owners().entries()) {
          const x = read[['argument', 'directive'][j]]().x;
          observe('fallback', [j, pair(x)]);
          assert.deepEqual(pair(x), expected);
          assert.deepEqual(pair(owner.defaultValue), expected);
          if (legacy) assert.equal(x, explicit);
        }
        const result = read.execution();
        observe('execution', result.data?.find);
        assert.equal(result.errors, undefined);
        assert.equal(result.data.find, JSON.stringify(expected));
        assert.equal(calls, 1);
      }
      // NOTE(@kitten): An explicit object exposes edits hidden by a legacy argument fallback.
      const document = g.parse('{find(x:' + brackets(+list, '{}') + ')}');
      const actual = g.executeSync({ schema, document });
      observe('explicit', actual.data?.find);
      assert.equal(actual.data?.find, '[3,4]');
      for (const view of [schema, g.lexicographicSortSchema(schema)]) {
        const fields = view.getType('Box').getFields();
        for (const next of [0, 6]) {
          fields[key].default = { value: next };
          const edited = readers(view, omitted);
          const target = legacy ? [9, 9] : [next, 4];
          const result = edited.execution();
          observe('edited', result.data?.find);
          assert.equal(result.data?.find, JSON.stringify(target));
          if (!legacy) {
            const printed = g.printSchema(view).replace(/\s/g, '');
            const fallback = 'x:' + brackets(+list, 'Box') + '=' + brackets(+list, '{}');
            assert.ok(printed.includes('find(' + fallback + ')'));
            assert.ok(printed.includes('@tag(' + fallback + ')'));
          }
          for (const [reader, site] of [
            ['argument', view.getQueryType().getFields().find], ['directive', view.getDirective('tag')],
          ]) {
            const x = edited[reader]().x;
            assert.deepEqual(pair(x), target);
            assert.deepEqual(pair(site.args[0].defaultValue), target);
            if (legacy) assert.equal(x, explicit);
          }
          assert.equal(g.executeSync({ schema: view, document }).data?.find, JSON.stringify([next, 4]));
        }
      }
      assert.equal(iterations, write === 'direct' ? 0 : 1);
    },
  });

  property({
    name: 'shim histories iterable positions',
    states: ['initial', 'read', 'replay'],
    ...histories({
      kind: ['repeated', 'single', 'array', 'getter'],
      shape: ['fields', 'items', 'branches'],
      site: ['field', 'directive'],
      copy: ['same', 'sort', 'extend'],
      repair: [false, true],
      first: ['reader', 'schema'],
    }, [
      { kind: 'repeated', shape: 'fields', site: 'field', copy: 'same', repair: false, first: 'reader' },
      { kind: 'array', shape: 'branches', site: 'directive', copy: 'sort', repair: true, first: 'schema' },
    ]),
    predicate({ kind, shape, site, copy, repair, first }, observe) {
      let calls = 0;
      function* iterate() { yield ++calls; }
      const shared = kind === 'single' ? iterate() : kind === 'array' ? [99] : {};
      if (kind === 'getter') Object.defineProperty(shared, Symbol.iterator, { get: () => iterate });
      else if (kind !== 'single') shared[Symbol.iterator] = iterate;
      const list = new g.GraphQLList(g.GraphQLInt);
      const pair = new g.GraphQLInputObjectType({ name: 'Pair', fields: { z: { type: list }, a: { type: list } } });
      const fields = { z: shared, a: shared };
      const value = shape === 'fields' ? fields : shape === 'items' ? [shared, shared] : [fields, fields];
      const type = shape === 'fields' ? pair : new g.GraphQLList(shape === 'items' ? list : pair);
      const color = new g.GraphQLEnumType({ name: 'Color', values: { RED: { value: 7 } } });
      const box = new g.GraphQLInputObjectType({ name: 'Box', fields: { data: { type }, shade: { type: color } } });
      const args = { x: { type: box, default: { value: { data: value, shade: repair ? 'YELLOW' : 'RED' } } } };
      const query = new g.GraphQLObjectType({ name: 'Query', fields: {
        find: { type: g.GraphQLString, args: site === 'field' ? args : {}, resolve: (_, { x }) => JSON.stringify(x) },
      } });
      const tag = new g.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args: site === 'directive' ? args : {} });
      const original = new g.GraphQLSchema({ query, directives: [tag], assumeValid: repair });
      const read = schema => readers(schema)[site === 'field' ? 'argument' : 'directive']().x;
      if (first === 'reader') {
        if (repair) assert.throws(() => read(original), g.GraphQLError);
        else read(original);
      }
      assert.deepEqual(g.validateSchema(original), []);
      const length = shape === 'branches' ? 4 : 2;
      const expectedCalls = kind === 'single' ? 1 : length;
      observe('initial', calls);
      assert.equal(calls, expectedCalls);
      let schema = copy === 'extend' ? g.extendSchema(original, g.parse('extend type Query { more:Int }'), { assumeValid: repair })
        : rebuild(original, copy);
      if (repair) schema = g.extendSchema(schema, g.parse('extend enum Color { YELLOW }'));
      const next = i => kind === 'single' && i > 1 ? [] : [i];
      const row = i => ({ z: next(i), a: next(i + 1) });
      const expected = { data: shape === 'fields' ? row(1) : shape === 'items' ? [next(1), next(2)] : [row(1), row(3)], shade: repair ? 'YELLOW' : 7 };
      for (const stage of ['read', 'replay']) {
        const actual = JSON.parse(JSON.stringify(read(schema)));
        observe(stage, actual);
        assert.deepEqual(actual, expected);
        if (site === 'field') assert.deepEqual(JSON.parse(readers(schema).execution().data.find), expected);
        assert.equal(calls, expectedCalls);
      }
    },
  });

  property({
    name: 'shim histories composite identity',
    states: ['helper', 'resolver', 'isolation'],
    ...histories({
      form: ['value', 'literal'],
      kind: ['int', 'enum', 'scalar'],
      wrap: ['object', 'list', 'singleton', 'nested'],
      site: ['argument', 'input'],
      first: ['helper', 'execution'],
      copy: ['same', 'sort', 'extend', 'config'],
      omitted: [true, false],
    }, [
      { form: 'value', kind: 'int', wrap: 'object', site: 'argument', first: 'helper', copy: 'same', omitted: true },
      { form: 'literal', kind: 'enum', wrap: 'nested', site: 'input', first: 'execution', copy: 'sort', omitted: false },
      { form: 'value', kind: 'int', wrap: 'list', site: 'argument', first: 'helper', copy: 'extend', omitted: true },
      { form: 'literal', kind: 'enum', wrap: 'singleton', site: 'argument', first: 'helper', copy: 'same', omitted: true },
    ]),
    predicate({ form, kind, wrap, site, first, copy, omitted }, observe) {
      const color = new g.GraphQLEnumType({ name: 'Color', values: { RED: { value: 0 } } });
      const token = new g.GraphQLScalarType({ name: 'Token', coerceInputValue: () => 0, coerceInputLiteral: () => 0 });
      const scalar = { int: g.GraphQLInt, enum: color, scalar: token }[kind];
      const object = wrap === 'object' || wrap === 'nested';
      let type = object ? new g.GraphQLInputObjectType({ name: 'Box', fields: { n: { type: scalar } } }) : scalar;
      const depth = wrap === 'object' ? 0 : wrap === 'nested' ? 17 : 1;
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const count = wrap === 'singleton' ? 0 : depth;
      const raw = kind === 'enum' ? 'RED' : 0;
      const value = nested(count, object ? { n: raw } : raw);
      const source = brackets(count, object ? '{n:' + raw + '}' : String(raw));
      const item = { type, default: form === 'value' ? { value } : { literal: g.parseConstValue(source) } };
      const x = site === 'argument' ? item : {
        type: new g.GraphQLInputObjectType({ name: 'Outer', fields: { child: item } }), default: { value: {} },
      };
      const pick = x => site === 'argument' ? x : x.child;
      const original = fixture(x);
      const schema = rebuild(original, copy);
      const received = [];
      const field = schema.getQueryType().getFields().find;
      field.resolve = (_, { x }) => { received.push(pick(x)); return 'ok'; };
      const read = readers(schema, omitted);
      if (first === 'execution') assert.equal(read.execution().data?.find, 'ok');
      const expected = n => nested(depth, object ? { n } : n);
      const arg = pick(read.argument().x);
      const directive = pick(read.directive().x);
      observe('helper', arg === pick(read.argument().x));
      assert.deepEqual(JSON.parse(JSON.stringify(arg)), expected(0));
      assert.equal(pick(read.argument().x), arg);
      assert.equal(pick(read.directive().x), directive);
      if (site === 'argument') assert.notEqual(arg, directive);
      else assert.equal(arg, directive);
      for (let i = 0; i < 2; i++) assert.equal(read.execution().data?.find, 'ok');
      observe('resolver', received.length);
      for (const actual of received) assert.equal(actual, arg);
      if (copy === 'sort' || copy === 'extend') assert.notEqual(pick(readers(original).argument().x), arg);
      if (kind === 'enum') {
        schema.getType('Color').getValue('RED').value = 4;
        const fresh = pick(read.argument().x);
        assert.notEqual(fresh, arg);
        assert.deepEqual(JSON.parse(JSON.stringify(fresh)), expected(4));
        assert.equal(read.execution().data?.find, 'ok');
        assert.equal(received.at(-1), fresh);
      }
      const supplied = site === 'argument' ? source : '{child:' + source + '}';
      const explicit = g.executeSync({ schema, document: g.parse('{find(x:' + supplied + ')}') });
      assert.equal(explicit.data?.find, 'ok');
      observe('isolation', received.at(-1) === arg);
      assert.notEqual(received.at(-1), arg);
    },
  });

  property({
    name: 'shim histories omitted SDL composites',
    states: ['helper', 'execution', 'change'],
    ...histories({
      form: ['value', 'literal'],
      depth: [0, 1, 16, 17],
      child: ['object', 'objects', 'list', 'singleton', 'enum', 'scalar'],
      first: ['helper', 'execution'],
      copy: ['same', 'sort', 'extend', 'config'],
      absent: [true, false],
    }, [
      { form: 'value', depth: 0, child: 'object', first: 'helper', copy: 'same', absent: true },
      { form: 'literal', depth: 0, child: 'singleton', first: 'execution', copy: 'same', absent: false },
      { form: 'literal', depth: 17, child: 'list', first: 'execution', copy: 'sort', absent: true },
    ]),
    predicate({ form, depth, child, first, copy, absent }, observe) {
      const [definition, expected] = {
        object: ['Inner = {}', { n: 1 }],
        objects: ['[Inner!]! = [{}]', [{ n: 1 }]],
        list: ['[Int] = [1]', [1]],
        singleton: ['[Boolean!]! = true', [true]],
        scalar: ['[Token] = 1', [1]],
        enum: ['[Color] = [RED]', ['RED']],
      }[child];
      const type = brackets(depth, 'Outer');
      const original = g.buildSchema(
        'input Inner { n: Int = 1 } enum Color { RED } ' + (child === 'scalar' ? 'scalar Token ' : '') +
        'input Outer { child: ' + definition + ' } type Query { find(x: ' + type + '): Int } ' +
        'directive @tag(x: ' + type + ') on FIELD',
      );
      const input = form === 'value' ? { value: nested(depth, {}) }
        : { literal: g.parseConstValue(brackets(depth, '{}')) };
      original.getQueryType().getFields().find.args[0].default = input;
      original.getDirective('tag').args[0].default = input;
      const schema = rebuild(original, copy);
      const find = schema.getQueryType().getFields().find;
      const tag = schema.getDirective('tag');
      const document = g.parse(absent ? '{ find @tag }' : '{ find(x:$x) @tag(x:$x) }');
      const node = document.definitions[0].selectionSet.selections[0];
      const read = () => g.getArgumentValues(find, node).x;
      const directive = () => g.getDirectiveValues(tag, node).x;
      const pick = x => {
        for (let i = 0; i < depth; i++) x = x[0];
        return x.child;
      };
      let received;
      find.resolve = (_, { x }) => { received = x; return 1; };
      const run = () => {
        const result = g.executeSync({ schema, document });
        assert.equal(result.errors, undefined);
        assert.equal(result.data.find, 1);
        return received;
      };
      const initial = first === 'helper' ? read() : run();
      const inner = pick(initial);
      assert.deepEqual(JSON.parse(JSON.stringify(inner)), expected);
      const other = directive();
      assert.notEqual(other, initial);
      assert.equal(directive(), other);
      assert.equal(pick(other), inner);
      observe('helper', read() === initial);
      assert.equal(read(), initial);
      observe('execution', run() === initial);
      assert.equal(received, initial);
      assert.equal(pick(run()), inner);
      if (copy === 'config') {
        observe('change', 'unchanged');
        return;
      }
      let next;
      if (child === 'object' || child === 'objects') {
        schema.getType('Inner').getFields().n.default = { value: 2 };
        next = child === 'object' ? { n: 2 } : [{ n: 2 }];
      } else if (child === 'enum') {
        schema.getType('Color').getValue('RED').value = 2;
        next = [2];
      } else {
        next = child === 'singleton' ? [false] : [2];
        schema.getType('Outer').getFields().child.default = { value: next };
      }
      const changed = first === 'helper' ? run() : read();
      observe('change', changed !== initial);
      assert.notEqual(changed, initial);
      assert.notEqual(pick(changed), inner);
      assert.deepEqual(JSON.parse(JSON.stringify(pick(changed))), next);
      assert.equal(read(), changed);
      assert.equal(run(), changed);
      assert.equal(pick(directive()), pick(changed));
    },
  });

  property({
    name: 'shim histories validation repairs',
    states: ['first', 'validate', 'stable', 'recovered'],
    ...histories({
      site: ['input', 'argument', 'directive'],
      first: ['validate', 'execute', 'print', 'extend', 'sort', 'introspect'],
      bad: ['value', 'literal'],
      repair: ['value', 'literal', 'legacy'],
      trigger: ['iterator', 'accessor', 'chain'],
      remaining: ['none', 'int', 'scalar', 'both'],
      copy: ['same', 'sort', 'extend'],
      warm: [true, false],
    }, [
      { first: 'validate', site: 'input', bad: 'value', repair: 'value', trigger: 'iterator', remaining: 'none', copy: 'same', warm: false },
      { first: 'validate', site: 'argument', bad: 'value', repair: 'literal', trigger: 'chain', remaining: 'both', copy: 'sort', warm: true },
      { first: 'execute', site: 'input', bad: 'value', repair: 'value', trigger: 'iterator', remaining: 'none', copy: 'same', warm: false },
    ]),
    predicate({ first, site, bad, repair, trigger, remaining, copy, warm }, observe) {
      const schema = rebuild(g.buildSchema(
        'scalar Token directive @tag(a: Int = 1, b: [Int], z: [Int]) on FIELD ' +
        'input Box { a: Int = 1 b: [Int] z: [Int] } ' +
        'type Query { find(a: Int = 1, b: [Int], z: [Int], x: Box = {}): Int other(n: Int, t: Token): Int }',
      ), copy);
      const query = schema.getQueryType().getFields();
      const byName = owner => Object.fromEntries(owner.args.map(arg => [arg.name, arg]));
      const { a, b, z } = site === 'input' ? schema.getType('Box').getFields()
        : byName(site === 'directive' ? schema.getDirective('tag') : query.find);
      const { n, t } = byName(query.other);
      schema.getType('Token').coerceInputValue = value => value === 'bad' ? undefined : value;
      if (warm) assert.deepEqual(g.validateSchema(schema), []);
      const expected = [];
      if (remaining === 'int' || remaining === 'both') {
        n.default = { value: 'bad' };
        expected.push('Query.other(n:)');
      }
      if (remaining === 'scalar' || remaining === 'both') {
        t.default = { value: 'bad' };
        expected.push('Query.other(t:)');
      }
      a.default = bad === 'value' ? { value: 'bad' } : { literal: g.parseConstValue('"bad"') };
      let calls = 0;
      function fix() {
        calls++;
        if (repair === 'legacy') {
          a.default = undefined;
          a.defaultValue = 2;
        } else a.default = repair === 'value' ? { value: 2 } : { literal: g.parseConstValue('2') };
      }
      function* iterate() {
        if (trigger === 'chain') b.default = { value: { *[Symbol.iterator]() { fix(); yield 3; } } };
        else if (trigger === 'iterator') fix();
        yield 5;
      }
      z.default = { value: trigger === 'accessor'
        ? { get [Symbol.iterator]() { fix(); return iterate; } } : { [Symbol.iterator]: iterate } };
      if (first !== 'validate') {
        const project = () => {
          if (first === 'execute') return g.executeSync({ schema, document: g.parse('{find}') });
          if (first === 'print') return g.printSchema(schema);
          if (first === 'introspect') return g.introspectionFromSchema(schema);
          return first === 'extend' ? g.extendSchema(schema, g.parse('extend type Query { more: Int }')) : rebuild(schema, first);
        };
        if (remaining === 'int' || remaining === 'both' || (first === 'execute' && remaining === 'scalar')) {
          assert.throws(project);
        } else {
          let result;
          assert.doesNotThrow(() => { result = project(); });
          if (first === 'execute') assert.equal(result.errors, undefined);
          if (first === 'sort' || first === 'extend') assert.ok(g.printSchema(result).includes('a: Int = 2'));
        }
        assert.equal(calls, 1);
      }
      observe('first', first);
      for (const stage of ['validate', 'stable']) {
        const errors = g.validateSchema(schema);
        observe(stage, errors.map(error => error.message));
        assert.equal(calls, 1);
        assert.equal(errors.length, expected.length);
        for (const name of expected) assert.ok(errors.some(error => error.message.includes(name)));
      }
      n.default = t.default = { value: 1 };
      assert.deepEqual(g.validateSchema(schema), []);
      const node = g.parse('{find @tag}').definitions[0].selectionSet.selections[0];
      const args = site === 'directive' ? g.getDirectiveValues(schema.getDirective('tag'), node) : g.getArgumentValues(query.find, node);
      const value = site === 'input' ? args.x.a : args.a;
      observe('recovered', value);
      assert.equal(value, 2);
      assert.equal(calls, 1);
    },
  });

  property({
    name: 'shim histories legacy composites',
    states: ['identity', 'resolver', 'projection'],
    ...histories({
      kind: ['object', 'array', 'objects', 'member'],
      missing: ['undefined', 'hole', 'null', 'value'],
      index: [0, 1, 2],
      copy: ['same', 'sort', 'extend', 'config'],
      omitted: [true, false],
      leaf: ['enum', 'int'],
    }, [
      { kind: 'object', missing: 'undefined', index: 0, copy: 'same', omitted: true, leaf: 'int' },
      { kind: 'array', missing: 'hole', index: 1, copy: 'same', omitted: true, leaf: 'int' },
    ]),
    predicate({ kind, missing, index, copy, omitted, leaf }, observe) {
      const scalar = leaf === 'int' ? g.GraphQLInt : new g.GraphQLEnumType({
        name: 'Shade', values: { DARK: { value: 7 }, ZERO: { value: 0 } },
      });
      const list = new g.GraphQLList(scalar);
      const box = new g.GraphQLInputObjectType({
        name: 'Box', fields: { n: { type: scalar }, ns: { type: list } },
      });
      const raw = [7, 0, 7];
      if (missing === 'hole') delete raw[index];
      else if (missing !== 'value') raw[index] = missing === 'null' ? null : undefined;
      const print = v => v === null || leaf === 'int' ? v : v === 7 ? 'DARK' : 'ZERO';
      const items = raw.filter(item => item !== undefined).map(print);
      const object = i => Object.hasOwn(raw, i) ? { n: raw[i] } : {};
      const external = i => raw[i] === undefined ? {} : { n: print(raw[i]) };
      const [type, original, printed] = {
        object: [box, object(index), external(index)],
        array: [list, raw, items],
        objects: [new g.GraphQLList(box), raw.map((_, i) => object(i)), raw.flatMap((_, i) => [external(i)])],
        member: [box, { ns: raw }, { ns: items }],
      }[kind];
      const schema = rebuild(fixture({ type, defaultValue: original }), copy);
      schema.getQueryType().getFields().find.resolve = (_, args) => String(args.x === original);
      const read = readers(schema, omitted);
      for (const key of ['argument', 'directive']) {
        const same = read[key]().x === original;
        observe('identity', [key, same]);
        assert.equal(same, true);
      }
      const result = read.execution();
      observe('resolver', result.data?.find);
      assert.equal(result.data?.find, 'true');
      const literal = g.introspectionFromSchema(schema).__schema.types.find(t => t.name === 'Query').fields[0].args[0].defaultValue;
      observe('projection', literal);
      assert.ok(literal && g.printSchema(schema).includes(' = ' + literal));
      assert.equal(JSON.stringify(g.valueFromASTUntyped(g.parseConstValue(literal))), JSON.stringify(printed));
    },
  });

  property({
    name: 'shim histories iterable hosts',
    states: ['read', 'execution', 'print', 'calls'],
    ...histories({
      host: ['array', 'record', 'set'],
      method: ['shadow', 'plain', 'inherited', 'getter'],
      depth: [0, 1, 3],
      first: ['print', 'execute', 'helper'],
      kind: ['scalar', 'list'],
      copy: ['same', 'extend', 'sort'],
      length: [0, 1, 3],
    }, [
      { host: 'array', method: 'shadow', depth: 0, first: 'helper', kind: 'list', copy: 'same', length: 1 },
      { host: 'record', method: 'shadow', depth: 1, first: 'print', kind: 'scalar', copy: 'same', length: 3 },
    ]),
    predicate({ host, method, depth, first, kind, copy, length }, observe) {
      const raw = host === 'array' ? [99] : host === 'set' ? new Set([99]) : { n: 99 };
      const expected = nested(depth, [0, 3, -5].slice(0, length));
      let calls = 0;
      function* iterate() {
        calls++;
        assert.equal(this, raw);
        yield* [0, 3, -5].slice(0, length);
      }
      if (method === 'shadow') iterate.call = null;
      if (method === 'getter') Object.defineProperty(raw, Symbol.iterator, { get: () => iterate });
      else if (method === 'inherited') {
        const proto = Object.create(Object.getPrototypeOf(raw));
        proto[Symbol.iterator] = iterate;
        Object.setPrototypeOf(raw, proto);
      } else raw[Symbol.iterator] = iterate;
      const opaque = kind === 'scalar';
      let type = opaque ? new g.GraphQLScalarType({ name: 'Token', coerceInputValue: x => x }) : new g.GraphQLList(g.GraphQLInt);
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const schema = rebuild(fixture({ type, default: { value: nested(depth, raw) } }), copy);
      function matches(value) {
        if (!opaque) return JSON.stringify(value) === JSON.stringify(expected);
        for (let i = 0; i < depth; i++) value = value[0];
        return value === raw;
      }
      schema.getQueryType().getFields().find.resolve = (_, { x }) => String(matches(x));
      const read = readers(schema);
      function print() {
        const sdl = g.printSchema(schema);
        const text = g.introspectionFromSchema(schema).__schema.types.find(t => t.name === 'Query').fields[0].args[0].defaultValue;
        observe('print', text);
        assert.ok(sdl.includes(' = ' + text));
        assert.deepEqual(g.valueFromASTUntyped(g.parseConstValue(text)), expected);
      }
      function execute() {
        const result = read.execution();
        observe('execution', result.data?.find);
        assert.equal(result.data?.find, 'true');
      }
      if (first === 'print') print();
      if (first === 'execute') execute();
      for (const key of ['argument', 'directive']) {
        let value;
        assert.doesNotThrow(() => { value = read[key]().x; });
        observe('read', [key, matches(value)]);
        assert.ok(matches(value));
      }
      execute();
      print();
      observe('calls', calls);
      assert.equal(calls, 2);
    },
  });

  property({
    name: 'shim histories mapped fallbacks',
    states: ['validation', 'standalone', 'execution', 'print'],
    ...histories({
      kind: ['enum', 'scalar'],
      form: ['value', 'literal', 'legacy'],
      mapped: [false, 0, '', 7],
      wrap: ['direct', 'list', 'nested', 'omitted'],
      copy: ['same', 'config', 'extend', 'sort'],
      first: ['execution', 'helper', 'validation', 'print'],
      provided: ['omitted', 'missing', 'null'],
    }, []),
    predicate({ kind, form, mapped, wrap, copy, first, provided }, observe) {
      const scalar = kind === 'scalar';
      const token = scalar ? new g.GraphQLScalarType({
        name: 'Token',
        coerceInputValue: raw => raw === 'external' ? mapped : undefined,
        coerceInputLiteral: node => node.value === 'literal' ? mapped : undefined,
        coerceOutputValue: value => { assert.equal(value, mapped); return 'legacy'; },
      }) : new g.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: mapped } } });
      const raw = scalar ? 'external' : 'DARK';
      const text = scalar ? '"literal"' : 'DARK';
      function config(type, value, source, internal) {
        if (form === 'legacy') return { type, defaultValue: internal };
        const fallback = form === 'literal' ? { literal: g.parseConstValue(source) } : { value };
        return { type, default: fallback, defaultValue: 'shadow' };
      }
      let arg = config(token, raw, text, mapped);
      let expected = mapped;
      if (wrap === 'list') {
        expected = [mapped];
        arg = config(new g.GraphQLList(token), [raw], '[' + text + ']', expected);
      } else if (wrap === 'nested' || wrap === 'omitted') {
        const omitted = wrap === 'omitted';
        const box = new g.GraphQLInputObjectType({ name: 'Box', fields: { v: omitted ? arg : { type: token } } });
        expected = { v: mapped };
        arg = omitted ? { type: box, default: { value: {} } } : config(box, { v: raw }, '{v:' + text + '}', expected);
      }
      const schema = rebuild(fixture(arg), copy);
      const read = readers(schema, provided !== 'missing');
      const nullable = provided === 'null';
      const document = g.parse('{find(x:null) @tag(x:null)}');
      const node = document.definitions[0].selectionSet.selections[0];
      const target = JSON.stringify(nullable ? null : expected);
      const actions = {
        validation() {
          const errors = g.validateSchema(schema);
          observe('validation', errors.length);
          assert.deepEqual(errors, []);
        },
        execution() {
          const result = nullable ? g.executeSync({ schema, document }) : read.execution();
          observe('execution', result.data?.find);
          assert.equal(result.data?.find, target);
        },
        helper() {
          const values = nullable ? [
            g.getArgumentValues(schema.getQueryType().getFields().find, node),
            g.getDirectiveValues(schema.getDirective('tag'), node),
          ] : [read.argument(), read.directive()];
          for (const { x } of values) {
            observe('standalone', JSON.stringify(x));
            assert.equal(JSON.stringify(x), target);
          }
        },
        print() {
          const output = g.printSchema(schema);
          const name = scalar ? { legacy: 'legacy', value: 'external', literal: 'literal' }[form] : 'DARK';
          observe('print', name);
          assert.ok(output.includes(scalar ? '"' + name + '"' : '= DARK') || (!scalar && /\[DARK\]|v: DARK/.test(output)));
        },
      };
      actions[first]();
      for (const action of Object.values(actions)) action();
    },
  });

  property({
    name: 'shim histories rejected defaults',
    states: ['rejection', 'validation', 'recovery'],
    ...histories({
      form: ['literal', 'value'],
      fault: ['cycle', 'wrong type', 'required', 'unknown', 'null'],
      depth: [0, 1, 4, 17],
      order: ['validate', 'argument', 'directive'],
      repair: ['literal', 'value'],
      site: ['programmatic', 'view'],
      copy: ['same', 'sort', 'extend'],
    }, []),
    predicate({ form, fault, depth, order, repair, copy, site }, observe) {
      const box = new g.GraphQLInputObjectType({
        name: 'Box', fields: () => ({ n: { type: new g.GraphQLNonNull(g.GraphQLInt) }, child: { type: box } }),
      });
      let type = box;
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      function fallback(kind, invalid) {
        if (kind === 'value') {
          const raw = invalid ? { cycle: { n: 1 }, 'wrong type': 7, required: {}, unknown: { n: 1, z: 2 }, null: { n: null } }[fault] : { n: 0 };
          if (invalid && fault === 'cycle') raw.child = raw;
          return { value: nested(depth, raw) };
        }
        const text = invalid ? { cycle: '{n:1,child:{}}', 'wrong type': '7', required: '{}', unknown: '{n:1,z:2}', null: '{n:null}' }[fault] : '{n:0}';
        let literal = g.parseConstValue(text);
        if (invalid && fault === 'cycle') {
          literal = { ...literal, fields: literal.fields.map(field => ({ ...field })) };
          literal.fields[1].value = literal;
        }
        for (let i = 0; i < depth; i++) literal = { kind: 'ListValue', values: [literal] };
        return { literal };
      }
      let schema = fixture({ type, default: fallback(form, site === 'programmatic') });
      function replace(value) {
        for (const site of [schema.getQueryType().getFields().find, schema.getDirective('tag')]) {
          site.args[0].default = value;
        }
      }
      if (site === 'view') {
        schema = rebuild(schema, 'sort');
        assert.deepEqual(g.validateSchema(schema), []);
        replace(fallback(form, true));
      }
      const read = readers(schema);
      function validate() {
        const errors = g.validateSchema(schema);
        observe('validation', errors.length);
        assert.equal(errors.length, 2);
        assert.ok(errors.every(error => error instanceof g.GraphQLError));
      }
      if (order === 'validate') validate();
      for (const key of order === 'directive' ? ['directive', 'argument'] : ['argument', 'directive']) {
        assert.throws(read[key], error => error instanceof g.GraphQLError && !(error.cause instanceof RangeError));
        observe('rejection', key);
      }
      validate();
      replace(fallback(repair, false));
      if (site === 'programmatic') schema = rebuild(schema, 'config');
      assert.deepEqual(g.validateSchema(schema), []);
      const current = readers(rebuild(schema, copy));
      const expected = JSON.stringify(nested(depth, { n: 0 }));
      const results = [JSON.stringify(current.argument().x), JSON.stringify(current.directive().x), current.execution().data?.find];
      observe('recovery', results);
      assert.deepEqual(results, [expected, expected, expected]);
    },
  });

  property({
    name: 'shim histories cleared chains',
    states: ['read', 'validate', 'recover'],
    ...histories({
      depth: [1, 3, 17, 33],
      clear: ['all', 'first', 'last', 'alternate'],
      list: [true, false],
      form: ['literal', 'value'],
      first: ['argument', 'directive', 'validate'],
      copy: ['same', 'sort', 'extend'],
    }, [
      { depth: 3, clear: 'all', list: false, form: 'literal', first: 'argument', copy: 'same' },
    ]),
    predicate({ depth, clear, list, form, first, copy }, observe) {
      let source = 'input Box0 { back: Box' + depth + ' } ';
      for (let i = 1; i <= depth; i++) {
        source += 'input Box' + i + ' { child:' + brackets(+list, 'Box' + (i - 1)) + '=' + brackets(+list, '{}') + ' } ';
      }
      const arg = 'x:Box' + depth + '={}';
      let schema = g.buildSchema(source + 'directive @tag(' + arg + ') on FIELD type Query { find(' + arg + '): Int }');
      for (let i = 1; i <= depth; i++) {
        const selected = clear === 'first' ? i === depth : clear === 'last' ? i === 1 : clear === 'all' || i % 2;
        if (selected) schema.getType('Box' + i).getFields().child.default = undefined;
      }
      schema = rebuild(schema, copy);
      const back = schema.getType('Box0').getFields().back;
      back.default = form === 'value' ? { value: {} } : { literal: g.parseConstValue('{}') };
      const read = readers(schema);
      const cycle = error => error instanceof g.GraphQLError && error.cause instanceof TypeError && /cycle/.test(error.cause.message);
      function validate() {
        const errors = g.validateSchema(schema);
        observe('validate', errors.length);
        assert.ok(errors.some(cycle));
        assert.ok(errors.every(error => !(error.cause instanceof RangeError)));
      }
      if (first === 'validate') validate();
      for (const name of first === 'directive' ? ['directive', 'argument'] : ['argument', 'directive']) {
        assert.throws(read[name], cycle);
        observe('read', name);
      }
      validate();
      back.default = undefined;
      assert.deepEqual(g.validateSchema(schema), []);
      function count(value) {
        let n = 0;
        while (value?.child && n <= depth) {
          n++;
          value = list ? value.child[0] : value.child;
        }
        return n;
      }
      schema.getQueryType().getFields().find.resolve = (_, { x }) => count(x);
      const actual = [count(read.argument().x), count(read.directive().x), read.execution().data?.find];
      observe('recover', actual);
      assert.deepEqual(actual, [depth, depth, depth]);
    },
  });

  property({
    name: 'shim histories cleared scalar snapshots',
    states: ['warm', 'validate', 'read', 'execute'],
    ...histories({
      copy: ['same', 'sort', 'extend'],
      depth: [0, 1, 4, 32],
      site: ['field', 'directive', 'input'],
      first: ['getter', 'reader'],
      mapped: [0, '', false, 7],
      entry: ['executeSync', 'graphqlSync'],
    }, [
      { copy: 'same', depth: 0, site: 'field', first: 'reader', mapped: 0, entry: 'executeSync' },
    ]),
    predicate({ copy, depth, site, first, mapped, entry }, observe) {
      const child = 'x:' + brackets(depth, 'Box') + '=' + brackets(depth, '{t:"ok"}');
      const outer = site === 'input' ? 'input Outer { ' + child + ' }' : '';
      const tag = site === 'directive' ? 'directive @tag(' + child + ') on FIELD' : '';
      const args = site === 'input' ? '(box: Outer = {})' : site === 'field' ? '(' + child + ')' : '';
      const base = g.buildSchema('scalar Token input Box { t: Token } ' + outer + tag + ' type Query { find' + args + ': Boolean }');
      let calls = 0;
      base.getType('Token').coerceInputLiteral = () => { calls++; return mapped; };
      const source = site === 'directive' ? '{find @tag}' : '{find}';
      const document = g.parse(source);
      const node = document.definitions[0].selectionSet.selections[0];
      function read(schema) {
        if (site === 'directive') return g.getDirectiveValues(schema.getDirective('tag'), node).x;
        const values = g.getArgumentValues(schema.getQueryType().getFields().find, node);
        return site === 'field' ? values.x : values.box.x;
      }
      const target = site === 'input' ? base.getType('Outer').getFields().x :
        (site === 'directive' ? base.getDirective('tag') : base.getQueryType().getFields().find).args[0];
      const original = first === 'reader' ? read(base) : target.defaultValue;
      observe('warm', calls);
      assert.equal(JSON.stringify(original), JSON.stringify(nested(depth, { t: mapped })));
      target.default = undefined;
      const snapshot = target.defaultValue;
      assert.equal(JSON.stringify(snapshot), JSON.stringify(original));
      const schema = rebuild(base, copy);
      const before = calls;
      schema.getType('Token').coerceInputLiteral = () => { calls++; return undefined; };
      const errors = g.validateSchema(schema);
      observe('validate', errors.length);
      assert.deepEqual(errors, []);
      const current = read(schema);
      observe('read', current === snapshot);
      assert.equal(current, snapshot);
      const rootValue = { find: values => site === 'directive' || (site === 'field' ? values.x : values.box.x) === snapshot };
      const result = g[entry]({ schema, document, source, rootValue });
      observe('execute', result.data?.find);
      assert.equal(result.data?.find, true);
      assert.equal(calls, before);
    },
  });

  property({
    name: 'shim histories scalar revisions',
    states: ['first', 'repeat', 'repair'],
    ...histories({
      form: ['value', 'literal'],
      edit: ['repair', 'invalidate', 'replace', 'repeat'],
      site: ['field', 'input', 'directive'],
      other: [false, true],
      copy: ['same', 'sort', 'extend'],
      warm: [false, true],
    }, [
      { form: 'value', edit: 'invalidate', site: 'field', other: false, copy: 'same', warm: false },
      { form: 'literal', edit: 'repair', site: 'input', other: true, copy: 'sort', warm: true },
    ]),
    predicate({ form, edit, site, other, copy, warm }, observe) {
      const schema = rebuild(g.buildSchema('scalar Token input Box { n: Int = 1 } directive @tag(n: Int) on FIELD ' +
        'type Query { find(n: Int, z: Token, x: Box = {}): Int other(t: Int): Int }'), copy);
      const query = schema.getQueryType().getFields();
      const { n, z } = Object.fromEntries(query.find.args.map(arg => [arg.name, arg]));
      const target = site === 'input' ? schema.getType('Box').getFields().n
        : site === 'directive' ? schema.getDirective('tag').args[0] : n;
      const coordinate = { field: 'Query.find(n:)', input: 'Box.n', directive: '@tag(n:)' }[site];
      if (warm) assert.deepEqual(g.validateSchema(schema), []);
      let calls = 0;
      function hook() {
        calls++;
        if (calls === 1 || edit === 'repeat') target.default = { value: edit === 'invalidate' ? 'bad' : 2 };
        return 1;
      }
      const token = schema.getType('Token');
      token.coerceInputValue = token.coerceInputLiteral = hook;
      target.default = { value: edit === 'repair' ? 'bad' : 1 };
      z.default = form === 'value' ? { value: 1 } : { literal: g.parseConstValue('1') };
      if (other) query.other.args[0].default = { value: 'bad' };
      for (const stage of ['first', 'repeat']) {
        const errors = g.validateSchema(schema);
        observe(stage, errors.map(error => error.message));
        if (edit === 'repeat') {
          assert.equal(errors.length, 1);
          assert.match(errors[0].message, /kept changing/);
        } else {
          assert.equal(errors.length, +other + Number(edit === 'invalidate'));
          if (other) assert.ok(errors.some(error => error.message.includes('Query.other(t:)')));
          if (edit === 'invalidate') assert.ok(errors.some(error => error.message.includes(coordinate)));
        }
        assert.ok(calls >= 2);
      }
      token.coerceInputValue = token.coerceInputLiteral = () => 1;
      target.default = query.other.args[0].default = { value: 4 };
      const errors = g.validateSchema(schema);
      observe('repair', errors.length);
      assert.deepEqual(errors, []);
    },
  });

  property({
    name: 'shim histories legacy valueFromAST',
    states: ['direct', 'helper', 'execute'],
    ...histories({
      form: ['literal', 'value'],
      kind: ['int', 'enum'],
      previous: [true, false],
      entry: ['absent', 'variable', 'null'],
      depth: [0, 1, 4, 32],
    }, [
      { form: 'value', kind: 'int', previous: false, entry: 'absent', depth: 0 },
    ]),
    predicate({ form, kind, previous, entry, depth }, observe) {
      const scalar = kind === 'int' ? g.GraphQLInt : new g.GraphQLEnumType({
        name: 'Shade', values: { DARK: { value: 0 }, LIGHT: { value: 4 } },
      });
      const external = kind === 'int' ? 0 : 'DARK';
      const fallback = form === 'literal' ? { literal: g.parseConstValue(String(external)) } : { value: external };
      const cfg = { type: scalar, default: fallback, ...(previous && { defaultValue: 4 }) };
      let type = new g.GraphQLInputObjectType({ name: 'Box', fields: { n: cfg } });
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const schema = fixture({ type });
      const literal = brackets(depth, { absent: '{}', variable: '{n:$n}', null: '{n:null}' }[entry]);
      const legacy = JSON.stringify(nested(depth, entry === 'null' ? { n: null } : previous ? { n: 4 } : {}));
      const expected = JSON.stringify(nested(depth, { n: entry === 'null' ? null : 0 }));
      const document = g.parse((entry === 'variable' ? 'query($n:' + scalar + ')' : '') +
        '{ find(x:' + literal + ') @tag(x:' + literal + ') }');
      const node = document.definitions[0].selectionSet.selections[0];
      const direct = JSON.stringify(g.valueFromAST(node.arguments[0].value, type, {}));
      observe('direct', direct);
      assert.equal(direct, legacy);
      for (const args of [g.getArgumentValues(schema.getQueryType().getFields().find, node),
        g.getDirectiveValues(schema.getDirective('tag'), node)]) {
        observe('helper', JSON.stringify(args.x));
        assert.equal(JSON.stringify(args.x), expected);
      }
      const result = g.executeSync({ schema, document });
      observe('execute', result.data?.find);
      assert.equal(result.data?.find, expected);
    },
  });

  property({
    name: 'shim histories extension repairs',
    states: ['rejected', 'validate', 'helper', 'execute', 'original'],
    ...histories({
      kind: ['enum', 'object'],
      site: ['field', 'directive', 'input'],
      source: ['bare', 'array', 'iterator'],
      before: ['same', 'sort', 'extend'],
      first: ['validate', 'helper', 'execute'],
      assumeValid: [false, true],
    }, [
      { kind: 'enum', site: 'field', source: 'iterator', before: 'same', first: 'validate', assumeValid: false },
      { kind: 'object', site: 'input', source: 'bare', before: 'sort', first: 'execute', assumeValid: true },
    ]),
    predicate({ kind, site, source, before, first, assumeValid }, observe) {
      const object = kind === 'object';
      const type = object ? new g.GraphQLInputObjectType({ name: 'Box', fields: { n: { type: g.GraphQLInt } } })
        : new g.GraphQLEnumType({ name: 'Shade', values: { RED: { value: 7 } } });
      const inputs = object ? [{ n: 1, added: 0 }] : ['BLUE', 'RED'];
      const raw = source === 'bare' ? inputs[0] : source === 'array' ? inputs : inputs.values();
      const fallback = { type: source === 'bare' ? type : new g.GraphQLList(type), default: { value: raw } };
      const x = site === 'input' ? {
        type: new g.GraphQLInputObjectType({ name: 'Outer', fields: { child: fallback } }), default: { value: {} },
      } : fallback;
      const tag = new g.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args: site === 'directive' ? { x } : {} });
      const query = new g.GraphQLObjectType({ name: 'Query', fields: {
        find: { type: g.GraphQLString, args: site === 'directive' ? {} : { x },
          resolve: (_, args) => JSON.stringify(args.x ?? null) },
      } });
      const base = new g.GraphQLSchema({ query, directives: [tag], assumeValid: true });
      const document = g.parse('{ find @tag }');
      const node = document.definitions[0].selectionSet.selections[0];
      const read = schema => (site === 'directive' ? g.getDirectiveValues(schema.getDirective('tag'), node)
        : g.getArgumentValues(schema.getQueryType().getFields().find, node)).x;
      const original = before === 'extend' ? g.extendSchema(base, g.parse('extend type Query { other: Int }'), { assumeValid: true })
        : rebuild(base, before);
      assert.throws(() => read(original), g.GraphQLError);
      observe('rejected', before);
      const extension = object ? 'extend input Box { added: Int }' : 'extend enum Shade { BLUE }';
      const schema = g.extendSchema(original, g.parse(extension), { assumeValid });
      const items = object ? inputs : ['BLUE', 7];
      const expected = source === 'bare' ? items[0] : items;
      const target = JSON.stringify(site === 'input' ? { child: expected } : expected);
      const actions = {
        validate() {
          const errors = g.validateSchema(schema);
          observe('validate', errors.length);
          assert.deepEqual(errors, []);
        },
        helper() {
          const value = JSON.stringify(read(schema));
          observe('helper', value);
          assert.equal(value, target);
        },
        execute() {
          const result = g.executeSync({ schema, document });
          observe('execute', result.data?.find);
          assert.equal(result.data?.find, site === 'directive' ? 'null' : target);
        },
      };
      actions[first]();
      for (const action of Object.values(actions)) action();
      assert.throws(() => read(original), g.GraphQLError);
      observe('original', true);
    },
  });

  property({
    name: 'shim histories assumed defaults',
    states: ['independent', 'omission', 'repeated', 'checked', 'repair'],
    ...histories({
      kind: ['int', 'enum', 'list', 'nested', 'scalar', 'string'],
      copy: ['same', 'sort', 'extend'],
      first: ['omission', 'independent'],
      entry: ['executeSync', 'graphqlSync'],
      missing: [false, true],
      alias: [false, true],
    }, [
      { kind: 'int', copy: 'same', first: 'independent', entry: 'executeSync', missing: false, alias: false },
      { kind: 'scalar', copy: 'sort', first: 'independent', entry: 'executeSync', missing: false, alias: true },
      { kind: 'scalar', copy: 'extend', first: 'independent', entry: 'executeSync', missing: false, alias: true },
      { kind: 'string', copy: 'extend', first: 'independent', entry: 'executeSync', missing: false, alias: true },
    ]),
    predicate({ kind, entry, missing, alias, first, copy }, observe) {
      const bad = { type: g.GraphQLInt, default: { value: 'bad' } };
      const box = new g.GraphQLInputObjectType({ name: 'Box', fields: { n: bad } });
      const shade = new g.GraphQLEnumType({ name: 'Shade', values: { DARK: { value: 7 } } });
      const token = new g.GraphQLScalarType({
        name: 'Token', coerceInputValue: x => x === 'bad' ? undefined : x, coerceInputLiteral: () => 2,
      });
      const [x, good] = { scalar: [{ type: token, default: { value: 'bad' } }, '2'], int: [bad, '2'], enum: [{ type: shade, default: { value: 'BAD' } }, 'DARK'],
        string: [{ type: g.GraphQLString, default: { value: {} } }, '"ok"'],
        list: [{ type: new g.GraphQLList(g.GraphQLInt), default: { value: [1, 'bad'] } }, '[2]'],
        nested: [{ type: box, default: { value: {} } }, '{n:2}'] }[kind];
      let calls = 0;
      const query = new g.GraphQLObjectType({ name: 'Query', fields: {
        ok: { type: g.GraphQLInt, resolve: () => 1 },
        bad: { type: g.GraphQLInt, args: { x }, resolve: () => ++calls },
      } });
      const base = new g.GraphQLSchema({ query, assumeValid: true });
      const schema = copy === 'extend' ? g.extendSchema(base, g.parse('extend type Query { extra: Int }'), { assumeValid: true })
        : rebuild(base, copy);
      function run(source) {
        let result;
        assert.doesNotThrow(() => { result = g[entry]({ schema, source, document: g.parse(source) }); });
        return result;
      }
      function independent() {
        assert.deepEqual(run('{ok}').data?.ok, 1);
        const before = calls;
        const result = run('{ok bad(x:' + good + ')}');
        observe('independent', result.data?.bad);
        assert.equal(result.data?.bad, before + 1);
        assert.equal(result.errors, undefined);
      }
      function omission(stage) {
        const before = calls;
        const source = (missing ? 'query($x:' + x.type + ')' : '') + '{ok ' + (alias ? 'other:' : '') + 'bad' + (missing ? '(x:$x)' : '') + '}';
        const result = run(source);
        observe(stage, result.errors?.[0]?.path);
        assert.equal(result.data?.ok, 1);
        assert.equal(result.data[alias ? 'other' : 'bad'], null);
        assert.deepEqual(result.errors?.map(error => error.path), [[alias ? 'other' : 'bad']]);
        assert.equal(calls, before);
      }
      if (first === 'independent') independent();
      omission('omission');
      if (first === 'omission') independent();
      omission('repeated');
      const node = g.parse('{bad}').definitions[0].selectionSet.selections[0];
      const read = () => g.getArgumentValues(schema.getQueryType().getFields().bad, node);
      assert.throws(read, g.GraphQLError);
      const checked = g.extendSchema(schema, g.parse('extend type Query { checked: Int }'));
      const coordinate = kind === 'nested' ? 'Box.n' : 'Query.bad(x:)';
      for (let i = 0; i < 2; i++) {
        const errors = g.validateSchema(checked);
        observe('checked', errors.length);
        assert.equal(errors.length, 1);
        assert.ok(errors[0].message.includes(coordinate));
      }
      const target = kind === 'nested' ? checked.getType('Box').getFields().n
        : checked.getQueryType().getFields().bad.args[0];
      target.default = { literal: g.parseConstValue(kind === 'nested' ? '2' : good) };
      const errors = g.validateSchema(checked);
      observe('repair', errors.length);
      assert.deepEqual(errors, []);
      assert.throws(read, g.GraphQLError);
    },
  });

  property({
    name: 'shim histories list failure replay',
    states: ['initial', 'retry', 'repair'],
    ...histories({
      kind: ['index', 'generator', 'lookup', 'method', 'next'],
      depth: [0, 1, 17],
      first: ['validate', 'helper', 'print', 'execute', 'sort', 'extend'],
      copy: ['same', 'extend', 'sort'],
      order: ['before', 'after'],
    }, [
      { kind: 'index', depth: 0, first: 'validate', copy: 'same', order: 'before' },
      { kind: 'generator', depth: 0, first: 'validate', copy: 'same', order: 'after' },
      { kind: 'lookup', depth: 1, first: 'execute', copy: 'sort', order: 'before' },
    ]),
    predicate({ kind, depth, first, copy, order }, observe) {
      const args = order === 'before' ? 'x: ' + brackets(depth + 1, 'Int') + ', y: Int'
        : 'y: Int, x: ' + brackets(depth + 1, 'Int');
      const schema = rebuild(g.buildSchema('type Query { find(' + args + '): Int }'), copy);
      const field = schema.getQueryType().getFields().find;
      const { x, y } = Object.fromEntries(field.args.map(arg => [arg.name, arg]));
      let calls = 0;
      const visit = () => {
        if (++calls > 1) return 7;
        y.default = { value: 5 };
        if (kind === 'index') return 'bad';
        throw new Error('interrupted iteration');
      };
      const source = {
        index: Object.defineProperty([0], 0, { get: visit }),
        generator: (function* () { yield 1; yield visit(); })(),
        lookup: { get [Symbol.iterator]() { visit(); return function* () { yield 7; }; } },
        method: { [Symbol.iterator]() { visit(); return [7].values(); } },
        next: { [Symbol.iterator]() { return { next() { visit(); return { done: true }; } }; } },
      }[kind];
      x.default = { value: nested(depth, source) };
      const document = g.parse('{find}');
      if (first === 'helper') assert.throws(() => g.getArgumentValues(field, document.definitions[0].selectionSet.selections[0]), g.GraphQLError);
      if (first === 'print') assert.throws(() => g.printSchema(schema));
      if (first === 'execute') assert.throws(() => g.executeSync({ schema, document }));
      if (first === 'sort' || first === 'extend') assert.throws(() => rebuild(schema, first));
      for (const stage of ['initial', 'retry']) {
        const errors = g.validateSchema(schema);
        observe(stage, [calls, errors.length]);
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, /Query\.find\(x:\)/);
        assert.equal(calls, 1);
      }
      x.default = { value: nested(depth, kind === 'index' ? source : [7]) };
      field.resolve = (_, { x, y }) => x.flat(Infinity)[0] + y;
      const result = g.executeSync({ schema, document });
      observe('repair', result.data?.find);
      assert.equal(result.data?.find, 12);
      assert.equal(calls, kind === 'index' ? 2 : 1);
    },
  });

  property({
    name: 'shim histories repeated parents',
    states: ['first', 'repeat', 'helper'],
    ...histories({
      form: ['value', 'literal'],
      depth: [0, 1, 16, 17, 33],
      site: ['argument', 'field'],
      custom: [true, false],
      observed: [true, false],
      first: ['execute', 'helper'],
      copy: ['same', 'sort', 'extend'],
    }, [
      { form: 'value', depth: 0, site: 'argument', custom: true, observed: true, first: 'execute', copy: 'same' },
      { form: 'literal', depth: 17, site: 'field', custom: false, observed: false, first: 'execute', copy: 'extend' },
    ]),
    predicate({ form, depth, site, custom, observed, first, copy }, observe) {
      const inner = new g.GraphQLInputObjectType({ name: 'Inner', fields: { n: { type: g.GraphQLInt } } });
      let type = new g.GraphQLInputObjectType({ name: 'Outer', fields: { inner: { type: inner } } });
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const item = { type, default: form === 'value' ? { value: nested(depth, { inner: { n: 1 } }) }
        : { literal: g.parseConstValue(brackets(depth, '{inner:{n:1}}')) } };
      const x = site === 'argument' ? item : {
        type: new g.GraphQLInputObjectType({ name: 'Box', fields: { child: item } }), default: { value: {} },
      };
      const pick = x => site === 'argument' ? x : x.child;
      let calls = 0;
      let original;
      let lookups = 0;
      let previous = 0;
      function resolve(_, { x }) {
        calls++;
        if (observed) {
          assert.ok(lookups > previous);
          previous = lookups;
        }
        const current = pick(x);
        if (calls === 1) {
          original ??= current;
          let target = current;
          for (let i = 0; i < depth; i++) target = target[0];
          assert.equal(target.inner.n, 1);
          if (!Object.isFrozen(target)) Object.defineProperty(target, 'inner', { get() { throw new Error('reread'); } });
        }
        return current === original;
      }
      const host = new g.GraphQLObjectType({ name: 'Host', fields: { f: { type: g.GraphQLBoolean, args: { x }, resolve } } });
      const query = new g.GraphQLObjectType({ name: 'Query', fields: {
        hosts: { type: new g.GraphQLList(host), resolve: () => [{}, {}, {}] },
      } });
      const schema = rebuild(new g.GraphQLSchema({ query, types: custom ? [new g.GraphQLScalarType({ name: 'Extra' })] : [] }), copy);
      if (observed) {
        const field = schema.getType('Outer').getFields().inner;
        const innerType = field.type;
        Object.defineProperty(field, 'type', { get() { lookups++; return innerType; } });
      }
      const document = g.parse('{hosts{f}}');
      const field = schema.getType('Host').getFields().f;
      const read = () => pick(g.getArgumentValues(field, document.definitions[0].selectionSet.selections[0].selectionSet.selections[0]).x);
      if (first === 'helper') original = read();
      for (const stage of ['first', 'repeat']) {
        const result = g.executeSync({ schema, document });
        observe(stage, calls);
        assert.equal(result.errors, undefined);
        assert.deepEqual(result.data.hosts.map(row => row.f), [true, true, true]);
      }
      assert.equal(calls, 6);
      const same = read() === original;
      observe('helper', same);
      assert.ok(same);
    },
  });


  property({
    name: 'shim histories default field reads',
    states: ['initial', 'second', 'execution'],
    ...histories({
      form: ['value', 'literal'],
      depth: [0, 1, 16, 17],
      site: ['argument', 'directive', 'field'],
      scalar: ['int', 'enum'],
    }, [
      { form: 'value', depth: 0, site: 'argument', scalar: 'int' },
      { form: 'literal', depth: 17, site: 'directive', scalar: 'enum' },
    ]),
    predicate({ form, depth, site, scalar }, observe) {
      const mapped = scalar === 'enum';
      const n = mapped ? new g.GraphQLEnumType({ name: 'Color', values: { RED: { value: 3 } } }) : g.GraphQLInt;
      const box = new g.GraphQLInputObjectType({ name: 'Box', fields: { n: { type: n } } });
      const fields = box.getFields();
      let type = box;
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const item = { type, default: form === 'value'
        ? { value: nested(depth, { n: mapped ? 'RED' : 3 }) }
        : { literal: g.parseConstValue(brackets(depth, mapped ? '{n: RED}' : '{n: 3}')) } };
      const x = site === 'field' ? {
        type: new g.GraphQLInputObjectType({ name: 'Outer', fields: { child: item } }), default: { value: {} },
      } : item;
      function pick(value) {
        let inner = site === 'field' ? value.child : value;
        for (let i = 0; i < depth; i++) inner = inner[0];
        return inner.n;
      }
      const query = new g.GraphQLObjectType({ name: 'Query', fields: {
        f: { type: g.GraphQLInt, args: { x }, resolve: (_, { x }) => pick(x) },
      } });
      const directive = new g.GraphQLDirective({ name: 'tag', locations: ['FIELD'], args: { x } });
      const document = g.parse('{f @tag}');
      const node = document.definitions[0].selectionSet.selections[0];
      const field = query.getFields().f;
      let calls = 0;
      box.getFields = () => { calls++; return fields; };
      const read = () => (site === 'directive' ? g.getDirectiveValues(directive, node) : g.getArgumentValues(field, node)).x;
      const first = read();
      observe('initial', calls);
      assert.equal(calls, 1);
      assert.equal(pick(first), 3);
      calls = 0;
      assert.equal(read(), first);
      observe('second', calls);
      assert.equal(calls, 1);
      const schema = new g.GraphQLSchema({ query, directives: [directive] });
      assert.deepEqual(g.validateSchema(schema), []);
      calls = 0;
      const result = g.executeSync({ schema, document });
      observe('execution', calls);
      assert.equal(result.errors, undefined);
      assert.equal(result.data.f, 3);
      assert.equal(calls, 1);
    },
  });

  property({
    name: 'shim histories live parent defaults',
    states: ['initial', 'remapped', 'helper'],
    ...histories({
      form: ['value', 'literal'],
      depth: [0, 1, 16, 17],
      source: ['supplied', 'omitted', 'inherited', 'legacy'],
      first: ['execute', 'helper'],
      copy: ['same', 'sort', 'extend'],
    }, [
      { form: 'value', depth: 0, source: 'supplied', first: 'execute', copy: 'same' },
      { form: 'literal', depth: 1, source: 'omitted', first: 'helper', copy: 'same' },
      { form: 'value', depth: 17, source: 'inherited', first: 'execute', copy: 'sort' },
      { form: 'value', depth: 0, source: 'legacy', first: 'helper', copy: 'same' },
    ]),
    predicate({ form, depth, source, first, copy }, observe) {
      const color = new g.GraphQLEnumType({ name: 'Color', values: { RED: {} } });
      const supplied = source === 'supplied';
      const legacy = source === 'legacy';
      let type = new g.GraphQLInputObjectType({ name: 'Box', fields: {
        shade: supplied ? { type: color } : legacy ? { type: color, defaultValue: 'RED' } : { type: color, default: { value: 'RED' } },
      } });
      for (let i = 0; i < depth; i++) type = new g.GraphQLList(type);
      const item = { type, default: form === 'value'
        ? { value: nested(depth, supplied ? { shade: 'RED' } : {}) }
        : { literal: g.parseConstValue(brackets(depth, supplied ? '{shade:RED}' : '{}')) } };
      const x = source === 'inherited' ? {
        type: new g.GraphQLInputObjectType({ name: 'Parent', fields: { child: item } }), default: { value: {} },
      } : item;
      const seen = [];
      const host = new g.GraphQLObjectType({ name: 'Host', fields: {
        f: { type: g.GraphQLString, args: { x }, resolve(_, { x }) {
          seen.push(x);
          let box = source === 'inherited' ? x.child : x;
          for (let i = 0; i < depth; i++) box = box[0];
          red.value = 'changed';
          return box.shade;
        } },
      } });
      const query = new g.GraphQLObjectType({ name: 'Query', fields: {
        hosts: { type: new g.GraphQLList(host), resolve: () => [{}, {}, {}] },
      } });
      const schema = rebuild(new g.GraphQLSchema({ query }), copy);
      const red = schema.getType('Color').getValue('RED');
      const document = g.parse('{hosts{f}}');
      const field = schema.getType('Host').getFields().f;
      const read = () => g.getArgumentValues(field, document.definitions[0].selectionSet.selections[0].selectionSet.selections[0]).x;
      const initial = first === 'helper' ? read() : undefined;
      const result = g.executeSync({ schema, document });
      assert.equal(result.errors, undefined);
      const values = result.data.hosts.map(row => row.f);
      observe('initial', values[0]);
      observe('remapped', values[1]);
      assert.deepEqual(values, legacy ? ['RED', 'RED', 'RED'] : ['RED', 'changed', 'changed']);
      if (first === 'helper') assert.equal(seen[0], initial);
      assert.equal(seen[0] === seen[1], legacy);
      assert.equal(seen[1], seen[2]);
      const latest = read();
      observe('helper', latest === seen[2]);
      assert.equal(latest, seen[2]);
    },
  });

  property({
    name: 'shim histories bigint defaults',
    states: ['scalar', 'helper', 'execution'],
    ...histories({
      kind: ['Int', 'Float'], sign: [-1, 1], exponent: [0, 31, 53, 60, 1023, 1024],
      offset: [-1, 0, 1], list: [false, true], omitted: [true, false],
    }, [
      { kind: 'Float', sign: 1, exponent: 60, offset: 1, list: false, omitted: true },
      { kind: 'Int', sign: -1, exponent: 31, offset: 0, list: false, omitted: true },
    ]),
    predicate({ kind, sign, exponent, offset, list, omitted }, observe) {
      const raw = BigInt(sign) * ((1n << BigInt(exponent)) + BigInt(offset));
      const valid = kind === 'Int' ? raw >= -2147483648n && raw <= 2147483647n
        : exponent < 1024 && (exponent < 53 || offset === 0 || (exponent === 53 && offset === -1));
      const scalar = kind === 'Int' ? g.GraphQLInt : g.GraphQLFloat;
      const expected = list ? [Number(raw)] : Number(raw);
      const schema = fixture({ type: list ? new g.GraphQLList(scalar) : scalar, default: { value: raw } });
      const read = readers(schema, omitted);
      observe('scalar', valid);
      if (valid) assert.doesNotThrow(() => assert.equal(scalar.coerceInputValue(raw), Number(raw)));
      else assert.throws(() => scalar.coerceInputValue(raw));
      for (const get of [read.argument, read.directive]) {
        if (valid) assert.doesNotThrow(() => assert.deepEqual(get().x, expected));
        else assert.throws(get, g.GraphQLError);
      }
      observe('helper', valid);
      if (valid) assert.doesNotThrow(() => assert.equal(read.execution().data?.find, JSON.stringify(expected)));
      else assert.throws(read.execution);
      observe('execution', valid);
    },
  });
  property({
    name: 'shim histories warm SDL children',
    states: ['warm', 'changed', 'repeat'],
    ...histories({
      form: ['value', 'literal'],
      action: ['override', 'clear', 'parent'],
      child: ['object', 'list'],
      copy: ['same', 'sort', 'extend'],
      first: ['read', 'run'],
    }, [
      { form: 'value', action: 'clear', child: 'object', copy: 'same', first: 'read' },
      { form: 'literal', action: 'override', child: 'list', copy: 'extend', first: 'run' },
      { form: 'value', action: 'parent', child: 'object', copy: 'same', first: 'run' },
    ]),
    predicate({ form, action, child, copy, first }, observe) {
      const list = child === 'list';
      const inner = list ? '[Inner!]! = [{n: 1}]' : 'Inner = {n: 1}';
      const base = g.buildSchema('input Inner { n:Int } input Outer { child:' + inner + ' spare:Int } ' +
        'type Host { find(x: Outer): Int } type Query { hosts:[Host] } directive @tag(x:Outer) on FIELD');
      const input = form === 'value' ? { value: {} } : { literal: g.parseConstValue('{}') };
      base.getType('Host').getFields().find.args[0].default = input;
      base.getDirective('tag').args[0].default = input;
      const schema = rebuild(base, copy);
      const fields = schema.getType('Outer').getFields();
      const type = schema.getType('Inner');
      const original = type.getFields;
      const find = schema.getType('Host').getFields().find;
      const document = g.parse('{hosts{find @tag}}');
      const node = document.definitions[0].selectionSet.selections[0].selectionSet.selections[0];
      const read = () => g.getArgumentValues(find, node).x.child;
      const directive = () => g.getDirectiveValues(schema.getDirective('tag'), node).x.child;
      let calls = 0;
      const override = () => { calls++; return original.call(type); };
      schema.getQueryType().getFields().hosts.resolve = () => [{}, {}];
      let change = false;
      const seen = [];
      find.resolve = (_, { x }) => {
        seen.push(x.child);
        if (change) type.getFields = override;
        return (list ? x.child[0] : x.child).n;
      };
      const run = () => {
        seen.length = 0;
        const result = g.executeSync({ schema, document });
        assert.equal(result.errors, undefined);
        assert.deepEqual(result.data.hosts.map(r => r.find), [1, 1]);
        assert.equal(seen[0], seen[1]);
        return seen[0];
      };
      const prev = first === 'read' ? read() : run();
      observe('warm', prev === run());
      assert.equal(prev, seen[0]);
      assert.equal(prev, directive());
      if (action === 'clear') {
        fields.child.default = undefined;
        assert.equal(read(), prev);
        assert.equal(fields.child.defaultValue, prev);
        fields.spare.default = { value: 3 };
        const fresh = read();
        observe('changed', fresh === fields.child.defaultValue);
        assert.equal(fresh, fields.child.defaultValue);
        assert.equal(fresh, directive());
        assert.equal(fresh, run());
      } else {
        change = action === 'parent';
        if (!change) type.getFields = override;
        assert.equal(run(), prev);
        observe('changed', calls);
        assert.equal(calls, change ? 1 : 2);
      }
      observe('repeat', run() === prev);
      assert.equal(seen[0], prev);
      assert.equal(read(), prev);
    },
  });
}
