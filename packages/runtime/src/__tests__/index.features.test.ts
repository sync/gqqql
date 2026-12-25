import { createFetchHandler } from '@gqqql/runtime/fetch';
import { printSchema, schemaFromSDL, validateSchema } from '@gqqql/schema';
import { schemaProfile } from '@gqqql/schema/internal';
import { parseSchemaExtension } from '@gqqql/schema-parser';
import { Kind, type Document } from '@gqqql/ast';
import { describe, expect, test, vi } from 'vitest';
import { sourceCleanup } from '@gqqql/execution/internal';
import { createGraphQL } from '../index';

const sdl = `
  input Choice { number: Int label: String }
  type Query { echo(n: Int = 99): Int item: Item values: [Int!] choice(value: Choice): Int }
  type Item { echo(n: Int!): Int }
`;
const root = { values: [1, 2, 3], item: {} };
const resolvers = {
  'Query.echo': (_: unknown, args: Readonly<Record<string, unknown>>) => args.n,
  'Item.echo': (_: unknown, args: Readonly<Record<string, unknown>>) => args.n,
  'Query.choice': (_: unknown, args: Readonly<Record<string, unknown>>) =>
    Object.keys(args.value as object).length,
};

const fragmentRuntime = createGraphQL({ features: { fragmentArguments: true } });
const ordinary = createGraphQL();
const schema = fragmentRuntime.schemaFromSDL(sdl);

function post(query: string, variables?: object, accept = 'application/graphql-response+json') {
  return new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept },
    body: JSON.stringify({ query, variables }),
  });
}

