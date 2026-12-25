// @ref LLP 0011#shapes-at-the-boundary-decided
import assert from 'node:assert/strict';
import fc from 'fast-check';
import * as g from '@gqqql/graphql-js';
import { createGraphQL } from '@gqqql/runtime';
import { matrix } from '../harness/property.mjs';

const extSym = Symbol('schemaExt');

function programmatic(n, reverse) {
  const choice = new g.GraphQLEnumType({
    name: 'Choice',
    values: { Z: { value: 2 }, A: { value: 1 } },
  });
  const input = new g.GraphQLInputObjectType({
    name: 'Input',
    fields: () => ({
      n: { type: g.GraphQLInt, defaultValue: n },
      list: { type: new g.GraphQLList(choice) },
    }),
  });
  const marker = new g.GraphQLInterfaceType({
    name: 'Marker',
    fields: { id: { type: g.GraphQLID } },
  });
  const entry = new g.GraphQLObjectType({
    name: 'Entry',
    interfaces: () => [marker],
    fields: () => ({ id: { type: g.GraphQLID }, child: { type: entry } }),
  });
  const result = new g.GraphQLUnionType({ name: 'Result', types: () => [entry] });
  const fields = {
    result: { type: result },
    pick: {
      type: choice,
      args: { input: { type: input, defaultValue: { list: [2, 1], n } } },
      resolve: (_, { input }) => input.list[Math.abs(input.n) % 2],
    },
  };
  const query = new g.GraphQLObjectType({
    name: 'Query',
    fields: reverse ? { pick: fields.pick, result: fields.result } : fields,
  });
  const directive = new g.GraphQLDirective({
    name: 'marker',
    locations: [g.DirectiveLocation.OBJECT, g.DirectiveLocation.FIELD],
    isRepeatable: true,
    args: { n: { type: g.GraphQLInt, defaultValue: n } },
  });
  const extensions = { [extSym]: 'kept', version: n };
  return new g.GraphQLSchema({
    query,
    directives: [...g.specifiedDirectives, directive],
    extensions,
  });
}