describe('fragment argument profile', () => {
  test('keeps operation, caller, and callee variables distinct', async () => {
    const source = `
      query ($n: Int = 20, $global: Int = 40) { ...Outer(n: 5) }
      fragment Outer($n: Int!) on Query {
        outer: echo(n: $n)
        ...Inner(value: $n)
      }
      fragment Inner($value: Int!) on Query {
        callee: echo(n: $value)
        operation: echo(n: $n)
        global: echo(n: $global)
      }
    `;
    const document = fragmentRuntime.parse(source);
    expect(fragmentRuntime.validate(schema, document)).toEqual([]);
    expect(await fragmentRuntime.execute({ schema, document, resolvers, validate: true })).toEqual({
      data: { outer: 5, callee: 5, operation: 20, global: 40 },
    });
    expect(() => ordinary.parse(source)).toThrow();
    const offSchema = ordinary.schemaFromSDL(sdl);
    expect(ordinary.validate(offSchema, document)).toEqual([
      { message: 'Fragment arguments are disabled.' },
    ]);
    expect(await ordinary.execute({ schema: offSchema, document, validate: false })).toEqual({
      errors: [{ message: 'Fragment arguments are disabled.' }],
    });
    expect(() => ordinary.createRunner({ schema })).toThrow(/different feature profile/);
  });

  test('uses defaults, preserves null and shadows a same-name operation variable even when omitted', async () => {
    const source = `
      query ($n: Int = 5) {
        outside: echo(n: $n)
        ...Default
        ...Null(n: null)
        ...Omitted
      }
      fragment Default($n: Int = 7) on Query { fallback: echo(n: $n) }
      fragment Null($n: Int) on Query { nullable: echo(n: $n) }
      fragment Omitted($n: Int) on Query { absent: echo(n: $n) }
    `;
    const run = createFetchHandler(fragmentRuntime.createRunner({ schema, resolvers }));
    expect(await (await run(post(source))).json()).toEqual({
      data: { outside: 5, fallback: 7, nullable: null, absent: 99 },
    });
  });

  test.each([
    ['...F(bad: 3)', /Unknown argument bad/],
    ['...F', /Required argument n/],
    ['...F(n: "bad")', /cannot be coerced/],
    ['...F(n: 1, n: 2)', /Duplicate argument n/],
    ['...F(n: $missing)', /not defined/],
    ['...F(n: 1) ...F(n: 2)', /Spreads of fragment F conflict/],
  ])('validates spread %s', (selection, message) => {
    const document = fragmentRuntime.parse(
      `{ ${selection} } fragment F($n: Int!) on Query { echo(n: $n) }`,
    );
    expect(
      fragmentRuntime
        .validate(schema, document)
        .map(error => error.message)
        .join('\n'),
    ).toMatch(message);
  });

  test('merges equal scopes and rejects different lexical scopes under merged child fields', async () => {
    const unchanged = 'fragment F($n: Int!) on Query { echo(n: $n) }';
    const equal = fragmentRuntime.parse(`{ ...F(n: 2) ...F(n: 2) } ${unchanged}`);
    expect(fragmentRuntime.validate(schema, equal)).toEqual([]);
    expect(await fragmentRuntime.execute({ schema, document: equal, resolvers })).toEqual({
      data: { echo: 2 },
    });
    const distinct = fragmentRuntime.parse(`{ ...Left(n: 2) ...Right(n: 2) }
      fragment Left($n: Int!) on Query { item { echo(n: $n) } }
      fragment Right($n: Int!) on Query { item { echo(n: $n) } }`);
    expect(fragmentRuntime.validate(schema, distinct).map(error => error.message)).toContain(
      'Fields with response name "echo" conflict because they have different arguments.',
    );
  });

  test('reports argument coercion failures at the selection parent and skips affected fields', async () => {
    const execute = async (source: string) => {
      const echo = vi.fn(() => 5);
      const document = fragmentRuntime.parse(source);
      const result = await fragmentRuntime.execute({
        schema,
        document,
        root,
        resolvers: { 'Item.echo': echo, 'Query.echo': echo },
        variables: { v: null },
        validate: true,
      });
      expect(echo).not.toHaveBeenCalled();
      return result;
    };
    const rootError = await execute(`query($v: Int = 1) { echo ...F(n: $v) }
      fragment F($n: Int!) on Query { other: echo(n: $n) }`);
    expect(rootError).toMatchObject({ data: null, errors: [{ message: expect.any(String) }] });
    expect(rootError.errors?.[0]).not.toHaveProperty('path');

    const nested = await execute(`query($v: Int = 1) { item { ...F(n: $v) } }
      fragment F($n: Int!) on Item { echo(n: $n) }`);
    expect(nested).toMatchObject({ data: { item: null }, errors: [{ path: ['item'] }] });
  });

  test('keeps fragment syntax confined to its namespace in a shared host cache', async () => {
    const parseCache = new Map<string, Document>();
    const query = '{ ...F(n: 5) } fragment F($n: Int!) on Query { echo(n: $n) }';
    const off = createFetchHandler(
      ordinary.createRunner({
        schema: ordinary.schemaFromSDL(sdl),
        resolvers,
        parseCache,
      }),
    );
    const on = createFetchHandler(fragmentRuntime.createRunner({ schema, resolvers, parseCache }));
    expect(await (await on(post(query))).json()).toEqual({ data: { echo: 5 } });
    expect(parseCache.size).toBe(1);
    const [key, cached] = parseCache.entries().next().value!;
    expect((await off(post(query))).status).toBe(400);
    expect(parseCache.size).toBe(1);
    expect(parseCache.get(key)).toBe(cached);
    parseCache.clear();
    expect(await (await on(post(query))).json()).toEqual({ data: { echo: 5 } });
    expect(parseCache.size).toBe(1);
    expect(parseCache.values().next().value).not.toBe(cached);
  });

  test('checks policy proof even for documents with the same feature profile', async () => {
    const parseCache = new Map<string, Document>();
    const query = '{ echo(n: 5) }';
    const seen = new Set<Document>();
    for (let mask = 0; mask < 8; mask++) {
      const features = {
        fragmentArguments: Boolean(mask & 1),
        oneOf: Boolean(mask & 2),
        incrementalDelivery: Boolean(mask & 4),
      };
      const first = createGraphQL({ features });
      const second = createGraphQL({ features });
      const run = createFetchHandler(
        first.createRunner({ schema: first.schemaFromSDL(sdl), resolvers, parseCache }),
      );
      const reuse = createFetchHandler(
        second.createRunner({
          schema: second.schemaFromSDL(sdl),
          resolvers,
          parseCache,
        }),
      );
      expect(await (await run(post(query))).json()).toEqual({ data: { echo: 5 } });
      const [key, document] = [...parseCache].at(-1)!;
      expect(key).toBe(mask + ':' + query);
      expect(seen.has(document)).toBe(false);
      seen.add(document);
      expect(await (await reuse(post(query))).json()).toEqual({ data: { echo: 5 } });
      expect(parseCache.size).toBe(seen.size);
      expect(parseCache.get(key)).not.toBe(document);
    }
    expect(parseCache.size).toBe(8);
  });
});

describe('OneOf profile', () => {
  test('enforces OneOf literal and variable inputs only on marked types', async () => {
    const marked = sdl.replace('input Choice', 'input Choice @oneOf');
    const off = createGraphQL({ features: { oneOf: false } });
    const onSchema = ordinary.schemaFromSDL(marked);
    expect(() => off.schemaFromSDL(marked)).toThrow(/@oneOf.*disabled/);
    const offSchema = off.schemaFromSDL(sdl);
    expect(() => off.extendSchema(offSchema, 'extend input Choice @oneOf')).toThrow(
      /@oneOf.*disabled/,
    );
    expect(() =>
      off.schemaFromConfig({
        types: off.parseSchema(marked).definitions.filter(def => def.kind === Kind.InputObjectType),
      }),
    ).toThrow(/@oneOf.*disabled/);
    const on = createFetchHandler(ordinary.createRunner({ schema: onSchema, resolvers }));
    const runOff = createFetchHandler(off.createRunner({ schema: offSchema, resolvers }));
    const literal = '{ choice(value: {number: 1 label: "x"}) }';
    expect((await on(post(literal))).status).toBe(422);
    expect(await (await runOff(post(literal))).json()).toEqual({ data: { choice: 2 } });
    const variable = 'query($value: Choice) { choice(value: $value) }';
    expect(await (await on(post(variable, { value: { number: 1 } }))).json()).toEqual({
      data: { choice: 1 },
    });
    expect((await on(post(variable, { value: { number: 1, label: 'x' } }))).status).toBe(422);
    expect(
      await (await runOff(post(variable, { value: { number: 1, label: 'x' } }))).json(),
    ).toEqual({ data: { choice: 2 } });
    expect(await (await on(post('{ __type(name: "Choice") { isOneOf } }'))).json()).toEqual({
      data: { __type: { isOneOf: true } },
    });
    expect((await runOff(post('{ __type(name: "Choice") { isOneOf } }'))).status).toBe(422);
    const inspected = await (
      await runOff(
        post('{ __schema { directives { name } } __type(name: "__Type") { fields { name } } }'),
      )
    ).text();
    expect(inspected).not.toContain('oneOf');
    expect(inspected).not.toContain('isOneOf');
  });
});

describe('incremental delivery profile', () => {
  test.each(['text/event-stream', 'multipart/mixed'])(
    'yields to the event loop while draining a ready list over %s',
    async accept => {
      const runtime = createGraphQL({ features: { incrementalDelivery: true } });
      const run = createFetchHandler(
        runtime.createRunner({
          schema: runtime.schemaFromSDL(sdl),
          root: { values: Array.from({ length: 20_000 }, (_, i) => i) },
        }),
      );
      const response = await run(post('{ values @stream(initialCount: 0) }', undefined, accept));
      const reader = response.body!.getReader();
      let chunks = 0;
      const sample = new Promise<number>(resolve => setImmediate(() => resolve(chunks)));
      while (!(await reader.read()).done) chunks++;
      const partial = await sample;
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(chunks);
    },
  );

  test.each(['text/event-stream', 'multipart/mixed'])(
    'delivers scoped @stream via %s only when enabled',
    async accept => {
      const on = createGraphQL({
        features: { fragmentArguments: true, incrementalDelivery: true },
      });
      const off = createGraphQL({ features: { fragmentArguments: true } });
      const query =
        '{ ...F(count: 2) } fragment F($count: Int!) on Query { values @stream(initialCount: $count) }';
      const enabled = createFetchHandler(on.createRunner({ schema: on.schemaFromSDL(sdl), root }));
      const disabled = createFetchHandler(
        off.createRunner({ schema: off.schemaFromSDL(sdl), root }),
      );
      const staged = await enabled(post(query, undefined, accept));
      expect(staged.headers.get('content-type')).toContain(accept);
      const text = await staged.text();
      expect(text).toContain('"values":[1,2]');
      expect(text).toContain('"items":[3]');
      expect(await (await enabled(post(query))).json()).toEqual({ data: { values: [1, 2, 3] } });
      expect((await disabled(post(query))).status).toBe(422);
      expect(
        await off.executeIncrementally({
          schema: off.schemaFromSDL(sdl),
          document: off.parse(query),
        }),
      ).toEqual({ errors: [{ message: 'Incremental delivery is disabled.' }] });
    },
  );

  test.each(Array.from({ length: 8 }, (_, i) => i))(
    'executes a regular request in profile %i',
    async i => {
      const runtime = createGraphQL({
        features: {
          fragmentArguments: !!(i & 1),
          oneOf: !!(i & 2),
          incrementalDelivery: !!(i & 4),
        },
      });
      const run = createFetchHandler(
        runtime.createRunner({ schema: runtime.schemaFromSDL(sdl), root }),
      );
      expect(await (await run(post('{ values }'))).json()).toEqual({ data: { values: [1, 2, 3] } });
    },
  );
});