export function shimSchemaProperties({ property }) {
  property({
    name: 'shim field policy rebuilds',
    states: ['policy', 'extension'],
    ...matrix({ route: ['refresh', 'sort', 'refresh-sort'], explicit: [false, true] }),
    draws: 0,
    predicate({ route, explicit }, observe) {
      const api = createGraphQL();
      const fieldPolicies = {
        'A.find': { costWeight: 10, pagination: { sizeArgument: 'n', maxSize: 4 }, bulkIds: { argument: 'ids', maxIds: 3 } },
        'B.find': { costWeight: 2 },
        ...(explicit && { 'Query.find': { costWeight: 7 } }),
      };
      const field = 'find(n: Int = 1, ids: [ID!]): Int';
      const base = api.schemaFromSDL(`
        interface A { ${field} }
        interface B { ${field} }
        type Query implements A { ${field} }
      `, { fieldPolicies });
      let schema = g.wrapSchema(base);
      if (route.includes('refresh')) {
        schema.getQueryType().getFields().find.args[0].default = { value: 2 };
        assert.deepEqual(g.validateSchema(schema), []);
      }
      if (route.includes('sort')) schema = g.lexicographicSortSchema(schema);
      const native = g.toNativeSchema(schema);
      const policy = fieldPolicies[explicit ? 'Query.find' : 'A.find'];
      observe('policy', native.fieldPolicies?.['Query.find']?.costWeight);
      assert.deepEqual(native.fieldPolicies?.['Query.find'], policy);
      const extend = () => api.extendSchema(native, 'extend type Query implements B');
      if (explicit) assert.deepEqual(extend().fieldPolicies['Query.find'], policy);
      else assert.throws(extend, /Multiple interface field policies/);
      observe('extension', explicit);
    },
  });

  property({
    name: 'shim programmatic graph',
    states: ['identity', 'sorted', 'execution'],
    examples: [
      { n: -1, reverse: false },
      { n: 0, reverse: true },
    ],
    draws: 12,
    arbitrary: fc.record({ n: fc.integer(), reverse: fc.boolean() }),
    predicate({ n, reverse }, observe) {
      const schema = programmatic(n, reverse);
      assert.equal(schema.toConfig().extensions, schema.extensions);
      assert.equal(schema.toConfig().extensions[extSym], 'kept');
      const fields = Object.keys(schema.getQueryType().getFields());
      assert.deepEqual(fields, reverse ? ['pick', 'result'] : ['result', 'pick']);
      const sorted = g.lexicographicSortSchema(schema);
      observe('sorted', Object.keys(sorted.getQueryType().getFields()));
      assert.deepEqual(Object.keys(sorted.getQueryType().getFields()), ['pick', 'result']);
      assert.deepEqual(Object.keys(schema.getQueryType().getFields()), fields);
      assert.deepEqual(
        sorted
          .getType('Choice')
          .getValues()
          .map(v => v.name),
        ['A', 'Z'],
      );
      for (const current of [schema, new g.GraphQLSchema(schema.toConfig()), sorted]) {
        const entry = current.getType('Entry');
        observe('identity', entry.name);
        assert.equal(entry.getFields().child.type, entry);
        const marker = current.getType('Marker');
        const result = current.getType('Result');
        assert.equal(entry.getInterfaces()[0], marker);
        assert.deepEqual(current.getPossibleTypes(result), [entry]);
        assert.equal(g.doTypesOverlap(current, result, marker), true);
        assert.equal(current.getDirective('marker').args[0].defaultValue, n);
        assert.deepEqual(g.validateSchema(current), []);
        const response = g.graphqlSync({ schema: current, source: '{ pick }' });
        observe('execution', response.data?.pick);
        assert.equal(response.errors, undefined);
        assert.deepEqual({ ...response.data }, { pick: n % 2 === 0 ? 'Z' : 'A' });
      }
    },
  });

  property({
    name: 'shim client introspection',
    states: ['materialized', 'query', 'client', 'defaults'],
    ...matrix({ descriptions: [true, false], deprecated: [true, false], extended: [true, false] }),
    draws: 0,
    predicate({ descriptions, deprecated, extended }, observe) {
      const schema = g.buildSchema(`
        "sample" schema { query: Query }
        "link" scalar Link @specifiedBy(url: "link")
        directive @label(n: Int) repeatable on OBJECT
        enum Color { RED BLUE @deprecated(reason: "legacy") }
        input Pick @oneOf { color: Color n: Int }
        input Args { tags: [Color!]! = [RED] old: Boolean @deprecated }
        interface Node { id: ID }
        type Item implements Node { id: ID }
        union Result = Item
        type Query { item(input: Args = {}, pick: Pick): Result node: Node url: Link }
      `);
      const options = {
        descriptions,
        inputValueDeprecation: deprecated,
        directiveDeprecation: deprecated,
        schemaDescription: extended,
        directiveIsRepeatable: extended,
        specifiedByUrl: extended,
        oneOf: extended,
      };
      const data = g.introspectionFromSchema(schema, options);
      const type = name => data.__schema.types.find(t => t.name === name);
      observe(
        'materialized',
        type('Args').inputFields.map(f => f.name),
      );
      assert.equal(type('Link').description, descriptions ? 'link' : undefined);
      assert.equal(type('Link').specifiedByURL, extended ? 'link' : undefined);
      assert.equal(type('Pick').isOneOf, extended ? true : undefined);
      assert.deepEqual(
        type('Args').inputFields.map(f => f.name),
        deprecated ? ['tags', 'old'] : ['tags'],
      );
      const response = g.graphqlSync({ schema, source: g.getIntrospectionQuery(options) });
      assert.equal(response.errors, undefined);
      const wire = response.data.__schema;
      observe('query', wire.queryType.name);
      assert.equal(wire.queryType.name, 'Query');
      assert.equal(wire.description, descriptions && extended ? 'sample' : undefined);
      for (const representation of [data, response.data]) {
        const client = g.buildClientSchema(representation);
        const query = client.getQueryType();
        observe('client', query.name);
        assert.equal(query.name, 'Query');
        assert.equal(query.getFields().node.type, client.getType('Node'));
        assert.equal(client.getType('Item').getInterfaces()[0], client.getType('Node'));
        assert.equal(client.getType('Result').getTypes()[0], client.getType('Item'));
        const tags = client.getType('Args').getFields().tags;
        observe('defaults', tags.defaultValue);
        assert.equal(String(tags.type), '[Color!]!');
        assert.deepEqual(tags.defaultValue, ['RED']);
        assert.equal(client.getType('Color').getValue('BLUE').deprecationReason, 'legacy');
      }
    },
  });

  // @ref LLP 0011#shapes-at-the-boundary-decided
  property({
    name: 'shim lexicographic sort preserves feature profile',
    states: ['enabled', 'disabled'],
    ...matrix({ fragmentArguments: [true, false] }),
    draws: 0,
    predicate({ fragmentArguments }, observe) {
      const api = createGraphQL({ features: { fragmentArguments } });
      const native = api.schemaFromSDL('type Query { z: Int a: Int }');
      const wrapped = g.wrapSchema(native);
      const sorted = g.lexicographicSortSchema(wrapped);
      assert.deepEqual(Object.keys(sorted.getQueryType().getFields()), ['a', 'z']);
      const query = 'query { ...F(on: true) } fragment F($on: Boolean!) on Query { a @include(if: $on) }';
      const res = g.graphqlSync({ schema: sorted, source: query, rootValue: { a: 7 } });
      if (fragmentArguments) {
        assert.equal(res.errors, undefined, JSON.stringify(res.errors));
        assert.deepEqual({ ...res.data }, { a: 7 });
        observe('enabled', true);
      } else {
        assert.ok(res.errors?.length >= 1);
        observe('disabled', res.errors.length);
      }
    },
  });
}