test('isolates introspection imports from OneOf schema support', () => {
  const off = createGraphQL({ features: { oneOf: false } });
  const input = {
    __schema: {
      queryType: { name: 'Query' },
      types: [
        { kind: 'OBJECT' as const, name: 'Query', fields: [] },
        { kind: 'INPUT_OBJECT' as const, name: 'Choice', inputFields: [], isOneOf: true },
      ],
      directives: [],
    },
  };
  expect(() => off.schemaFromIntrospection(input)).toThrow(/@oneOf.*disabled/);
  expect(ordinary.schemaFromIntrospection(input).types.get('Choice')).toMatchObject({
    isOneOf: true,
  });
  expect(
    off
      .schemaFromIntrospection({
        __schema: {
          ...input.__schema,
          types: [input.__schema.types[0], { ...input.__schema.types[1], isOneOf: false }],
        },
      })
      .types.get('Choice'),
  ).toMatchObject({ isOneOf: false });
});

test('validates and plans trusted sources with the endpoint profile before serving', async () => {
  const source = '{ ...Chosen(n: 4) } fragment Chosen($n: Int!) on Query { echo(n: $n) }';
  const trustedDocuments = new Map([['query', source]]);
  const enabled = createFetchHandler(
    fragmentRuntime.createRunner({ schema, trustedDocuments, resolvers }),
  );
  const url = 'http://localhost/graphql?documentId=query';
  expect(
    await (
      await enabled(new Request(url, { headers: { 'GraphQL-Require-Preflight': '1' } }))
    ).json(),
  ).toEqual({ data: { echo: 4 } });
  expect(() =>
    ordinary.createRunner({ schema: ordinary.schemaFromSDL(sdl), trustedDocuments }),
  ).toThrow();

  const incremental = createGraphQL({ features: { incrementalDelivery: true } });
  const streamed = new Map([['query', '{ values @stream(initialCount: 1) }']]);
  const handler = createFetchHandler(
    incremental.createRunner({
      schema: incremental.schemaFromSDL(sdl),
      root,
      trustedDocuments: streamed,
    }),
  );
  const accept = { accept: 'multipart/mixed' };
  expect(
    await (
      await handler(new Request(url, { headers: { ...accept, 'GraphQL-Require-Preflight': '1' } }))
    ).text(),
  ).toContain('"items":[2,3]');
  expect(() =>
    ordinary.createRunner({ schema: ordinary.schemaFromSDL(sdl), trustedDocuments: streamed }),
  ).toThrow(/@stream/);
});

test.each([false, true])('WebSocket observes incremental profile %s', async incrementalDelivery => {
  const runtime = createGraphQL({ features: { incrementalDelivery } });
  const attach = runtime.createWebSocketRunner({
    schema: runtime.schemaFromSDL(sdl),
    root,
    connectionInitWaitTimeout: 0,
  });
  const messages: { type: string; payload?: unknown }[] = [];
  let finish!: () => void;
  const completed = new Promise<void>(resolve => {
    finish = resolve;
  });
  const local = attach({
    protocol: 'graphql-transport-ws',
    send(text) {
      const message = JSON.parse(text);
      messages.push(message);
      if (message.type === 'complete' || message.type === 'error') finish();
    },
    close() {
      finish();
    },
  });
  try {
    await local.receive('{"type":"connection_init"}');
    await local.receive(
      JSON.stringify({
        id: 'stream',
        type: 'subscribe',
        payload: { query: '{ values @stream(initialCount: 1) }' },
      }),
    );
    await completed;
    expect(messages.map(message => message.type)).toEqual(
      incrementalDelivery
        ? ['connection_ack', 'next', 'next', 'complete']
        : ['connection_ack', 'error'],
    );
    expect(messages[1].payload).toEqual(
      incrementalDelivery
        ? { data: { values: [1] }, pending: [{ id: '0', path: ['values'] }], hasNext: true }
        : [{ message: 'Unknown directive @stream.' }],
    );
  } finally {
    local.closed();
  }
});

test('binds unprofiled graphs without projecting source, rebuilding user records or replaying validation', async () => {
  const input = ordinary.parseSchema('type Query { value: Int }');
  const base = schemaFromSDL(input, { fieldPolicies: { 'Query.value': { costWeight: 1 } } });
  const schema = Object.defineProperties(base, {
    source: {
      get(): never {
        throw new Error('Unexpected source projection');
      },
    },
    document: {
      get(): never {
        throw new Error('Unexpected document projection');
      },
    },
  });
  for (let mask = 0; mask < 8; mask++) {
    const features = {
      oneOf: !!(mask & 1),
      incrementalDelivery: !!(mask & 2),
      fragmentArguments: !!(mask & 4),
    };
    const api = createGraphQL({ features });
    const document = api.parse('{ value }');
    const bound = api.plan(schema, document).schema;
    expect(api.plan(schema, document).schema).toBe(bound);
    expect(bound.types.get('Query')).toBe(schema.types.get('Query'));
    expect(bound.fieldPolicies).toBe(schema.fieldPolicies);
    expect(bound.interfaceImplementations).toBe(schema.interfaceImplementations);
    if (features.oneOf) expect(bound.types).toBe(schema.types);
    if (features.oneOf && !features.incrementalDelivery)
      expect(bound.directives).toBe(schema.directives);
    const type = bound.types.get('__Type');
    expect(bound.possibleTypes.get('__Type')?.[0]).toBe(type);
    expect(type?.kind === Kind.ObjectType && type.fieldMap.has('isOneOf')).toBe(features.oneOf);
    expect([...bound.directives.keys()]).toEqual([...api.schemaFromSDL(input).directives.keys()]);
    const run = createFetchHandler(api.createRunner({ schema, root: { value: 7 } }));
    expect(await (await run(post('{ value }'))).json()).toEqual({ data: { value: 7 } });
    expect(Object.getOwnPropertyDescriptor(bound, 'source')?.get).toBeDefined();
  }
  const invalid = schemaFromSDL(ordinary.parseSchema('type Query { bad: Unknown }'));
  const errors = validateSchema(invalid);
  expect(errors.length).toBeGreaterThan(0);
  expect(fragmentRuntime.validateSchema(invalid)).toBe(errors);
  expect(() => ordinary.createRunner({ schema: invalid })).toThrow();
});

test('checks disabled names and resolves incremental extension targets during profile import', () => {
  const on = createGraphQL({ features: { incrementalDelivery: true } });
  const off = createGraphQL({ features: { oneOf: false } });
  const marked = schemaFromSDL(
    ordinary.parseSchema('input Choice @oneOf { x: Int } type Query { ok: Int }'),
  );
  expect(() => off.validateSchema(marked)).toThrow(/@oneOf.*disabled/);
  const nested = schemaFromSDL(ordinary.parseSchema('type Query { q(x: Int @stream): Int }'));
  expect(() => ordinary.validateSchema(nested)).toThrow(/@stream.*disabled/);
  const custom = schemaFromSDL(
    ordinary.parseSchema('directive @defer on FIELD type Query { q: Int }'),
  );
  expect(() => ordinary.validateSchema(custom)).toThrow(/@defer.*disabled/);
  const bound = on.plan(custom, on.parse('{ q }')).schema;
  expect(bound.directives.get('defer')?.locations).toEqual(['FIELD']);
  expect(bound.directives.get('defer')?.builtin).toBe(true);
  const input = parseSchemaExtension(`
    type Query { q: Int }
    directive @tag on DIRECTIVE_DEFINITION
    extend directive @defer @tag
  `);
  const extended = schemaFromSDL(input);
  expect(validateSchema(extended).map(issue => issue.code)).toContain('directiveExtensionDefined');
  expect(on.validateSchema(extended)).toEqual([]);
  expect(
    on.plan(extended, on.parse('{ q }')).schema.directives.get('defer')?.directives[0].name,
  ).toBe('tag');
  expect(() => ordinary.validateSchema(extended)).toThrow(/@defer.*disabled/);
});

test('applies newly enabled directive extensions locally and retains independent failures', () => {
  const on = createGraphQL({ features: { incrementalDelivery: true } });
  const input = parseSchemaExtension(`
    type Query { q: Int }
    directive @tag on DIRECTIVE_DEFINITION
    extend directive @defer @tag
    extend directive @stream @tag
    extend directive @defer @tag
    extend directive @unknown @tag
  `);
  const base = schemaFromSDL(input);
  const imported = on.plan(base, on.parse('{ q }')).schema;
  expect(imported.types).toBe(base.types);
  expect(imported.directives.get('defer')?.directives).toHaveLength(2);
  expect(imported.directives.get('stream')?.directives).toHaveLength(1);
  expect(base.directives.has('defer')).toBe(false);
  expect(base.buildErrors).toHaveLength(4);
  const codes = (schema: typeof imported) =>
    validateSchema(schema)
      .map(issue => [issue.code, issue.coordinate])
      .sort();
  expect(codes(imported)).toEqual(codes(on.schemaFromSDL(input)));
  expect(codes(imported)).toContainEqual(['directiveExtensionDefined', '@unknown']);
  expect(codes(imported)).toContainEqual(['directiveExtensionNotReapplied', '@defer']);
  expect(codes(on.extendSchema(imported, 'extend type Query { y: Int }'))).toEqual(codes(imported));
});

test('retains unresolved introspection extensions when replacing the OneOf introspection type', () => {
  const input = parseSchemaExtension('type Query { x: Int } extend type __Type @missing');
  const off = createGraphQL({ features: { oneOf: false, incrementalDelivery: true } });
  const base = schemaFromSDL(input);
  const expected = off.validateSchema(off.schemaFromSDL(input));
  expect(expected.map(issue => issue.code)).toEqual([
    'extensionTargetDefined',
    'directivesDefined',
  ]);
  expect(off.validateSchema(base)).toEqual(expected);
  expect(off.validateSchema(off.extendSchema(base, 'extend type Query { y: Int }'))).toEqual(
    expected,
  );
  expect(validateSchema(base)).toEqual(expected);
});

test('ignores enumerable inspection getters on structural imports', () => {
  const schema = {
    ...schemaFromSDL(ordinary.parseSchema('type Query { value: Int }')),
    get source(): never {
      throw new Error('read source');
    },
    get document(): never {
      throw new Error('read document');
    },
  };
  for (const api of [
    ordinary,
    createGraphQL({ features: { oneOf: false, incrementalDelivery: true } }),
  ]) {
    expect(api.validateSchema(schema)).toEqual([]);
  }
});

test.each([
  [
    'defer',
    '(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT',
    '{ ... @defer { q } }',
  ],
  [
    'stream',
    '(if: Boolean! = true, label: String, initialCount: Int! = 0) on FIELD',
    '{ q @stream }',
  ],
])(
  'rejects a visible standard @%s without applications on ordinary import',
  (name, signature, query) => {
    const on = createGraphQL({ features: { incrementalDelivery: true } });
    const base = schemaFromSDL(
      ordinary.parseSchema('type Query { q: [Int] } directive @' + name + signature),
    );
    for (const schema of [base, { ...base }]) {
      expect(() => ordinary.validateSchema(schema)).toThrow(
        'The @' + name + ' directive is disabled.',
      );
      expect(() => ordinary.validate(schema, ordinary.parse(query))).toThrow(/disabled/);
      expect(on.validate(schema, on.parse(query))).toEqual([]);
    }
  },
);

test.each(['defer', 'stream'])(
  'reconstructs moved implicit @%s applications as extensions',
  name => {
    const on = createGraphQL({ features: { incrementalDelivery: true } });
    const source = 'type Query { q: Int } directive @tag on DIRECTIVE_DEFINITION';
    const base = schemaFromSDL(parseSchemaExtension(source));
    const extension = 'extend directive @' + name + ' @tag';
    const donor = on.schemaFromSDL(parseSchemaExtension(source + ' ' + extension));
    const directive = donor.directives.get(name)!;
    for (const record of [directive, { ...directive }]) {
      const copy = { ...base, directives: new Map(base.directives).set(name, record) };
      const bound = on.plan(copy, on.parse('{ q }')).schema;
      expect(on.validateSchema(copy)).toEqual([]);
      for (const graph of [
        copy,
        bound,
        on.extendSchema(bound, 'extend type Query { x: String }'),
      ]) {
        expect(printSchema(graph)).toContain(extension);
        expect(printSchema(graph)).not.toContain('directive @' + name + '(');
      }
      expect(() => ordinary.validateSchema(copy)).toThrow(/disabled/);
    }
  },
);

test('rebuilds stale derived indexes even when a structural import has the requested profile', () => {
  const base = ordinary.schemaFromSDL('type Query { old: Int }');
  const query = base.types.get('Query');
  if (query?.kind !== Kind.ObjectType) throw new Error('Expected Query');
  const field = { ...query.fields[0], name: 'current' };
  const copy = { ...base, types: new Map(base.types).set('Query', { ...query, fields: [field] }) };
  const document = ordinary.parse('{ current }');
  const bound = ordinary.plan(copy, document).schema;
  expect(ordinary.plan(copy, document).schema).not.toBe(bound);
  expect(ordinary.plan(bound, document).schema).toBe(bound);
  expect(ordinary.validate(copy, document)).toEqual([]);
  expect(bound.possibleTypes.get('Query')?.[0]).toBe(bound.types.get('Query'));
  expect(ordinary.validate(copy, ordinary.parse('{ old }'))).toHaveLength(1);
});

test('rejects duplicate foreign names before checking directives on discarded records', () => {
  const source = ordinary.parseSchema('type Query { q: Int }');
  const duplicate = schemaFromSDL(ordinary.parseSchema('type Query @defer { z: Int }')).types.get(
    'Query',
  )!;
  for (const base of [ordinary.schemaFromSDL(source), schemaFromSDL(source)]) {
    const copy = { ...base, types: new Map(base.types).set('extra', duplicate) };
    const extended = ordinary.extendSchema(copy, 'extend type Query { y: Int }');
    for (const graph of [copy, extended]) {
      expect(validateSchema(graph).map(issue => issue.code)).toEqual(['typeNamesUnique']);
      expect(ordinary.validateSchema(graph).map(issue => issue.code)).toEqual(['typeNamesUnique']);
    }
    expect(() => ordinary.createRunner({ schema: copy })).toThrow('Duplicate type Query.');
  }
});

test('takes the receiving profile on structural imports and keeps owned profiles bound', () => {
  const bound = fragmentRuntime.schemaFromSDL('type Query { q: Int }');
  const copy = { ...bound };
  expect(schemaProfile(copy)).toBeUndefined();
  const descriptors = Object.create(
    Object.getPrototypeOf(bound),
    Object.getOwnPropertyDescriptors(bound),
  );
  expect(schemaProfile(descriptors)).toBeUndefined();
  expect(ordinary.validateSchema(descriptors)).toEqual([]);
  expect(() => ordinary.validateSchema(bound)).toThrow('different feature profile');
  expect(ordinary.validateSchema(copy)).toEqual([]);
  const source = 'query { ...F(n: 1) } fragment F($n: Int) on Query { q }';
  const document = fragmentRuntime.parse(source);
  expect(ordinary.validate(copy, document)[0]?.message).toContain(
    'Fragment arguments are disabled',
  );
  expect(() => ordinary.plan(copy, document)).toThrow();
});

test('validates @stream(if: false) on explicit runtime subscribe while SSE and WebSocket runners reject unknown @stream per LLP 0016', async () => {
  const incremental = createGraphQL({ features: { incrementalDelivery: true } });
  const subSchema = incremental.schemaFromSDL(`
    type Query { ok: Int }
    type Subscription { event: Event }
    type Event { more: [Int!]! }
  `);
  const query = 'subscription { event { more @stream(if: false) } }';
  const subscribeResolvers = {
    'Subscription.event': async function* () {
      yield { event: { more: [1, 2] } };
    },
  };

  const direct = await incremental.subscribe({
    schema: subSchema,
    document: incremental.parse(query),
    validate: true,
    subscribeResolvers,
  });
  expect('next' in direct).toBe(true);
  if ('next' in direct) {
    try {
      expect(await direct.next()).toEqual({
        done: false,
        value: { data: { event: { more: [1, 2] } } },
      });
    } finally {
      await direct.return?.();
    }
  }

  const sseHandler = createFetchHandler(
    incremental.createRunner({ schema: subSchema, subscribeResolvers }),
  );
  const sseResponse = await sseHandler(
    new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ query }),
    }),
  );
  expect(await sseResponse.text()).toContain('Unknown directive @stream.');

  const attach = incremental.createWebSocketRunner({
    schema: subSchema,
    subscribeResolvers,
    connectionInitWaitTimeout: 0,
  });
  const wsMessages: { type: string; payload?: unknown }[] = [];
  let done!: () => void;
  const finished = new Promise<void>(resolve => {
    done = resolve;
  });
  const socket = attach({
    protocol: 'graphql-transport-ws',
    send(text) {
      const msg = JSON.parse(text);
      wsMessages.push(msg);
      if (msg.type === 'complete' || msg.type === 'error') done();
    },
    close() {
      done();
    },
  });
  try {
    await socket.receive('{"type":"connection_init"}');
    await socket.receive(JSON.stringify({ id: 'sub', type: 'subscribe', payload: { query } }));
    await finished;
    expect(wsMessages).toEqual([
      { type: 'connection_ack' },
      { id: 'sub', type: 'error', payload: [{ message: 'Unknown directive @stream.' }] },
    ]);
  } finally {
    socket.closed();
  }
});

test('request and subscription preparation aborts keep fixed public messages under masking and preserve abort cause', async () => {
  const { responseErrorCause } = await import('@gqqql/errors');
  const { markSafeError } = await import('../index');
  const abortSchema = ordinary.schemaFromSDL(`
    scalar Tag
    type Query { echo(tag: Tag): String }
    type Subscription { ping(tag: Tag): String }
  `);

  const reqController = new AbortController();
  const safeReason = markSafeError(new Error('private-safe-abort-reason'));
  const runner = ordinary.createRunner({
    schema: abortSchema,
    scalars: new Map([
      [
        'Tag',
        {
          coerceInput(value: unknown) {
            reqController.abort(safeReason);
            return value;
          },
        },
      ],
    ]),
    resolvers: { 'Query.echo': (_p, args) => String(args.tag) },
  });
  const reqOutcome = await runner.run(
    {
      query: 'query($t: Tag) { echo(tag: $t) }',
      variables: { t: 'x' },
    },
    { signal: reqController.signal },
  );
  expect(reqOutcome.result).toEqual({
    data: null,
    errors: [{ message: 'Execution was aborted.' }],
  });
  expect(responseErrorCause(reqOutcome.result.errors![0])).toBe(safeReason);

  const subController = new AbortController();
  const subReason = new Error('private-sub-abort-reason');
  const subResult = await ordinary.subscribe({
    schema: abortSchema,
    document: ordinary.parse('subscription($t: Tag) { ping(tag: $t) }'),
    variables: { t: 'x' },
    signal: subController.signal,
    scalars: new Map([
      [
        'Tag',
        {
          coerceInput(value: unknown) {
            subController.abort(subReason);
            return value;
          },
        },
      ],
    ]),
    subscribeResolvers: {
      'Subscription.ping': async function* () {
        yield { ping: 'ok' };
      },
    },
  });
  expect('errors' in subResult).toBe(true);
  if ('errors' in subResult) {
    expect(subResult.errors).toEqual([{ message: 'Subscription was aborted.' }]);
    expect(responseErrorCause(subResult.errors[0])).toBe(subReason);
  }
});

// @ref LLP 0009#subscription-source-failures
test('hands the failed close of an aborted subscription source to the host', async () => {
  const graphql = createGraphQL({ features: { incrementalDelivery: true } });
  const failure = new Error('cleanup');
  const cleanup = vi.fn();
  const controller = new AbortController();
  const result = await graphql.subscribe({
    schema: graphql.schemaFromSDL('type Query { a: Int } type Subscription { ping: Int }'),
    document: graphql.parse('subscription { ping }'),
    signal: controller.signal,
    fallbackSubscribeResolver: () => {
      controller.abort();
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: 1 }),
          return: () => Promise.reject(failure),
        }),
      };
    },
    ...{ [sourceCleanup]: cleanup },
  });
  expect(result).toEqual({ errors: [{ message: 'Subscription was aborted.' }] });
  expect(cleanup).toHaveBeenCalledOnce();
  await expect(cleanup.mock.calls[0][0]).rejects.toBe(failure);
});
