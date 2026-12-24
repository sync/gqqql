import { createFetchHandler } from '@gqqql/runtime/fetch';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { limitCases, limitSchema } from '../../../../verification/helpers/runner-limits';
import { buildTestSchema } from '../../../../verification/helpers/schema';
// @ref LLP 0018#admission-pipeline
import { Kind } from '@gqqql/ast';
import { resolveFeatures } from '@gqqql/ast/internal';
import { responseErrorCause } from '@gqqql/errors';
import type { FieldResolver } from '@gqqql/execution';
import { parse } from '@gqqql/query-parser';
import { extendSchema, schemaFromSDL } from '@gqqql/schema';
import {
  bindNativeField,
  createNativeFieldTemplate,
  createNativeType,
  createNativeTypeRef,
  finishBuilderSchema,
  schemaValidationRequired,
  withIncrementalDirectives,
} from '@gqqql/schema/internal';
import { parseSchema, parseSchemaExtension } from '@gqqql/schema-parser';
import { validate } from '@gqqql/validation';
import { validate as validateAdmission } from '@gqqql/validation/internal';
import { once } from 'node:events';
import { createServer, request as nodeRequest } from 'node:http';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createRunner, markSafeError, type RunnerSecurityPolicy } from '../runner';
import { createNodeHandler } from '../node';
import { resolveSecurity } from '../security';
import { createGraphQL } from '../index';
import { createWebSocketRunner, graphqlTransportWs } from '../websocket';

const input = parseSchema(limitSchema);
const schema = schemaFromSDL(input);

const endpoint = 'http://localhost/graphql';
const bodyHeaders = { 'Content-Type': 'application/json' };
const preflight = { 'GraphQL-Require-Preflight': '1' };
const limitCode = 'OPERATION_LIMIT_EXCEEDED';
const timeout = { extensions: { code: 'OPERATION_TIMEOUT' } };
const masked = { message: 'Internal server error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } };

test('accounts for the widest output before first visiting its parent scope', async () => {
  const schema = buildTestSchema('type Query { row: Row } type Row { values: [[[Int!]!]!]! }');
  const runner = createRunner({ schema, security: { limits: { maxListDepth: 2 } } });
  for (const query of ['{ row { values } }', '{ row { alias: values } }']) {
    expect(await runner.run({ query })).toMatchObject({
      phase: 'validation',
      result: { errors: [{ message: 'GraphQL document exceeds maxListDepth.' }] },
    });
  }
});

test('keeps the first field definition for list admission when schema checks are disabled', async () => {
  const schema = buildTestSchema('type Query { values: [[[Int]]] values: Int }');
  const runner = createRunner({
    schema,
    validateSchema: false,
    security: { limits: { maxListDepth: 2 } },
  });
  expect(await runner.run({ query: '{ values }' })).toMatchObject({
    phase: 'validation',
    result: {
      errors: [
        { message: 'GraphQL document exceeds maxListDepth.', extensions: { code: limitCode } },
      ],
    },
  });
});

test('bounds ofType on open runners with structural and proven builder schemas', async () => {
  const int = createNativeTypeRef({}, Kind.NamedType, 'Int', 'scalar');
  const field = bindNativeField('x', createNativeFieldTemplate({}, int));
  const root = createNativeType(Kind.ObjectType, 'Query', undefined, [], [field]);
  const proven = finishBuilderSchema(
    new Map([['Query', root]]),
    { query: 'Query' },
    resolveFeatures(),
    null,
    undefined,
  );
  expect(schemaValidationRequired(proven)).toBe(false);
  const query = (n: number) =>
    '{ __type(name: "Query") { ofType { ...Tail } } } fragment Tail on __Type { ' +
    'ofType { '.repeat(n - 1) +
    'name' +
    ' }'.repeat(n - 1) +
    ' }';
  for (const options of [{ schema: { ...schema }, validateSchema: false }, { schema: proven }]) {
    const runner = createRunner({
      ...options,
      security: { introspection: { maxSelfReferences: Infinity } },
    });
    expect((await runner.run({ query: query(10) })).phase).toBe('execution');
    expect(await runner.run({ query: query(11) })).toMatchObject({
      phase: 'validation',
      result: {
        errors: [
          {
            message: 'GraphQL document exceeds maxSelfReferences.',
            extensions: { code: limitCode },
          },
        ],
      },
    });
  }
});

test('does not echo an operation selector supplied outside the parsed source', async () => {
  const request = { query: 'query Q { one }', operationName: 'other'.repeat(1024) };
  const { result } = await createRunner({ schema }).run(request);
  expect(result).toEqual({ errors: [{ message: 'Unknown operation.' }] });
});

test('reports the containing input without echoing an unknown variable key', async () => {
  const schema = buildTestSchema(
    'input I { n: Int } input Pick @oneOf { n: Int } type Query { f(i: I p: Pick): Int }',
  );
  const runner = createRunner({ schema });
  for (const [name, type] of [
    ['i', 'I'],
    ['p', 'Pick'],
  ]) {
    const query = 'query($x:' + type + '){ f(' + name + ':$x) }';
    const variables = { x: { ['k'.repeat(10000)]: 0 } };
    const { result } = await runner.run({ query, variables });
    expect(result).toMatchObject({ errors: [{ extensions: { inputPath: ['x'] } }] });
    expect(JSON.stringify(result)).not.toContain('kkk');
  }
});

function post(query: string, accept = 'application/graphql-response+json'): Request {
  return new Request(endpoint, {
    method: 'POST',
    headers: { ...bodyHeaders, Accept: accept },
    body: JSON.stringify({ query }),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('reports extreme nesting as a parse limit even when the configured ceiling is infinite', async () => {
  const runner = createRunner({
    schema,
    security: { limits: { maxSyntaxNesting: Infinity, maxTokens: Infinity } },
  });
  const query = '{ child '.repeat(8192) + 'value' + '}'.repeat(8192);
  expect(await runner.run({ query })).toMatchObject({
    phase: 'parse',
    result: {
      errors: [
        { message: 'GraphQL source exceeds maxSyntaxNesting.', extensions: { code: limitCode } },
      ],
    },
  });
});

test.each([
  ['maxSourceCodeUnits', 7, '{ one }', '{ two } ', 'parse'],
  ['maxTokens', 3, '{ one } # ignored', '{ one two }', 'parse'],
  ['maxNameCodeUnits', 3, '{ two: one }', '{ over: one }', 'parse'],
  ['maxSyntaxNesting', 2, '{ child { value } }', '{ child { child { value } } }', 'parse'],
  ['maxDepth', 2, '{ child { value } }', '{ child { child { value } } }', 'validation'],
  ['maxListDepth', 2, '{ list { list { value } } }', '{ list { deepList } }', 'validation'],
  [
    'maxSelfReferences',
    1,
    '{ child { child { child { value } } } }',
    '{ child { child { child { child { value } } } } }',
    'validation',
  ],
  ['maxAliasesPerOperation', 1, '{ a: one two }', '{ a: one b: two }', 'validation'],
  ['maxDirectivesPerDocument', 1, '{ one @tag two }', '{ one @tag two @tag }', 'validation'],
  ['maxDirectivesPerLocation', 1, '{ one @tag two @tag }', '{ one @tag @tag }', 'validation'],
  ['maxQueryRootKeys', 1, '{ one one }', '{ one two }', 'validation'],
  ['maxMutationRootKeys', 1, 'mutation { one one }', 'mutation { one two }', 'validation'],
  [
    'maxExpandedSelections',
    4,
    '{ ...F ...F } fragment F on Query { one }',
    '{ ...F ...F ...F } fragment F on Query { one }',
    'validation',
  ],
  ['maxFieldMergeComparisons', 2, '{ one one }', '{ one one one }', 'validation'],
] as const)('%s accepts its boundary and rejects above it', async (name, value, ok, bad, phase) => {
  const runner = createRunner({ schema, security: { limits: { [name]: value } } });
  const runFetch = createFetchHandler(runner);
  expect((await runner.run({ query: ok })).phase).toBe('execution');
  expect(await runner.run({ query: bad })).toMatchObject({
    phase,
    result: {
      errors: [{ message: expect.stringContaining(name), extensions: { code: limitCode } }],
    },
  });
  const response = await runFetch(post(bad));
  expect(response.status).toBe(phase === 'parse' ? 400 : 422);
  expect(await response.json()).not.toHaveProperty('data');
  expect(
    (await createRunner({ schema, security: { limits: { [name]: Infinity } } }).run({ query: bad }))
      .phase,
  ).toBe('execution');
  const allowsZero = [
    'maxSelfReferences',
    'maxAliasesPerOperation',
    'maxDirectivesPerDocument',
    'maxDirectivesPerLocation',
  ].includes(name);
  for (const invalid of allowsZero ? [-1] : [0, -1]) {
    expect(() => createRunner({ schema, security: { limits: { [name]: invalid } } })).toThrow(
      RangeError,
    );
  }
});

test.each(limitCases)(
  '%s preserves the limit minus one, exact limit and limit plus one',
  async (name, limit, below, at, above, phase) => {
    const runner = createRunner({ schema, security: { limits: { [name]: limit } } });
    for (const query of [below, at]) {
      expect((await runner.run({ query })).phase).toBe('execution');
    }
    expect(await runner.run({ query: above })).toMatchObject({
      phase,
      result: {
        errors: [{ message: expect.stringContaining(name), extensions: { code: limitCode } }],
      },
    });
  },
);

test.each([
  [
    'maxDepth',
    'Item.value',
    '{ child { value } }',
    '{ child { child { value } } }',
    '{ child { child { child { value } } } }',
    3,
  ],
  [
    'maxListDepth',
    'Item.value',
    '{ child { value } }',
    '{ list { value } }',
    '{ list { list { value } } }',
    1,
  ],
  [
    'maxSelfReferences',
    'Item.child',
    '{ child { child { value } } }',
    '{ child { child { child { value } } } }',
    '{ child { child { child { child { value } } } } }',
    1,
  ],
] as const)(
  'keeps stricter coordinate overrides at the %s boundary',
  async (name, coordinate, below, at, above, limit) => {
    const runner = createRunner({
      schema,
      security: {
        limits: {
          [name]: 8,
          coordinateOverrides: { [coordinate]: { [name]: limit } },
        },
      },
    });
    for (const query of [below, at]) {
      expect((await runner.run({ query })).phase).toBe('execution');
    }
    expect(await runner.run({ query: above })).toMatchObject({
      phase: 'validation',
      result: {
        errors: [{ message: expect.stringContaining(name), extensions: { code: limitCode } }],
      },
    });
  },
);

const unlimitedIntrospection = {
  maxDepth: Infinity,
  maxListDepth: Infinity,
  maxSelfReferences: Infinity,
  coordinateOverrides: { '__Type.ofType': { maxSelfReferences: Infinity } },
};
const unlimited = {
  maxSourceCodeUnits: Infinity,
  maxTokens: Infinity,
  maxSyntaxNesting: Infinity,
  maxDepth: Infinity,
  maxListDepth: Infinity,
  maxSelfReferences: Infinity,
  maxAliasesPerOperation: Infinity,
  maxDirectivesPerDocument: Infinity,
  maxDirectivesPerLocation: Infinity,
  maxIncrementalDirectives: Infinity,
  maxQueryRootKeys: Infinity,
  maxMutationRootKeys: Infinity,
  maxExpandedSelections: Infinity,
  maxFieldMergeComparisons: Infinity,
};

test.each([8, 128])('only compiles reached admission scopes across %i unrelated types', width => {
  const wide = buildTestSchema(
    'type Query { value: Int } ' +
      Array.from({ length: width }, (_, i) => 'type T' + i + ' { x: Int }').join(' '),
  );
  const visited: string[] = [];
  for (const type of wide.types.values()) {
    if (type.kind !== Kind.ObjectType || type.name.startsWith('__')) continue;
    const fields = type.fields;
    Object.defineProperty(type, 'fields', {
      get() {
        visited.push(type.name);
        return fields;
      },
    });
  }
  expect(resolveSecurity(wide, undefined, true).validation.admission).toBeUndefined();
  expect(
    resolveSecurity(
      wide,
      {
        limits: { ...unlimited, maxVariableListDepth: Infinity },
        introspection: unlimitedIntrospection,
      },
      false,
    ).validation.admission,
  ).toBeUndefined();
  expect(visited).toEqual([]);

  const { validation } = resolveSecurity(wide, undefined, false);
  expect(visited).toHaveLength(width + 1);
  expect(new Set(visited).size).toBe(width + 1);
  visited.length = 0;
  const document = { ...parse('{ value }') };
  expect(validateAdmission(wide, document, validation)).toEqual([]);
  expect([...new Set(visited)]).toEqual(['Query']);
  visited.length = 0;
  expect(validateAdmission(wide, { ...document }, validation)).toEqual([]);
  expect(visited).toEqual([]);
});

describe('maxVariableListDepth', () => {
  const listSDL = `
    scalar JSON
    input Grid { rows: [[Int!]]! }
    type Query { events(after: JSON): Int grid(input: Grid): Int flat(ids: [ID]): Int }
    type Subscription { events(after: JSON): Int }
  `;
  const lists = buildTestSchema(listSDL);
  const flat = buildTestSchema('scalar JSON type Query { events(after: JSON): Int }');
  const wrapped = (depth: number) => '['.repeat(depth) + 'Int' + ']'.repeat(depth);
  const inList = (depth: number) => 'query($v: ' + wrapped(depth) + ') { events(after: [$v]) }';
  const rejection = {
    phase: 'validation',
    result: {
      errors: [
        {
          message: 'GraphQL document exceeds maxVariableListDepth.',
          extensions: { code: limitCode },
        },
      ],
    },
  };

  test.each([
    ['default policy', {}],
    ['configured rules', { additionalRules: [() => ({})] }],
    ['scalar hooks', { scalars: new Map([['JSON', { coerceLiteral: () => null }]]) }],
  ] as const)(
    'rejects variables nested beyond every schema input position with %s',
    async (_, options) => {
      const runner = createRunner({ schema: lists, ...options });
      const runFetch = createFetchHandler(runner);
      const variables = { v: [0, 0, 0] };
      for (const query of [
        inList(3),
        inList(127),
        'query($v: [[[Int!]!]!]!) { events(after: { key: $v }) }',
        'query($v: [[[Int]]] = [1]) { events(after: [$v]) }',
      ]) {
        const outcome = await runner.run({ query, variables });
        expect(outcome).toMatchObject(rejection);
        expect(outcome.result).not.toHaveProperty('data');
      }
      const response = await runFetch(
        new Request(endpoint, {
          method: 'POST',
          headers: { ...bodyHeaders, Accept: 'application/graphql-response+json' },
          body: JSON.stringify({ query: inList(127), variables }),
        }),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ errors: rejection.result.errors });
    },
  );

  test('admits variables at the deepest schema input list depth', async () => {
    const runner = createRunner({ schema: lists });
    for (const [query, variables] of [
      ['query($v: [[Int!]]!) { grid(input: { rows: $v }) }', { v: [[1, 2], [3]] }],
      ['query($v: [ID]) { flat(ids: $v) }', { v: ['a'] }],
    ] as const) {
      const outcome = await runner.run({ query, variables });
      expect(outcome.phase).toBe('execution');
      expect(outcome.result.errors).toBeUndefined();
    }
    const seen: unknown[] = [];
    const hooked = createRunner({
      schema: lists,
      scalars: new Map([['JSON', { coerceLiteral: (_, variables) => seen.push(variables.v) }]]),
    });
    for (const query of ['query($v: [[Int!]!]!) { events(after: [$v]) }', inList(1)]) {
      const outcome = await hooked.run({ query, variables: { v: [0, 0] } });
      expect(outcome.phase).toBe('execution');
      expect(outcome.result.errors).toBeUndefined();
    }
    expect(seen).toEqual([
      [[0], [0]],
      [0, 0],
    ]);
  });

  test('admits one list wrapper when the schema has no list input position', async () => {
    const runner = createRunner({ schema: flat });
    expect((await runner.run({ query: inList(1), variables: { v: [0, 0] } })).phase).toBe(
      'execution',
    );
    expect(await runner.run({ query: inList(2), variables: { v: [0, 0] } })).toMatchObject(
      rejection,
    );
  });

  test('accepts an explicit ceiling in place of the schema depth', async () => {
    const limited = (maxVariableListDepth: number) =>
      createRunner({ schema: lists, security: { limits: { maxVariableListDepth } } });
    for (const [limit, depth, phase] of [
      [1, 1, 'execution'],
      [1, 2, 'validation'],
      [3, 3, 'execution'],
      [3, 4, 'validation'],
      [Infinity, 127, 'execution'],
    ] as const) {
      expect(
        (await limited(limit).run({ query: inList(depth), variables: { v: [0] } })).phase,
      ).toBe(phase);
    }
    for (const invalid of [0, -1, 1.5]) expect(() => limited(invalid)).toThrow(RangeError);
  });

  test.each([
    'type Query { field(arg: [[[Int!]!]!]): Int }',
    'directive @tag(arg: [[[Int!]!]!]) on FIELD type Query { field: Int }',
    'input Filter { arg: [[[Int!]!]!] } type Query { field(filter: Filter): Int }',
  ])('derives the default from schema inputs in %s', source => {
    expect(
      resolveSecurity(buildTestSchema(source), undefined, false).limits.maxVariableListDepth,
    ).toBe(3);
  });

  test('skips schema input traversal for trusted runners and explicit overrides', () => {
    const directives = vi.spyOn(lists.directives, 'values');
    resolveSecurity(lists, { limits: { maxVariableListDepth: 1 } }, false);
    resolveSecurity(lists, undefined, true);
    expect(directives).not.toHaveBeenCalled();
    resolveSecurity(lists, undefined, false);
    expect(directives).toHaveBeenCalledOnce();
  });

  test('keeps shared parses scoped to the runner and skips the ceiling for trusted documents', async () => {
    const query = inList(3);
    const variables = { v: [1] };
    const parseCache = new Map();
    const strict = createRunner({ schema: lists, parseCache });
    const lax = createRunner({
      schema: lists,
      parseCache,
      security: { limits: { maxVariableListDepth: 3 } },
    });
    for (let i = 0; i < 2; i++) {
      expect((await lax.run({ query, variables })).phase).toBe('execution');
      expect(await strict.run({ query, variables })).toMatchObject(rejection);
    }
    const trusted = createRunner({ schema: lists, trustedDocuments: new Map([['deep', query]]) });
    expect((await trusted.run({ documentId: 'deep', variables })).phase).toBe('execution');
  });

  test('applies to fragment variable definitions', async () => {
    const schema = createGraphQL({ features: { fragmentArguments: true } }).schemaFromSDL(listSDL);
    const runner = createRunner({ schema });
    const query = (depth: number) =>
      '{ ...F(a: [0, 0]) } fragment F($a: ' + wrapped(depth) + ') on Query { events(after: [$a]) }';
    expect((await runner.run({ query: query(2) })).phase).toBe('execution');
    expect(await runner.run({ query: query(3) })).toMatchObject(rejection);
  });

  test('bounds declarations without compiling field admission', async () => {
    const security = {
      limits: unlimited,
      introspection: unlimitedIntrospection,
    };
    expect(resolveSecurity(lists, security, false).validation.admission).toBeUndefined();
    const runner = createRunner({ schema: lists, security });
    expect(await runner.run({ query: inList(3) })).toMatchObject(rejection);
  });

  test('rejects over the WebSocket runner', async () => {
    const run = createWebSocketRunner({ schema: lists });
    const terminal = deferredPromise<unknown>();
    const connection = run({
      protocol: graphqlTransportWs,
      close() {
        terminal.reject(new Error('Unexpected protocol close'));
      },
      send(text) {
        const frame = JSON.parse(text);
        if (frame.type !== 'connection_ack') terminal.resolve(frame);
      },
    });
    try {
      await connection.receive('{"type":"connection_init"}');
      await connection.receive(
        JSON.stringify({
          type: 'subscribe',
          id: '1',
          payload: {
            query: 'subscription($v: [[[Int]]]) { events(after: [$v]) }',
            variables: { v: [0, 0, 0] },
          },
        }),
      );
      expect(await terminal.promise).toEqual({
        type: 'error',
        id: '1',
        payload: rejection.result.errors,
      });
    } finally {
      connection.closed();
    }
  });
});

test('does not use authored bounds for expanded fragments', async () => {
  const runner = createRunner({ schema, security: { limits: { maxExpandedSelections: 4 } } });
  const fragment = ' fragment F on Query { one }';
  expect((await runner.run({ query: '{ ...F ...F }' + fragment })).phase).toBe('execution');
  expect(await runner.run({ query: '{ ...F ...F ...F }' + fragment })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: expect.stringContaining('maxExpandedSelections') }] },
  });
});

test('rechecks failed admission on each use of a cached parse', async () => {
  const runner = createRunner({ schema, security: { limits: { maxAliasesPerOperation: 1 } } });
  const body = { query: '{ a: one b: two }' };
  for (let i = 0; i < 3; i++) {
    expect(await runner.run(body)).toMatchObject({
      phase: 'validation',
      result: { errors: [{ message: expect.stringContaining('maxAliasesPerOperation') }] },
    });
  }
});

test('rejects repeated expansion and merge overflows before publishing passes for fused visitors', async () => {
  const rule = vi.fn(() => ({}));
  const runner = createRunner({
    schema,
    additionalRules: [rule],
    security: { limits: { maxExpandedSelections: 4, maxFieldMergeComparisons: 1 } },
  });
  for (const [query, name] of [
    ['{ ...F ...F ...F } fragment F on Query { one }', 'maxExpandedSelections'],
    ['{ one one one }', 'maxFieldMergeComparisons'],
  ]) {
    for (let i = 0; i < 2; i++) {
      expect((await runner.run({ query })).result.errors?.[0].message).toContain(name);
    }
  }
  expect(rule).toHaveBeenCalledTimes(4);
});

test('codes fixed merge work exhaustion even without admission ceilings', async () => {
  const query = '{ ' + 'one '.repeat(166_667) + '}';
  const runner = createRunner({ schema, security: { limits: unlimited } });
  expect(await runner.run({ query })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: 'Validation aborted.', extensions: { code: limitCode } }] },
  });
  expect(validate(schema, parse(query))).toEqual([{ message: 'Validation aborted.' }]);
  expect(() => createRunner({ schema, trustedDocuments: new Map([['wide', query]]) })).toThrow(
    'Invalid trusted document: Validation aborted.',
  );
});

test('codes the text cutoff while retaining preceding validation errors', async () => {
  const query =
    '{ ' + Array.from({ length: 400 }, (_, i) => 'missing' + i + 'x'.repeat(160)).join(' ') + ' }';
  const runner = createRunner({
    schema,
    security: { limits: { ...unlimited, maxValidationErrors: Infinity } },
  });
  const { phase, result } = await runner.run({ query });
  expect(phase).toBe('validation');
  expect(result.errors?.[0].message).toContain('missing0');
  expect(result.errors?.at(-1)).toEqual({
    message: 'Validation aborted.',
    extensions: { code: limitCode },
  });
});

test('the validation error cap still applies to a document proved below other budgets', async () => {
  const runner = createRunner({ schema, security: { limits: { maxValidationErrors: 2 } } });
  for (const [query, count] of [
    ['{ missing }', 1],
    ['{ missing absent }', 2],
    ['{ missing absent nope }', 2],
  ] as const) {
    expect((await runner.run({ query })).result.errors).toHaveLength(count);
  }
});

test('counts distinct root keys across inline fragments when the outer set fits the ceiling', async () => {
  const runner = createRunner({ schema, security: { limits: { maxQueryRootKeys: 2 } } });
  expect((await runner.run({ query: '{ one ... on Query { one two } }' })).phase).toBe('execution');
  expect(await runner.run({ query: '{ one ... on Query { two third: one } }' })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: 'GraphQL document exceeds maxQueryRootKeys.' }] },
  });
});

test.each([
  ['limits', 'maxDepth'],
  ['introspection', 'maxListDepth'],
  ['deadlines', 'queryMs'],
])('rejects null %s policies and numeric settings', (group, key) => {
  expect(() => createRunner({ schema, security: { [group]: null } })).toThrow(
    new TypeError('Expected security.' + group + ' to be an object.'),
  );
  expect(() => createRunner({ schema, security: { [group]: { [key]: null } } })).toThrow(
    new RangeError(
      key +
        ' must be a ' +
        (group === 'deadlines' ? 'nonnegative' : 'positive') +
        ' safe integer or Infinity.',
    ),
  );
});

test('snapshots policy settings, validates coordinate overrides and caps collected errors', async () => {
  const config = {
    limits: {
      maxValidationErrors: 2,
      coordinateOverrides: { 'Item.child': { maxSelfReferences: 2 } },
    },
  };
  const runner = createRunner({ schema, security: config });
  config.limits.maxValidationErrors = 1;
  config.limits.coordinateOverrides['Item.child'].maxSelfReferences = 1;
  const issues = await runner.run({ query: '{ missing absent nope }' });
  expect(issues.phase).toBe('validation');
  expect(issues.result.errors).toHaveLength(2);
  expect(
    (await runner.run({ query: '{ child { child { child { child { value } } } } }' })).phase,
  ).toBe('execution');
  expect(() =>
    createRunner({
      schema,
      security: { limits: { coordinateOverrides: { 'Item.unknown': { maxDepth: 2 } } } },
    }),
  ).toThrow(TypeError);
  expect(validate(schema, parse('{ missing absent nope }'))).toHaveLength(3);
});

test('trusted policies validate overrides without compiling open admission scopes', () => {
  expect(resolveSecurity(schema, undefined, false).validation.admission).toBeDefined();
  expect(resolveSecurity(schema, undefined, true).validation.admission).toBeUndefined();
  expect(
    resolveSecurity(schema, { introspection: { mode: 'deny' } }, true).validation.admission,
  ).toBeUndefined();
  for (const group of ['limits', 'introspection']) {
    const security = { [group]: { coordinateOverrides: { 'Item.unknown': { maxDepth: 1 } } } };
    expect(() => createRunner({ schema, trustedDocuments: new Map(), security })).toThrow(
      /Unknown security coordinate/,
    );
  }
});

test('applies a meta field ceiling only on the constrained fragment parent', async () => {
  const runner = createRunner({
    schema: buildTestSchema('type Query { a: A b: B } type A { n: Int } type B { n: Int }'),
    security: { limits: { coordinateOverrides: { 'A.__typename': { maxDepth: 1 } } } },
  });
  const read = (key: string) =>
    runner.run({
      query: `{ ${key} { ...F } } fragment F on ${key.toUpperCase()} { __typename }`,
    });
  expect(await read('a')).toMatchObject({
    phase: 'validation',
    result: { errors: [{ extensions: { code: limitCode } }] },
  });
  expect((await read('b')).phase).toBe('execution');
});

test('keeps overrides distinct when schema types share a meta field', async () => {
  const runner = createRunner({
    schema,
    security: {
      limits: {
        maxDepth: 1,
        coordinateOverrides: {
          'Query.__typename': { maxDepth: 1 },
          'Item.__typename': { maxDepth: 2 },
        },
      },
    },
  });
  expect((await runner.run({ query: '{ __typename child { __typename } }' })).phase).toBe(
    'execution',
  );
  expect(await runner.run({ query: '{ child { value } }' })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: 'GraphQL document exceeds maxDepth.' }] },
  });
});

test('counts UTF-16 source and nested type and literal containers on the parse path', async () => {
  const runner = createRunner({ schema, security: { limits: { maxSyntaxNesting: 3 } } });
  for (const query of ['query Q($ids: [[[ID]]]) { bulk(ids: $ids) }', '{ bulk(ids: [[[1]]]) }']) {
    expect((await runner.run({ query })).phase).toBe('parse');
    expect(() => parse(query)).not.toThrow();
  }
  const query = '{ one } # 🚀';
  const limited = createRunner({
    schema,
    security: { limits: { maxSourceCodeUnits: query.length - 1 } },
  });
  expect((await limited.run({ query })).phase).toBe('parse');
});

test('does not trust a cached AST under a different policy or exact source', async () => {
  const parseCache = new Map();
  const query = '{ one two }';
  const ordinary = createRunner({ schema, parseCache });
  const strict = createRunner({ schema, parseCache, security: { limits: { maxTokens: 3 } } });
  expect((await ordinary.run({ query })).phase).toBe('execution');
  const document = parseCache.get('2:' + query);
  expect((await strict.run({ query })).phase).toBe('parse');
  const other = '{ one }';
  parseCache.set('2:' + other, document);
  expect(await ordinary.run({ query: other })).toMatchObject({
    result: { data: { one: null } },
  });
  expect(parseCache.get('2:' + other)).not.toBe(document);
});

test('bounds each name by default on every sighting without echoing it', async () => {
  const at = 'a'.repeat(256);
  const query = `{ one ${at}a: two }`;
  const rejection = {
    message: 'GraphQL source exceeds maxNameCodeUnits.',
    locations: [{ line: 1, column: 7 }],
    extensions: { code: limitCode },
  };
  const runner = createRunner({ schema });
  const runFetch = createFetchHandler(runner);
  for (let sighting = 0; sighting < 3; sighting++) {
    expect(await runner.run({ query: `{ ${at}: one }` })).toMatchObject({
      phase: 'execution',
      result: { data: { [at]: null } },
    });
    expect(await runner.run({ query })).toEqual({
      phase: 'parse',
      result: { errors: [rejection] },
    });
    expect((await runner.run({ query: `{ ${at}a }` })).phase).toBe('parse');
  }
  const response = await runFetch(post(query));
  expect(response.status).toBe(400);
  expect(JSON.parse(await response.text())).toEqual({ errors: [rejection] });
  const url = endpoint + '?' + new URLSearchParams({ query });
  expect((await runFetch(new Request(url, { headers: preflight }))).status).toBe(400);
});

test('keeps the name ceiling when every other parser ceiling is disabled', async () => {
  const limits = { maxSourceCodeUnits: Infinity, maxTokens: Infinity, maxSyntaxNesting: Infinity };
  const query = `{ ${'a'.repeat(257)}: one }`;
  expect((await createRunner({ schema, security: { limits } }).run({ query })).phase).toBe('parse');
  expect(
    (
      await createRunner({
        schema,
        security: { limits: { ...limits, maxNameCodeUnits: 257 } },
      }).run({ query })
    ).phase,
  ).toBe('execution');
  const unbounded = createRunner({
    schema,
    security: { limits: { ...limits, maxNameCodeUnits: Infinity } },
  });
  expect((await unbounded.run({ query: `{ ${'a'.repeat(4096)}: one }` })).phase).toBe('execution');
});

test('does not reuse a host-cached AST admitted under a wider name ceiling', async () => {
  const parseCache = new Map();
  const query = `{ ${'a'.repeat(257)}: one }`;
  const wide = createRunner({
    schema,
    parseCache,
    security: { limits: { maxNameCodeUnits: Infinity } },
  });
  const strict = createRunner({ schema, parseCache });
  for (let sighting = 0; sighting < 2; sighting++) {
    expect((await wide.run({ query })).phase).toBe('execution');
    expect((await strict.run({ query })).phase).toBe('parse');
  }
  expect(parseCache.size).toBe(1);
});

test('reports an over-long name as a WebSocket operation error and exempts registered source', async () => {
  const query = `{ ${'a'.repeat(257)}: one }`;
  const terminal = deferredPromise<unknown>();
  const connection = createWebSocketRunner({ schema })({
    protocol: graphqlTransportWs,
    close() {
      terminal.reject(new Error('Unexpected protocol close'));
    },
    send(text) {
      const frame = JSON.parse(text);
      if (frame.type !== 'connection_ack') terminal.resolve(frame);
    },
  });
  try {
    await connection.receive('{"type":"connection_init"}');
    await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: { query } }));
    expect(await terminal.promise).toEqual({
      type: 'error',
      id: '1',
      payload: [
        {
          message: 'GraphQL source exceeds maxNameCodeUnits.',
          locations: [{ line: 1, column: 3 }],
          extensions: { code: limitCode },
        },
      ],
    });
  } finally {
    connection.closed();
  }
  const manifest = createRunner({ schema, trustedDocuments: new Map([['long', query]]) });
  expect((await manifest.run({ documentId: 'long' })).phase).toBe('execution');
});

test('bounds introspection by mode and always allows typename', async () => {
  const query = '{ alias: __type(name: "Query") { fields { name } } }';
  const bounded = createRunner({ schema, security: { introspection: { maxDepth: 2 } } });
  expect(await bounded.run({ query })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ extensions: { code: limitCode } }] },
  });
  const denied = createRunner({ schema, security: { introspection: { mode: 'deny' } } });
  expect(await denied.run({ query })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ extensions: { code: 'INTROSPECTION_DISABLED' } }] },
  });
  const trustedDocuments = new Map([
    ['schema', query],
    ['typename', '{ __typename }'],
  ]);
  const manifest = createRunner({
    schema,
    trustedDocuments,
    security: { limits: { maxTokens: 1 } },
  });
  expect((await manifest.run({ documentId: 'schema' })).phase).toBe('execution');
  expect(() =>
    createRunner({ schema, trustedDocuments, security: { introspection: { mode: 'deny' } } }),
  ).toThrow(/introspection/);
  expect(await denied.run({ query: '{ __typename }' })).toMatchObject({
    result: { data: { __typename: 'Query' } },
  });
  expect(await manifest.run({ documentId: 'typename' })).toMatchObject({
    result: { data: { __typename: 'Query' } },
  });
});

test.each(['GET', 'HEAD'])(
  'requires the configured preflight header on %s for both admission modes',
  async method => {
    const resolve = vi.fn(() => 8);
    for (const trusted of [false, true]) {
      const runner = createFetchHandler(
        createRunner({
          schema,
          resolvers: { 'Query.one': resolve },
          trustedDocuments: trusted ? new Map([['one', '{ one }']]) : undefined,
        }),
        { http: { preflightHeader: 'X-Require-Preflight' } },
      );
      const url =
        endpoint +
        '?' +
        new URLSearchParams(trusted ? { documentId: 'one' } : { query: '{ one }' });
      resolve.mockClear();
      expect((await runner(new Request(url, { method, headers: preflight }))).status).toBe(400);
      expect(resolve).not.toHaveBeenCalled();
      const success = await runner(
        new Request(url, { method, headers: { 'X-Require-Preflight': '1' } }),
      );
      expect(success.status).toBe(200);
      expect(await success.text()).toBe(method === 'HEAD' ? '' : '{"data":{"one":8}}');
      expect(resolve).toHaveBeenCalledOnce();
    }
  },
);

test.each(['GET', 'HEAD', 'POST'])(
  'rejects a relative Fetch URL on %s before dispatch',
  async method => {
    const context = vi.fn();
    for (const maxRequestTargetBytes of [8192, Infinity]) {
      const run = createFetchHandler(createRunner({ schema, createContext: context }), {
        http: { maxRequestTargetBytes },
      });
      const request = new Request(endpoint, {
        method,
        headers: { ...preflight, ...bodyHeaders, Accept: 'application/json' },
        body: method === 'POST' ? JSON.stringify({ query: '{ one }' }) : undefined,
      });
      Object.defineProperty(request, 'url', { value: '/graphql?query=%7Bone%7D' });
      const response = await run(request);
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toContain('text/plain');
      expect(await response.text()).toBe(method === 'HEAD' ? '' : 'Invalid request URL.');
    }
    expect(context).not.toHaveBeenCalled();
  },
);

describe('byte ceilings', () => {
  const json = JSON.stringify({ query: '{ one }' });
  const url = endpoint + '?query=%7B+one+%7D';
  const maxRequestTargetBytes = new URL(url).pathname.length + new URL(url).search.length;
  const runner = createRunner({
    schema,
    root: { one: 8 },
  });
  const runFetch = createFetchHandler(runner, {
    http: { maxBodyBytes: json.length, maxRequestTargetBytes },
  });

  test('Fetch counts the visible encoded target and reads the body only up to the rejection', async () => {
    expect((await runFetch(new Request(url, { headers: preflight }))).status).toBe(200);
    expect((await runFetch(new Request(url + '&', { headers: preflight }))).status).toBe(414);
    const cancelled = vi.fn();
    const chunks = [json.slice(0, 5), json.slice(5), ' ', ' extra'];
    const body = new ReadableStream(
      {
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(chunks.shift()!));
        },
        cancel: cancelled,
      },
      { highWaterMark: 0 },
    );
    const headers = { ...bodyHeaders, 'Content-Length': String(json.length) };
    const request = new Request(endpoint, {
      method: 'POST',
      headers,
      body,
      duplex: 'half',
    } as RequestInit);
    expect((await runFetch(request)).status).toBe(413);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(chunks).toEqual([' extra']);
    expect((await runFetch(post('{ one }'))).status).toBe(200);
  });

  test.each([json.length - 1, json.length, json.length + 1])(
    'checks Node fixed-length bodies with a declaration of %d bytes',
    async length => {
      const server = createServer(
        createNodeHandler(runner, { http: { maxBodyBytes: json.length, maxRequestTargetBytes } }),
      ).listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
        const request = nodeRequest('http://127.0.0.1:' + address.port + '/graphql', {
          method: 'POST',
          headers: { ...bodyHeaders, 'Content-Length': String(length) },
        });
        const response = once(request, 'response');
        if (length <= json.length)
          request.end(length === json.length ? json : JSON.stringify({ query: '{one }' }));
        else request.flushHeaders();
        const [reply] = await response;
        expect(reply.statusCode).toBe(length <= json.length ? 200 : 413);
        const chunks = [];
        for await (const chunk of reply) chunks.push(chunk);
        if (length <= json.length)
          expect(Buffer.concat(chunks).toString()).toBe('{"data":{"one":8}}');
        request.destroy();
      } finally {
        const stopped = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await stopped;
      }
    },
  );

  test('Node rejects an oversized chunked body before the upload ends and checks the raw target', async () => {
    const server = createServer(
      createNodeHandler(runner, { http: { maxBodyBytes: json.length, maxRequestTargetBytes } }),
    ).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      const base = 'http://127.0.0.1:' + address.port;
      const result = await new Promise<number>((resolve, reject) => {
        const request = nodeRequest(
          base + '/graphql',
          {
            method: 'POST',
            headers: { ...bodyHeaders, 'Transfer-Encoding': 'chunked' },
          },
          response => {
            response.resume();
            resolve(response.statusCode!);
            request.end();
          },
        );
        request.once('error', reject);
        request.write(json);
        request.write(' ');
      });
      expect(result).toBe(413);
      expect(
        (await fetch(base + new URL(url).pathname + new URL(url).search, { headers: preflight }))
          .status,
      ).toBe(200);
      expect(
        (
          await fetch(base + new URL(url).pathname + new URL(url).search + '&', {
            headers: preflight,
          })
        ).status,
      ).toBe(414);
    } finally {
      const stopped = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await stopped;
    }
  });
});

test('masks unexpected failures by default while retaining paths, partial data and causes', async () => {
  const cause = new Error('private downstream message');
  const safe = markSafeError(
    Object.assign(new Error('Try again after signing in.'), { extensions: { action: 'sign-in' } }),
  );
  const runner = createRunner({
    schema,
    resolvers: {
      'Query.one': () => {
        throw cause;
      },
      'Query.two': () => {
        throw safe;
      },
    },
  });
  const runFetch = createFetchHandler(runner);
  const query = '{ one two __typename }';
  const decoded = await runner.run({ query });
  expect(decoded.result).toEqual({
    data: { one: null, two: null, __typename: 'Query' },
    errors: [
      { ...masked, path: ['one'] },
      { message: safe.message, extensions: safe.extensions, path: ['two'] },
    ],
  });
  expect(responseErrorCause(decoded.result.errors![0])).toBe(cause);
  expect(await (await runFetch(post(query))).json()).toEqual(decoded.result);
  const port = createServer(createNodeHandler(runner)).listen(0, '127.0.0.1');
  try {
    await once(port, 'listening');
    const address = port.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const response = await fetch('http://127.0.0.1:' + address.port, {
      method: 'POST',
      headers: bodyHeaders,
      body: JSON.stringify({ query }),
    });
    expect(response.status).toBe(294);
    expect(await response.json()).toEqual(decoded.result);
  } finally {
    const stopped = once(port, 'close');
    port.close();
    port.closeAllConnections();
    await stopped;
  }
});

test.each(['input', 'execution'])(
  'masks subscription %s failures consistently over SSE and WebSocket',
  async phase => {
    const cause = new Error('private details');
    const options = {
      schema: buildTestSchema(
        'scalar Key type Query { one: Int } type Subscription { event(key: Key): Int }',
      ),
      scalars: new Map([
        [
          'Key',
          {
            coerceInput: () => {
              throw cause;
            },
          },
        ],
      ]),
      subscribeResolvers: {
        'Subscription.event': () => {
          throw cause;
        },
      },
    };
    const payload =
      phase === 'input'
        ? { query: 'subscription($key: Key) { event(key: $key) }', variables: { key: 'bad' } }
        : { query: 'subscription { event }' };
    const errors = [
      phase === 'input'
        ? { ...masked, message: 'Invalid GraphQL input.' }
        : { message: masked.message, path: ['event'], extensions: masked.extensions },
    ];
    const frames: unknown[] = [];
    const connection = createWebSocketRunner(options)({
      protocol: graphqlTransportWs,
      close: vi.fn(),
      send(text) {
        frames.push(JSON.parse(text));
      },
    });
    await connection.receive('{"type":"connection_init"}');
    await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload }));
    connection.closed();
    expect(frames).toEqual([
      { type: 'connection_ack' },
      { type: 'error', id: '1', payload: errors },
    ]);

    for (const format of [false, true]) {
      const observed = vi.fn();
      const run = createFetchHandler(
        createRunner({
          ...options,
          formatResult: format
            ? outcome => {
                observed(outcome.phase, responseErrorCause(outcome.result.errors![0]));
                return outcome.result;
              }
            : undefined,
        }),
      );
      const response = await run(
        new Request(endpoint, {
          method: 'POST',
          headers: { ...bodyHeaders, Accept: 'text/event-stream' },
          body: JSON.stringify(payload),
        }),
      );
      if (format) expect(observed).toHaveBeenCalledWith(phase, cause);
      expect(await response.text()).toBe(
        'event: next\ndata: ' + JSON.stringify({ errors }) + '\n\nevent: complete\ndata:\n\n',
      );
    }
  },
);

test.each(['sse', 'ws'])(
  'expires subscription policy traversal before opening the %s source',
  async transport => {
    const api = createGraphQL({ features: { fragmentArguments: true } });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const policy = {
      get pagination() {
        clock.mockReturnValue(10);
        return { sizeArgument: 'n' };
      },
    };
    const schema = api.schemaFromSDL(
      api.parseSchema(`
    type Query { one: Int }
    type Subscription { item: Item }
    type Item { page(n: Int): [Item] value: Int }
  `),
      { fieldPolicies: { 'Item.page': policy } },
    );
    const source = vi.fn();
    const options = {
      schema,
      security: { deadlines: { subscriptionEventMs: 10 } },
      fallbackSubscribeResolver: source,
    };
    const query =
      'subscription { item { ...F(n: 1) } } fragment F($n: Int!) on Item { page(n: $n) { value } }';
    if (transport === 'ws') {
      const frames: unknown[] = [];
      const connection = api.createWebSocketRunner(options)({
        protocol: graphqlTransportWs,
        close: vi.fn(),
        send(text) {
          frames.push(JSON.parse(text));
        },
      });
      await connection.receive('{"type":"connection_init"}');
      clock.mockReturnValue(0);
      await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: { query } }));
      connection.closed();
      expect(frames.at(-1)).toMatchObject({ type: 'error', payload: [timeout] });
    } else {
      const run = createFetchHandler(api.createRunner(options));
      clock.mockReturnValue(0);
      const response = await run(post(query, 'text/event-stream'));
      expect(response.status).toBe(200);
      expect(await response.text()).toMatch(/event: next.*OPERATION_TIMEOUT.*event: complete/s);
    }
    expect(source).not.toHaveBeenCalled();
  },
);

test('masks WebSocket subscription execution errors and bounds each event after it is yielded', async () => {
  const closeSource = vi.fn();
  let signal: AbortSignal | undefined;
  const attached = createWebSocketRunner({
    schema,
    security: { deadlines: { subscriptionEventMs: 20 } },
    subscribeResolvers: {
      'Subscription.one': async function* () {
        try {
          yield 'first';
          yield 'second';
        } finally {
          closeSource();
        }
      },
    },
    resolvers: {
      'Subscription.one': (value, _, __, info) => {
        if (value === 'first') throw new Error('private event failure');
        signal = info.signal;
        return new Promise(() => {});
      },
    },
  });
  const frames: unknown[] = [];
  const finished = deferredPromise<void>();
  const connection = attached({
    protocol: graphqlTransportWs,
    close() {
      finished.reject(new Error('Unexpected protocol close'));
    },
    send(text) {
      const frame = JSON.parse(text);
      frames.push(frame);
      if (frame.type === 'complete') finished.resolve();
    },
  });
  await connection.receive('{"type":"connection_init"}');
  await connection.receive(
    JSON.stringify({ type: 'subscribe', id: '1', payload: { query: 'subscription { one }' } }),
  );
  await finished.promise;
  expect(frames).toEqual([
    { type: 'connection_ack' },
    {
      type: 'next',
      id: '1',
      payload: { data: { one: null }, errors: [{ ...masked, path: ['one'] }] },
    },
    {
      type: 'next',
      id: '1',
      payload: {
        data: { one: null },
        errors: [expect.objectContaining({ ...timeout, path: ['one'] })],
      },
    },
    { type: 'complete', id: '1' },
  ]);
  expect(signal?.aborted).toBe(true);
  expect(closeSource).toHaveBeenCalledOnce();
  connection.closed();
});

test.each([undefined, () => false])(
  'keeps the originating deadline through defer and stream and closes list work %#',
  async context => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const defers = vi.fn<() => never>(() => {
      throw new Error('private patch failure');
    });
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    const run = createFetchHandler(
      createRunner<false | undefined>({
        schema: withIncrementalDirectives(schema),
        createContext: context,
        security: { deadlines: { queryMs: 15 } },
        root: {
          one: 1,
          child: {},
          list: {
            [Symbol.asyncIterator]() {
              let index = 0;
              return {
                next: async () =>
                  index++ === 0
                    ? { done: false, value: { value: 1 } }
                    : new Promise<never>(() => {}),
                return: returned,
              };
            },
          },
        },
        resolvers: {
          'Item.value': value =>
            value && Object.hasOwn(value, 'value') ? (value as { value: number }).value : defers(),
        },
      }),
    );
    const response = await run(
      post(
        '{ one child { ... @defer { value } } list @stream(initialCount: 1) { value } }',
        'multipart/mixed',
      ),
    );
    expect(response.status).toBe(200);
    const reading = response.text();
    await vi.advanceTimersByTimeAsync(20);
    const text = await reading;
    expect(text).toContain('"data":{"one":1');
    expect(text).toContain('Internal server error.');
    expect(text).not.toContain('private patch failure');
    expect(text).toContain('OPERATION_TIMEOUT');
    expect(text).toContain('"hasNext":false');
    expect(returned).toHaveBeenCalledOnce();
  },
);

test('counts input preparation in the deadline and propagates an abort to a pending mutation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const stalled = new Promise<never>(() => {});
  const run = createFetchHandler(
    createRunner({
      schema,
      security: { deadlines: { queryMs: 10, mutationMs: 20 } },
      createContext: () => stalled,
    }),
  );
  const request = run(post('{ one }'));
  await vi.advanceTimersByTimeAsync(10);
  expect((await request).status).toBe(408);
  let signal: AbortSignal | undefined;
  const mutation = createRunner({
    schema,
    security: { deadlines: { mutationMs: 20 } },
    resolvers: {
      'Mutation.one': (_, __, ___, info) => {
        signal = info.signal;
        return stalled;
      },
    },
  });
  const result = mutation.run({ query: 'mutation { one }' });
  await vi.advanceTimersByTimeAsync(20);
  expect(await result).toMatchObject({
    phase: 'execution',
    result: { data: { one: null }, errors: [{ ...timeout, path: ['one'] }] },
  });
  expect(signal?.aborted).toBe(true);
});

test('clamps declared page sizes and rejects oversized bulk IDs or cost before any resolver I/O', async () => {
  const fieldPolicies = {
    'Query.page': { pagination: { sizeArgument: 'n' }, costWeight: 2 },
    'Query.bulk': { bulkIds: { argument: 'ids', maxIds: 2 } },
  };
  const policySchema = schemaFromSDL(input, { fieldPolicies });
  const load = vi.fn<FieldResolver>(() => []);
  const resolve = vi.fn(() => 1);
  const runner = createRunner({
    schema: policySchema,
    resolvers: { 'Query.page': load, 'Query.bulk': resolve, 'Query.one': resolve },
  });
  for (const [input, effective] of [
    ['', 20],
    ['(n: 200)', 100],
    ['(n: 0)', 0],
  ] as const) {
    expect((await runner.run({ query: '{ page' + input + ' { value } }' })).phase).toBe(
      'execution',
    );
    expect(load.mock.lastCall?.[1]).toEqual({ n: effective });
  }
  expect((await runner.run({ query: '{ bulk(ids: ["a", "b"]) }' })).phase).toBe('execution');
  resolve.mockClear();
  const invalid = await runner.run({ query: '{ one bulk(ids: ["a", "b", "c"]) }' });
  expect(invalid).toMatchObject({
    phase: 'input',
    result: { errors: [{ extensions: { code: 'INPUT_LIMIT_EXCEEDED' } }] },
  });
  expect(resolve).not.toHaveBeenCalled();
  load.mockClear();
  const costed = createRunner({
    schema: policySchema,
    resolvers: { 'Query.page': load, 'Query.one': resolve },
    security: { limits: { maxOperationCost: 6 } } satisfies RunnerSecurityPolicy,
  });
  expect((await costed.run({ query: '{ page(n: 2) { value } }' })).phase).toBe('execution');
  load.mockClear();
  expect(await costed.run({ query: '{ one page(n: 2) { value } }' })).toMatchObject({
    phase: 'input',
    result: { errors: [{ extensions: { code: limitCode } }] },
  });
  expect(load).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

test('masks an incremental WebSocket patch and retains its response path', async () => {
  const attach = createWebSocketRunner({
    schema: withIncrementalDirectives(schema),
    root: { one: 1, child: {} },
    resolvers: {
      'Item.value': () => {
        throw new Error('private patch failure');
      },
    },
  });
  const frames: unknown[] = [];
  const finished = deferredPromise<void>();
  const connection = attach({
    protocol: graphqlTransportWs,
    close() {
      finished.reject(new Error('Unexpected protocol close'));
    },
    send(text) {
      const frame = JSON.parse(text);
      frames.push(frame);
      if (frame.type === 'complete') finished.resolve();
    },
  });
  await connection.receive('{"type":"connection_init"}');
  await connection.receive(
    JSON.stringify({
      type: 'subscribe',
      id: '1',
      payload: { query: '{ one child { ... @defer { value } } }' },
    }),
  );
  await finished.promise;
  expect(frames).toContainEqual(
    expect.objectContaining({
      type: 'next',
      payload: expect.objectContaining({
        incremental: [
          expect.objectContaining({ errors: [{ ...masked, path: ['child', 'value'] }] }),
        ],
      }),
    }),
  );
  expect(JSON.stringify(frames)).not.toContain('private patch failure');
  connection.closed();
});

test('allows four list wrappers by default and rejects the fifth', async () => {
  const runner = createRunner({ schema });
  const boundary = '{ list { list { deepList } } }';
  const over = '{ list { list { list { deepList } } } }';
  expect((await runner.run({ query: boundary })).phase).toBe('execution');
  expect(await runner.run({ query: over })).toMatchObject({
    phase: 'validation',
    result: {
      errors: [
        { message: expect.stringContaining('maxListDepth'), extensions: { code: limitCode } },
      ],
    },
  });
});

test('checks recursive coordinates and cumulative list depth across named fragment boundaries', async () => {
  const runner = createRunner({ schema, security: { limits: { maxListDepth: 2 } } });
  const listQuery =
    '{ list { ...L } } fragment L on Item { list { ...M } } fragment M on Item { list { value } }';
  expect(await runner.run({ query: listQuery })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: expect.stringContaining('maxListDepth') }] },
  });
  const recursive =
    '{ child { ...A } } fragment A on Item { child { ...B } } ' +
    'fragment B on Item { child { ...C } } fragment C on Item { child { value } }';
  expect(await runner.run({ query: recursive })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: expect.stringContaining('maxSelfReferences') }] },
  });
  const allowed = createRunner({
    schema,
    security: { limits: { coordinateOverrides: { 'Item.child': { maxSelfReferences: 2 } } } },
  });
  expect((await allowed.run({ query: recursive })).phase).toBe('execution');
});

test('replays an authored fragment under each caller’s list depth', async () => {
  const runner = createRunner({ schema, security: { limits: { maxListDepth: 1 } } });
  const fragment = ' fragment F on Item { list { value } }';
  expect((await runner.run({ query: '{ child { ...F } }' + fragment })).phase).toBe('execution');
  expect(await runner.run({ query: '{ child { ...F } list { ...F } }' + fragment })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: 'GraphQL document exceeds maxListDepth.' }] },
  });
});

test('synchronous decoded and HTTP results still observe the absolute deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const runner = createRunner({
    schema,
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: {
      'Query.one': () => {
        vi.advanceTimersByTime(11);
        return 1;
      },
    },
  });
  const runFetch = createFetchHandler(runner);
  expect(await runner.run({ query: '{ one }' })).toMatchObject({
    phase: 'execution',
    result: { data: { one: null }, errors: [{ ...timeout, path: ['one'] }] },
  });
  const response = await runFetch(post('{ one }'));
  expect(response.status).toBe(294);
  expect(await response.json()).toMatchObject({
    data: { one: null },
    errors: [{ ...timeout, path: ['one'] }],
  });
});

test('named-fragment admission shares authored paths across operations without changing the operation budget', async () => {
  const fragments = Array.from(
    { length: 19 },
    (_, i) => 'fragment F' + i + ' on Query { ...F' + (i + 1) + ' ...F' + (i + 1) + ' }',
  ).join(' ');
  const leaf = ' fragment F19 on Query { one }';
  const operations = Array.from({ length: 100 }, (_, i) => 'query Q' + i + ' { ...F0 }').join(' ');
  const query = operations + ' ' + fragments + leaf;
  const params = { query, operationName: 'Q0' };
  const bounded = createRunner({ schema });
  expect((await bounded.run(params)).result.errors?.[0].message).toContain('maxExpandedSelections');
  const enabled = createRunner({
    schema,
    security: { limits: { maxExpandedSelections: Infinity } },
  });
  expect((await enabled.run(params)).result).toEqual({ data: { one: null } });

  const perOperation = createRunner({ schema, security: { limits: { maxExpandedSelections: 3 } } });
  expect(
    (
      await perOperation.run({
        query: 'query A { ...F two } query B { ...F three } fragment F on Query { one }',
        operationName: 'A',
      })
    ).phase,
  ).toBe('execution');
});

test('a named fragment retains independent coordinate and depth checks through each caller', async () => {
  const query =
    'query A { child { ...F } } query B { list { ...G } } ' +
    'fragment F on Item { child { ...G } } fragment G on Item { list { value } }';
  const runner = createRunner({
    schema,
    security: { limits: { maxExpandedSelections: Infinity, maxListDepth: 1 } },
  });
  expect((await runner.run({ query, operationName: 'A' })).result.errors?.[0].message).toContain(
    'maxListDepth',
  );

  const allowed = createRunner({
    schema,
    security: {
      limits: {
        maxExpandedSelections: Infinity,
        maxListDepth: 1,
        coordinateOverrides: {
          'Item.list': { maxListDepth: 2 },
          'Item.value': { maxListDepth: 2 },
        },
      },
    },
  });
  expect((await allowed.run({ query, operationName: 'A' })).phase).toBe('execution');

  const strict = createRunner({
    schema,
    security: {
      limits: {
        coordinateOverrides: { 'Item.child': { maxSelfReferences: 1 } },
      },
    },
  });
  const recurse =
    '{ child { child { ...F ...G } } } fragment F on Item { child { value } } ' +
    'fragment G on Item { child { ...F } }';
  expect((await strict.run({ query: recurse })).result.errors?.[0].message).toContain(
    'maxSelfReferences',
  );
});

test('counts cached root-key unions beyond the limit even when the last spread overflows', async () => {
  const runner = createRunner({
    schema,
    security: { limits: { maxQueryRootKeys: 1, maxMutationRootKeys: 1 } },
  });
  expect((await runner.run({ query: '{ ...F ...F } fragment F on Query { one }' })).phase).toBe(
    'execution',
  );
  expect(
    (await runner.run({ query: '{ ...F } fragment F on Query { one two }' })).result.errors?.[0]
      .message,
  ).toContain('maxQueryRootKeys');
});

test.each([
  ['{ nope ...Missing @skip(if: true) }', 'Unknown fragment Missing.'],
  [
    '{ nope ...F } fragment F on Query { ...F @skip(if: true) }',
    'Fragment F is part of a fragment spread cycle.',
  ],
])(
  'keeps independent diagnostics when rejecting an invalid named-fragment graph',
  async (query, fragmentDiagnostic) => {
    const runner = createRunner({ schema });
    expect((await runner.run({ query })).result.errors?.map(issue => issue.message)).toEqual([
      'Field nope is not defined on Query.',
      fragmentDiagnostic,
    ]);
  },
);

test('uses the absolute deadline for a pending input rejection even before its timer fires', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let reject!: (cause: Error) => void;
  const failing = new Promise<never>((_, fail) => {
    reject = fail;
  });
  const context = vi.fn(() => failing);
  const run = createFetchHandler(
    createRunner({ schema, security: { deadlines: { queryMs: 10 } }, createContext: context }),
  );
  const pending = run(post('{ one }'));
  for (let i = 0; i < 20 && !context.mock.calls.length; i++) await Promise.resolve();
  expect(context).toHaveBeenCalledOnce();
  clock.mockReturnValue(10);
  reject(new Error('late private detail'));
  const response = await pending;
  expect(response.status).toBe(408);
  expect(await response.json()).toMatchObject({ errors: [timeout] });
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  { kind: 'execution-request', message: 'private context details' },
  { kind: 'syntax', source: 'secret', offset: 0, message: 'private context details' },
  { [Symbol.for('@gqqql/runtime/bodyLimit')]: true, message: 'private context details' },
])('does not expose context exceptions shaped like engine or adapter diagnostics', async cause => {
  const run = createFetchHandler(
    createRunner({
      schema,
      createContext: () => {
        throw cause;
      },
    }),
  );
  const response = await run(post('{ one }'));
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ errors: [masked] });
});

test('does not report parse observer and host cache exceptions as client syntax errors', async () => {
  const cause = { kind: 'syntax', source: 'secret', offset: 0, message: 'private host details' };
  class FailingCache extends Map<string, ReturnType<typeof parse>> {
    override get(): never {
      throw cause;
    }
  }
  for (const options of [
    {
      onPhase: () => {
        throw cause;
      },
    },
    { parseCache: new FailingCache() },
  ]) {
    const runner = createRunner({ schema, ...options });
    const runFetch = createFetchHandler(runner);
    await expect(runner.run({ query: '{ one }' })).rejects.toBe(cause);
    const response = await runFetch(post('{ one }'));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Unable to produce a GraphQL response.');
  }
});

test.each([false, true])(
  'shares abstract policy work across paths with fragment arguments %s',
  async fragmentArguments => {
    const api = createGraphQL({ features: { fragmentArguments } });
    const read = vi.fn(() => undefined);
    const policy = {
      get pagination() {
        return read();
      },
      costWeight: 1,
    };
    const schema = api.schemaFromSDL(
      api.parseSchema(`
    interface Entry { next: Entry count(ids: [ID]): Int }
    type A implements Entry { next: Entry count(ids: [ID]): Int }
    type B implements Entry { next: Entry count(ids: [ID]): Int }
    type Query { entry: Entry }
  `),
      { fieldPolicies: { 'Entry.count': policy } },
    );
    const runner = api.createRunner({
      schema,
      root: { entry: null },
      security: { limits: { maxOperationCost: fragmentArguments ? Infinity : 15 } },
    });
    read.mockClear();
    const query = fragmentArguments
      ? '{ entry { ...F(ids: [1]) } } fragment F($ids: [ID]) on Entry { next { next { count(ids: $ids) } } }'
      : '{ entry { next { next { count(ids: [1]) } } } }';
    expect((await runner.run({ query })).phase).toBe('execution');
    expect(read).toHaveBeenCalledTimes(1);
    if (!fragmentArguments) {
      const lower = api.createRunner({ schema, security: { limits: { maxOperationCost: 14 } } });
      expect(await lower.run({ query })).toMatchObject({
        phase: 'input',
        result: { errors: [{ extensions: { code: limitCode } }] },
      });
    }
  },
);

test('charges a shared subtree at each effective page size, including zero', async () => {
  const schema = schemaFromSDL(input, {
    fieldPolicies: { 'Query.page': { pagination: { sizeArgument: 'n' } } },
  });
  const runner = createRunner({ schema, security: { limits: { maxOperationCost: 7 } } });
  const query =
    'query($n: Int) { page(n: 2) { ...F } other: page(n: $n) { ...F } } fragment F on Item { child { value } }';
  expect((await runner.run({ query, variables: { n: 0 } })).phase).toBe('execution');
  expect(await runner.run({ query, variables: { n: 1 } })).toMatchObject({
    phase: 'input',
    result: { errors: [{ extensions: { code: limitCode } }] },
  });
});

test('charges nested pages under every implementation of an abstract type', async () => {
  const schema = schemaFromSDL(
    parseSchema(`
    interface Entry { list(n: Int): [Entry] value: Int }
    type A implements Entry { list(n: Int): [Entry] value: Int }
    type B implements Entry { list(n: Int): [Entry] value: Int }
    type Query { entry: Entry }
  `),
    {
      fieldPolicies: {
        'Entry.list': { pagination: { sizeArgument: 'n' } },
        'B.value': { costWeight: 2 },
      },
    },
  );
  const query = '{ entry { list(n: 2) { list(n: 3) { value } } } }';
  // NOTE(@kitten): 1 + 2 * 2 + 2 * 2 * 2 * 3 + 2 * 2 * 6 * (1 + 2)
  const accepted = createRunner({ schema, security: { limits: { maxOperationCost: 101 } } });
  expect((await accepted.run({ query })).phase).toBe('execution');
  const rejected = createRunner({ schema, security: { limits: { maxOperationCost: 100 } } });
  expect(await rejected.run({ query })).toMatchObject({
    phase: 'input',
    result: { errors: [{ extensions: { code: limitCode } }] },
  });
});

test('stops policy preparation when the operation deadline expires', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const later = vi.fn(() => 1);
  const first = {
    get costWeight() {
      clock.mockReturnValue(10);
      return 1;
    },
  };
  const second = {
    get costWeight() {
      return later();
    },
  };
  const schema = schemaFromSDL(input, {
    fieldPolicies: { 'Query.one': first, 'Item.value': second },
  });
  const runner = createRunner({
    schema,
    security: { deadlines: { queryMs: 10 }, limits: { maxOperationCost: 10 } },
  });
  clock.mockReturnValue(0);
  later.mockClear();
  expect(await runner.run({ query: '{ one child { value } }' })).toMatchObject({
    phase: 'input',
    result: { errors: [timeout] },
  });
  expect(later).not.toHaveBeenCalled();
});

test('input-only policy checks distinguish concrete types when abstract paths reuse a scope', async () => {
  const abstractSchema = schemaFromSDL(
    parseSchema(`
    interface Entry { next: Entry count(ids: [ID]): Int }
    type A implements Entry { next: Entry count(ids: [ID]): Int }
    type B implements Entry { next: Entry count(ids: [ID]): Int }
    type Query { entry: Entry }
  `),
    {
      fieldPolicies: {
        'A.count': { bulkIds: { argument: 'ids', maxIds: 2 } },
        'B.count': { bulkIds: { argument: 'ids', maxIds: 1 } },
      },
    },
  );
  const load = vi.fn(() => null);
  const runner = createRunner({ schema: abstractSchema, plainResolvers: { 'Query.entry': load } });
  const query = '{ entry { next { count(ids: ["a","b"]) } } }';
  expect(await runner.run({ query })).toMatchObject({
    phase: 'input',
    result: { errors: [{ extensions: { code: 'INPUT_LIMIT_EXCEEDED' } }] },
  });
  expect(load).not.toHaveBeenCalled();
});

// NOTE(@kitten): Each level merges the next level with a marker chain per type condition, so merged scopes record every earlier type.
function typeConditionedChains(
  types: readonly string[],
  levels: number,
  root: string,
): { readonly sdl: string; readonly query: string } {
  const fields =
    Array.from({ length: levels }, (_, i) => 'g' + i + ': Node').join(' ') +
    ' leaf: Int list(n: Int): [Node]';
  const sdl =
    'interface Node { ' +
    fields +
    ' } ' +
    types.map(type => 'type ' + type + ' implements Node { ' + fields + ' }').join(' ') +
    ' type Query { node: Node } type Subscription { node: Node }';
  const next = (prefix: string, level: number) =>
    level < levels ? '{ ...' + prefix + level + ' }' : '{ leaf }';
  let query = 'subscription { node { ' + root + ' } }';
  for (let i = 0; i < levels; i++) {
    query +=
      ' fragment L' +
      i +
      ' on Node { g' +
      i +
      ' ' +
      next('L', i + 1) +
      types
        .map(
          type => ' ... on ' + type + ' { g' + i + ' ' + next('M' + type + i + '_', i + 1) + ' }',
        )
        .join('') +
      ' }';
    for (const type of types) {
      for (let j = i + 1; j < levels; j++)
        query +=
          ' fragment M' +
          type +
          i +
          '_' +
          j +
          ' on Node { g' +
          j +
          ' ' +
          next('M' + type + i + '_', j + 1) +
          ' }';
    }
  }
  return { sdl, query };
}

test.each([
  ['', Infinity, '...L0'],
  [' below a zero page under a finite ceiling', 100, 'list(n: 0) { ...L0 }'],
])(
  'bounds the subscription policy walk over type-conditioned merged scopes%s without a deadline',
  async (_, ceiling, root) => {
    let reads = 0;
    const policy = {
      get bulkIds() {
        reads++;
        return undefined;
      },
    };
    const types = ['A', 'B', 'C', 'D'];
    async function subscribe(levels: number) {
      const { sdl, query } = typeConditionedChains(types, levels, root);
      const policies = Object.fromEntries([
        ...Array.from({ length: levels }, (_, i) => ['Node.g' + i, policy]),
        ['Node.list', { pagination: { sizeArgument: 'n' } }],
      ]);
      const run = createWebSocketRunner({
        schema: schemaFromSDL(parseSchema(sdl), { fieldPolicies: policies }),
        security: { limits: { maxOperationCost: ceiling } },
        subscribeResolvers: {
          'Subscription.node': async function* () {
            yield { node: null };
          },
        },
      });
      const frames: unknown[] = [];
      const finished = deferredPromise<void>();
      const connection = run({
        protocol: graphqlTransportWs,
        close() {
          finished.reject(new Error('Unexpected protocol close'));
        },
        send(text) {
          const frame = JSON.parse(text);
          frames.push(frame);
          if (frame.type === 'complete' || frame.type === 'error') finished.resolve();
        },
      });
      await connection.receive('{"type":"connection_init"}');
      reads = 0;
      await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: { query } }));
      await finished.promise;
      connection.closed();
      expect(frames.slice(1)).toEqual([
        { type: 'next', id: '1', payload: { data: { node: null } } },
        { type: 'complete', id: '1' },
      ]);
      return { reads, size: query.length };
    }
    // NOTE(@kitten): Policy reads count opened fields. They stay linear in the document, not in the merged scope paths.
    for (const levels of [3, 5, 7, 9]) {
      const { reads, size } = await subscribe(levels);
      expect(reads).toBeLessThan(size / 8);
    }
  },
);

test('rejects a charged subscription policy walk over type-conditioned merged scopes at the ceiling', async () => {
  let reads = 0;
  const policy = {
    get bulkIds() {
      reads++;
      return undefined;
    },
  };
  const { sdl, query } = typeConditionedChains(['A', 'B', 'C', 'D'], 9, '...L0');
  const policies = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['Node.g' + i, policy]));
  const run = createWebSocketRunner({
    schema: schemaFromSDL(parseSchema(sdl), { fieldPolicies: policies }),
    security: { limits: { maxOperationCost: 1000 } },
    subscribeResolvers: {
      'Subscription.node': async function* () {
        yield { node: null };
      },
    },
  });
  const terminal = deferredPromise<unknown>();
  const connection = run({
    protocol: graphqlTransportWs,
    close() {
      terminal.reject(new Error('Unexpected protocol close'));
    },
    send(text) {
      const frame = JSON.parse(text);
      if (frame.type !== 'connection_ack') terminal.resolve(frame);
    },
  });
  await connection.receive('{"type":"connection_init"}');
  reads = 0;
  await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: { query } }));
  expect(await terminal.promise).toMatchObject({
    type: 'error',
    id: '1',
    payload: [{ extensions: { code: limitCode } }],
  });
  connection.closed();
  // NOTE(@kitten): Each read field adds at least one cost unit, so the ceiling bounds the charged walk.
  expect(reads).toBeLessThanOrEqual(1000);
});

test('masks WebSocket validation callback exceptions that resemble syntax diagnostics', async () => {
  const cause = { kind: 'syntax', source: 'secret', offset: 0, message: 'private rule details' };
  const run = createWebSocketRunner({
    schema,
    additionalRules: [
      () => {
        throw cause;
      },
    ],
  });
  const terminal = deferredPromise<unknown>();
  const connection = run({
    protocol: graphqlTransportWs,
    close() {
      terminal.reject(new Error('Unexpected protocol close'));
    },
    send(text) {
      const frame = JSON.parse(text);
      if (frame.type === 'error') terminal.resolve(frame);
    },
  });
  try {
    await connection.receive('{"type":"connection_init"}');
    await connection.receive(
      JSON.stringify({ type: 'subscribe', id: '1', payload: { query: '{ one }' } }),
    );
    expect(await terminal.promise).toEqual({ type: 'error', id: '1', payload: [masked] });
  } finally {
    connection.closed();
  }
});

test('does not count selections under an unresolved field as root keys', async () => {
  const runner = createRunner({ schema, security: { limits: { maxQueryRootKeys: 2 } } });
  const query = '{ ... on Query { one } nope { ... on Query { two three } } }';
  expect((await runner.run({ query })).result.errors?.map(issue => issue.message)).toContain(
    'Field nope is not defined on Query.',
  );
});

test('cuts off deeper synchronous resolvers at depth boundaries and reports leaf expiry at publication', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const unseen = vi.fn(() => 3);
  const runner = createRunner({
    schema,
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: {
      'Query.one': () => 1,
      'Query.child': () => {
        vi.advanceTimersByTime(10);
        return {};
      },
      'Item.value': unseen,
      'Query.two': () => {
        vi.advanceTimersByTime(10);
        return 2;
      },
      'Query.three': () => 3,
    },
  });
  expect(await runner.run({ query: '{ completed: one child { value } }' })).toMatchObject({
    phase: 'execution',
    result: {
      data: { completed: 1, child: { value: null } },
      errors: [{ ...timeout, path: ['child', 'value'] }],
    },
  });
  expect(unseen).not.toHaveBeenCalled();
  expect(await runner.run({ query: '{ completed: one late: two sibling: three }' })).toMatchObject({
    phase: 'execution',
    result: {
      data: { completed: 1, late: 2, sibling: 3 },
      errors: [timeout],
    },
  });
});

test('keeps completed nested fields and reports all still-pending paths exactly once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const late = deferredPromise<number>();
  const controls: AbortSignal[] = [];
  const runner = createRunner({
    schema,
    security: { deadlines: { queryMs: 10 } },
    root: { one: 1, child: { child: { value: 3 } } },
    resolvers: {
      'Item.value': (_source, _args, _context, info) => {
        controls.push(info.signal);
        return info.path().length === 2 ? late.promise : 3;
      },
    },
  });
  const result = runner.run({ query: '{ one child { a: value b: value child { value } } }' });
  await vi.advanceTimersByTimeAsync(10);
  const outcome = await result;
  expect(outcome).toMatchObject({
    phase: 'execution',
    result: {
      data: { one: 1, child: { a: null, b: null, child: { value: 3 } } },
      errors: [
        { ...timeout, path: ['child', 'a'] },
        { ...timeout, path: ['child', 'b'] },
      ],
    },
  });
  expect(controls.slice(0, 2).every(signal => signal.aborted)).toBe(true);
  late.resolve(99);
  await Promise.resolve();
  expect(outcome.result.data?.child).toEqual({ a: null, b: null, child: { value: 3 } });
  expect(vi.getTimerCount()).toBe(0);
});

test('reports late promise fulfillment as a partial timeout before the timer can fire', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const late = deferredPromise<number>();
  const runner = createRunner({
    schema,
    security: { deadlines: { queryMs: 10 } },
    root: { one: 1 },
    plainResolvers: { 'Query.two': () => late.promise },
  });
  const result = runner.run({ query: '{ one two }' });
  clock.mockReturnValue(10);
  late.resolve(2);
  expect(await result).toMatchObject({
    phase: 'execution',
    result: {
      data: { one: 1, two: null },
      errors: [{ ...timeout, path: ['two'] }],
    },
  });
  expect(vi.getTimerCount()).toBe(0);
});

test('classifies variable coercion crossing the deadline as input on decoded, HTTP and WebSocket requests', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const dataSchema = buildTestSchema('scalar Key type Query { lookup(id: Key!): Int }');
  const resolve = vi.fn(() => 1);
  const coerceInput = vi.fn((value: unknown) => {
    vi.advanceTimersByTime(10);
    return value;
  });
  const runner = createRunner({
    schema: dataSchema,
    security: { deadlines: { queryMs: 10 } },
    scalars: new Map([['Key', { coerceInput }]]),
    plainResolvers: { 'Query.lookup': resolve },
  });
  const runFetch = createFetchHandler(runner);
  const params = { query: 'query($key: Key!) { lookup(id: $key) }', variables: { key: 'value' } };
  expect(await runner.run(params)).toMatchObject({
    phase: 'input',
    result: { errors: [timeout] },
  });
  const response = await runFetch(
    new Request(endpoint, { method: 'POST', headers: bodyHeaders, body: JSON.stringify(params) }),
  );
  expect(response.status).toBe(408);
  expect(await response.json()).toEqual({ errors: [{ message: expect.any(String), ...timeout }] });
  const frames: unknown[] = [];
  const connection = createWebSocketRunner({
    schema: dataSchema,
    security: { deadlines: { queryMs: 10 } },
    scalars: new Map([['Key', { coerceInput }]]),
    plainResolvers: { 'Query.lookup': resolve },
  })({
    protocol: graphqlTransportWs,
    close: vi.fn(),
    send(text) {
      frames.push(JSON.parse(text));
    },
  });
  await connection.receive('{"type":"connection_init"}');
  for (let i = 0; i < 3; i++) {
    await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: params }));
  }
  expect(frames).toEqual([
    { type: 'connection_ack' },
    ...Array(3).fill({ type: 'error', id: '1', payload: [argumentTimeout] }),
  ]);
  connection.closed();
  expect(coerceInput).toHaveBeenCalledTimes(5);
  expect(resolve).not.toHaveBeenCalled();
});

const argumentTimeout = { ...timeout, message: 'The GraphQL operation deadline was exceeded.' };

test.each(['query', 'mutation'])(
  'keeps completed %s fields when argument coercion expires',
  async operation => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const dataSchema = buildTestSchema(`
    scalar Key
    type Query { one: Int lookup(id: Key!): Int }
    type Mutation { write: Int lookup(id: Key!): Int }
  `);
    const lookup = vi.fn(() => 2);
    let writes = 0;
    const runner = createRunner({
      schema: dataSchema,
      security: { deadlines: { queryMs: 10, mutationMs: 10 } },
      scalars: new Map([
        [
          'Key',
          {
            coerceLiteral: (_, variables) => {
              clock.mockReturnValue(10);
              return variables.key;
            },
          },
        ],
      ]),
      plainResolvers: {
        'Query.one': () => 1,
        'Query.lookup': lookup,
        'Mutation.write': async () => ++writes,
        'Mutation.lookup': lookup,
      },
    });
    const runFetch = createFetchHandler(runner);
    const first = operation === 'query' ? 'one' : 'write';
    const params = {
      query: `${operation}($key: Int!) { ${first} late: lookup(id: { key: $key }) }`,
      variables: { key: 7 },
    };
    const expected = {
      data: { [first]: 1, late: null },
      errors: [{ ...argumentTimeout, path: ['late'] }],
    };
    if (operation === 'query') {
      expect(await runner.run(params)).toEqual({
        phase: 'execution',
        operation: parse(params.query).definitions[0],
        result: expected,
      });
    } else {
      const response = await runFetch(
        new Request(endpoint, {
          method: 'POST',
          headers: {
            ...bodyHeaders,
            Accept: 'application/graphql-response+json',
          },
          body: JSON.stringify(params),
        }),
      );
      expect(writes).toBe(1);
      expect(response.status).toBe(294);
      expect(await response.json()).toEqual(expected);
    }
    expect(lookup).not.toHaveBeenCalled();
  },
);

test('publishes a late synchronous scalar as a timeout in its deferred payload', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const run = createFetchHandler(
    createRunner({
      schema: withIncrementalDirectives(schema),
      security: { deadlines: { queryMs: 10 } },
      root: { one: 1, child: {} },
      resolvers: {
        'Item.value': () => {
          clock.mockReturnValue(10);
          return 1;
        },
      },
    }),
  );
  const response = await run(post('{ one ... @defer { child { value } } }', 'text/event-stream'));
  expect(response.status).toBe(200);
  const events = (await response.text())
    .trim()
    .split('\n\n')
    .map(event => JSON.parse(event.slice('data: '.length)));
  expect(events).toEqual([
    { data: { one: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    {
      incremental: [
        {
          id: '0',
          data: { child: { value: 1 } },
          errors: [argumentTimeout],
        },
      ],
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
});

test('keeps completed deferred fields when argument coercion expires', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const dataSchema = buildTestSchema(
    'scalar Key type Query { one: Int two: Int lookup(id: Key!): Int }',
  );
  const lookup = vi.fn(() => 3);
  const run = createFetchHandler(
    createRunner({
      schema: withIncrementalDirectives(dataSchema),
      security: { deadlines: { queryMs: 10 } },
      root: { one: 1, two: 2 },
      plainResolvers: { 'Query.lookup': lookup },
      scalars: new Map([
        [
          'Key',
          {
            coerceLiteral: (_, variables) => {
              clock.mockReturnValue(10);
              return variables.key;
            },
          },
        ],
      ]),
    }),
  );
  const query = 'query($key: Int! = 7) { one ... @defer { two late: lookup(id: { key: $key }) } }';
  const response = await run(post(query, 'text/event-stream'));
  expect(response.status).toBe(200);
  const events = (await response.text())
    .trim()
    .split('\n\n')
    .map(event => JSON.parse(event.slice('data: '.length)));
  expect(events).toEqual([
    { data: { one: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    {
      incremental: [
        { id: '0', data: { two: 2, late: null }, errors: [{ ...argumentTimeout, path: ['late'] }] },
      ],
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
  expect(lookup).not.toHaveBeenCalled();
});

test('classifies shared argument binding at field dispatch as execution', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const dataSchema = buildTestSchema('type Query { lookup(id: Int! = 9): Int }');
  const resolve = vi.fn(() => 1);
  const runner = createRunner({
    schema: dataSchema,
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: { 'Query.lookup': resolve },
  });
  const params = { query: 'query($key: Int!) { lookup(id: $key) }', variables: { key: 7 } };
  const operation = parse(params.query).definitions[0];
  for (let i = 0; i < 6; i++) {
    expect(await runner.run(params)).toEqual({
      phase: 'execution',
      operation,
      result: { data: { lookup: 1 } },
    });
  }
  resolve.mockClear();
  let insideField = 0;
  clock.mockImplementation(() => {
    if (new Error().stack?.includes('Engine.resolveField') && ++insideField === 1) return 10;
    return 0;
  });
  expect(await runner.run(params)).toEqual({
    phase: 'execution',
    operation,
    result: {
      data: { lookup: null },
      errors: [{ ...argumentTimeout, path: ['lookup'] }],
    },
  });
  expect(resolve).not.toHaveBeenCalled();
});

test('keeps the first partial result and nulls deferred fields even before the first payload', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const stalled = deferredPromise<number>();
  const started = deferredPromise<void>();
  const lateDefer = vi.fn(() => 3);
  const run = createFetchHandler(
    createRunner({
      schema: withIncrementalDirectives(schema),
      security: { deadlines: { queryMs: 10 } },
      root: { one: 1, child: {} },
      plainResolvers: {
        'Query.two': () => {
          started.resolve();
          return stalled.promise;
        },
        'Item.value': lateDefer,
      },
    }),
  );
  const pendingResponse = run(
    post('{ one two child { ... @defer { value } } }', 'text/event-stream'),
  );
  await started.promise;
  await vi.advanceTimersByTimeAsync(10);
  const response = await pendingResponse;
  const text = await response.text();
  expect(text).toContain('"data":{"one":1,"two":null,"child":{"value":null}}');
  expect(text).toContain('"path":["two"]');
  expect(text).toContain('"path":["child","value"]');
  expect(lateDefer).not.toHaveBeenCalled();
});

test.each(['GET', 'HEAD'])('Fetch cannot create a %s Request with a body', method => {
  expect(() => new Request(endpoint, { method, body: 'not representable' })).toThrow(TypeError);
});

test.each(['GET', 'HEAD', 'PUT', 'TRACE'])(
  'counts every framed Node %s body before dispatch',
  async method => {
    const resolve = vi.fn(() => 1);
    const runner = createRunner({
      schema,
      plainResolvers: { 'Query.one': resolve },
    });
    const server = createServer(createNodeHandler(runner, { http: { maxBodyBytes: 8 } })).listen(
      0,
      '127.0.0.1',
    );
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a TCP address');
    const { port } = address;
    function send(body: string, chunked: boolean): Promise<{ status?: number; text: string }> {
      return new Promise((yes, no) => {
        const request = nodeRequest(
          'http://127.0.0.1:' + port + '/graphql?query=%7B%20one%20%7D',
          {
            method,
            headers: {
              ...preflight,
              ...(chunked ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': body.length }),
            },
          },
          response => {
            let text = '';
            response.setEncoding('utf8').on('data', chunk => {
              text += chunk;
            });
            response.on('end', () => yes({ status: response.statusCode, text }));
            response.on('error', no);
          },
        );
        request.on('error', no);
        request.write(body.slice(0, 4));
        request.end(body.slice(4));
      });
    }
    try {
      for (const chunked of [false, true]) {
        const over = await send('123456789', chunked);
        expect(over.status).toBe(413);
        expect(over.text).toBe(method === 'HEAD' ? '' : 'The request body is too large.');
        expect(resolve).not.toHaveBeenCalled();
        const at = await send('12345678', chunked);
        expect(at.status).toBe(method === 'TRACE' ? 400 : method === 'PUT' ? 405 : 200);
        resolve.mockClear();
      }
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  },
);

test('enforces the Fetch body ceiling even when the method is not a GraphQL method', async () => {
  const run = createFetchHandler(createRunner({ schema }), { http: { maxBodyBytes: 8 } });
  expect((await run(new Request(endpoint, { method: 'PUT', body: '12345678' }))).status).toBe(405);
  expect(
    (
      await run(
        new Request(endpoint, {
          method: 'PUT',
          body: '123456789',
          headers: { 'Content-Length': '8' },
        }),
      )
    ).status,
  ).toBe(413);
});

test('sends completed deferred fields with a null and path for the late field', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const started = deferredPromise<void>();
  const run = createFetchHandler(
    createRunner({
      schema: withIncrementalDirectives(schema),
      security: { deadlines: { queryMs: 10 } },
      root: { one: 1, child: {} },
      resolvers: {
        'Item.value': (_source, _args, _context, info) => {
          if (info.responseKey === 'kept') return 2;
          started.resolve();
          return new Promise<never>(() => {});
        },
      },
    }),
  );
  const response = await run(
    post('{ one child { ... @defer { kept: value late: value } } }', 'text/event-stream'),
  );
  const reader = response.body!.getReader();
  const text = new TextDecoder();
  expect(text.decode((await reader.read()).value)).toContain('"data":{"one":1,"child":{}}');
  const patch = reader.read();
  await started.promise;
  await vi.advanceTimersByTimeAsync(10);
  const encoded = text.decode((await patch).value);
  expect(encoded).toContain('"data":{"kept":2,"late":null}');
  expect(encoded).toContain('"path":["child","late"]');
  expect(encoded).toContain('"hasNext":false');
  expect((await reader.read()).done).toBe(true);
});

test('Fetch cancellation aborts a blocked subscription without waiting for generator cleanup', async () => {
  const pulling = deferredPromise<AbortSignal>();
  const cleanup = deferredPromise<void>();
  const closed = deferredPromise<void>();
  const run = createFetchHandler(
    createRunner({
      schema,
      subscribeResolvers: {
        'Subscription.one': async function* (_root, _args, _context, field) {
          try {
            yield { one: 1 };
            pulling.resolve(field.signal);
            await once(field.signal, 'abort');
          } finally {
            await cleanup.promise;
            closed.resolve();
          }
        },
      },
    }),
  );
  const request = post('subscription { one }', 'text/event-stream');
  const reader = (await run(request)).body!.getReader();
  await reader.read();
  const pending = reader.read();
  const signal = await pulling.promise;
  try {
    await reader.cancel();
    expect(signal.aborted).toBe(true);
    expect(request.signal.aborted).toBe(false);
    expect((await pending).done).toBe(true);
  } finally {
    cleanup.resolve();
  }
  await closed.promise;
});

test('subscription cancellation clears the event deadline and observes late cleanup rejection', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const active = deferredPromise<AbortSignal>();
  const cleanup = vi.fn();
  const run = createFetchHandler(
    createRunner({
      schema,
      security: { deadlines: { subscriptionEventMs: 10 } },
      subscribeResolvers: {
        'Subscription.one': async function* () {
          try {
            yield 1;
          } finally {
            cleanup();
            throw new Error('cleanup failed');
          }
        },
      },
      resolvers: {
        'Subscription.one': (_root, _args, _context, field) => {
          active.resolve(field.signal);
          return new Promise<never>(() => {});
        },
      },
    }),
  );
  const reader = (await run(post('subscription { one }', 'text/event-stream'))).body!.getReader();
  const pending = reader.read();
  const signal = await active.promise;
  expect(vi.getTimerCount()).toBe(1);
  await reader.cancel();
  expect(signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  expect((await pending).done).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(cleanup).toHaveBeenCalledOnce();
});

test('forwards a request abort while opening a subscription despite stopped propagation', async () => {
  const opening = deferredPromise<AbortSignal>();
  const run = createFetchHandler(
    createRunner({
      schema,
      subscribeResolvers: {
        'Subscription.one': async (_root, _args, _context, field) => {
          opening.resolve(field.signal);
          await once(field.signal, 'abort');
          throw field.signal.reason;
        },
      },
    }),
  );
  const controller = new AbortController();
  const request = new Request(post('subscription { one }', 'text/event-stream'), {
    signal: controller.signal,
  });
  request.signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const response = run(request);
  const signal = await opening.promise;
  controller.abort(new Error('disconnected'));
  expect(signal.reason).toBe(controller.signal.reason);
  expect(await (await response).text()).toBe('');
});

test('canceling a timed incremental reply still aborts its active resolver', async () => {
  const started = deferredPromise<void>();
  const aborted = deferredPromise<void>();
  const run = createFetchHandler(
    createRunner({
      schema: withIncrementalDirectives(schema),
      security: { deadlines: { queryMs: 1000 } },
      root: { one: 1, child: {} },
      resolvers: {
        'Item.value': (_source, _args, _context, info) => {
          info.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
          started.resolve();
          return new Promise<never>(() => {});
        },
      },
    }),
  );
  const response = await run(post('{ one child { ... @defer { value } } }', 'text/event-stream'));
  const reader = response.body!.getReader();
  await reader.read();
  const active = reader.read();
  await started.promise;
  await reader.cancel();
  await aborted.promise;
  expect((await active).done).toBe(true);
});

test('retains siblings outside the nearest nullable boundary on timeout', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const strictSchema = buildTestSchema(
    'type Query { keep: Int child: Child } type Child { required: Int! optional: Int }',
  );
  const runner = createRunner({
    schema: strictSchema,
    root: { keep: 1, child: {} },
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: {
      'Child.required': () => new Promise<never>(() => {}),
      'Child.optional': () => new Promise<never>(() => {}),
    },
  });
  const result = runner.run({ query: '{ keep child { required optional } }' });
  await vi.advanceTimersByTimeAsync(10);
  expect(await result).toMatchObject({
    phase: 'execution',
    result: {
      data: { keep: 1, child: null },
      errors: [
        { ...timeout, path: ['child', 'required'] },
        { ...timeout, path: ['child', 'optional'] },
      ],
    },
  });
});

test('rejects an oversized chunked Node GET before the client ends its upload', async () => {
  const runner = createRunner({ schema });
  const server = createServer(createNodeHandler(runner, { http: { maxBodyBytes: 8 } })).listen(
    0,
    '127.0.0.1',
  );
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected a TCP address');
  const request = nodeRequest(
    'http://127.0.0.1:' + address.port + '/graphql?query=%7B%20one%20%7D',
    {
      headers: { ...preflight, 'Transfer-Encoding': 'chunked', Connection: 'close' },
    },
  );
  try {
    const response = once(request, 'response');
    request.write('123456789');
    const [received] = await response;
    expect(received.statusCode).toBe(413);
    received.resume();
    await once(received, 'end');
  } finally {
    request.destroy();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test('rejects an oversized Fetch POST body before a media rejection', async () => {
  const run = createFetchHandler(createRunner({ schema }), { http: { maxBodyBytes: 8 } });
  for (const headers of [
    { 'Content-Type': 'text/plain' },
    { ...bodyHeaders, Accept: 'image/png' },
  ]) {
    expect(
      (await run(new Request(endpoint, { method: 'POST', headers, body: '123456789' }))).status,
    ).toBe(413);
  }
});

test('profile binding never promotes inherited field policies to explicit overrides', () => {
  const source =
    'interface A { x:Int } interface B { x:Int } type Item implements A { x:Int } type Query { item:Item }';
  const base = schemaFromSDL(parseSchema(source), {
    fieldPolicies: { 'A.x': { costWeight: 1 }, 'B.x': { costWeight: 2 } },
  });
  const before = { ...base.fieldPolicies };
  for (const api of [createGraphQL(), createGraphQL({ features: { incrementalDelivery: true } })]) {
    expect(() => api.extendSchema(base, 'extend type Item implements B')).toThrow(
      'Multiple interface field policies apply to Item.x.',
    );
  }
  expect(base.fieldPolicies).toEqual(before);
});

test('enforces inherited costs on a new implementor without disturbing a warm parent runner', async () => {
  const base = schemaFromSDL(
    parseSchema('interface A { x:Int } type Item implements A { x:Int } type Query { item:Item }'),
    { fieldPolicies: { 'A.x': { costWeight: 2 } } },
  );
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  for (const makeRunner of [createRunner, api.createRunner]) {
    const parent = makeRunner({
      schema: base,
      root: { item: { x: 5 } },
      security: { limits: { maxOperationCost: 3 } },
    });
    const runParent = () => parent.run({ query: '{item{x}}' });
    const expected = { phase: 'execution', result: { data: { item: { x: 5 } } } };
    expect(await runParent()).toMatchObject(expected);
    expect(await runParent()).toMatchObject(expected);

    const extended = extendSchema(
      base,
      parseSchemaExtension('type Other implements A { x:Int } extend type Query { other:Other }'),
    );
    const load = vi.fn(() => ({ x: 7 }));
    const options = {
      schema: extended,
      plainResolvers: { 'Query.item': load, 'Query.other': load },
    };
    const rejected = makeRunner({ ...options, security: { limits: { maxOperationCost: 2 } } });
    const accepted = makeRunner({ ...options, security: { limits: { maxOperationCost: 3 } } });
    for (const field of ['item', 'other']) {
      const query = '{' + field + '{x}}';
      expect(await rejected.run({ query })).toMatchObject({
        phase: 'input',
        result: { errors: [{ extensions: { code: limitCode } }] },
      });
      expect(load).not.toHaveBeenCalled();
      expect(await accepted.run({ query })).toMatchObject({
        phase: 'execution',
        result: { data: { [field]: { x: 7 } } },
      });
      expect(load).toHaveBeenCalledOnce();
      load.mockClear();
    }
    expect(await runParent()).toMatchObject(expected);
  }
  expect(Object.keys(base.fieldPolicies!)).toEqual(['A.x', 'Item.x']);
});

test('rebinds structural policy and type replacements before enforcing inherited costs', async () => {
  const input = parseSchema('interface A { x: Int } type Query implements A { x: Int }');
  const declarations = { 'A.x': { costWeight: 5 } };
  for (const api of [createGraphQL(), createGraphQL({ features: { incrementalDelivery: true } })]) {
    const other = schemaFromSDL(parseSchema('interface A { x: Int } type Query { x: Int }'), {
      fieldPolicies: declarations,
    });
    const base = schemaFromSDL(input);
    for (const schema of [
      { ...base, fieldPolicies: declarations },
      { ...api.schemaFromSDL(input), fieldPolicies: declarations },
      { ...other, types: base.types },
      { ...base, fieldPolicies: other.fieldPolicies },
    ]) {
      const resolve = vi.fn(() => 42);
      const runner = api.createRunner({
        schema,
        plainResolvers: { 'Query.x': resolve },
        security: { limits: { maxOperationCost: 2 } },
      });
      expect(await runner.run({ query: '{ x }' })).toMatchObject({
        phase: 'input',
        result: { errors: [{ extensions: { code: limitCode } }] },
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(api.plan(schema, api.parse('{ x }')).schema.fieldPolicies?.['Query.x']).toBe(
        declarations['A.x'],
      );
    }
    expect(other.fieldPolicies?.['Query.x']).toBeUndefined();
  }
});

test('rejects policies for removed OneOf introspection fields on import as on construction', () => {
  const off = createGraphQL({ features: { oneOf: false } });
  const input = parseSchema('type Query { x: Int }');
  const options = { fieldPolicies: { '__Type.isOneOf': { costWeight: 1 } } };
  const schema = schemaFromSDL(input, options);
  const error = 'Unknown field-policy coordinate: __Type.isOneOf.';
  expect(() => off.schemaFromSDL(input, options)).toThrow(error);
  expect(() => off.validateSchema(schema)).toThrow(error);
  expect(createGraphQL().validateSchema(schema)).toEqual([]);
});

describe('incremental label ceiling', () => {
  const name = 'maxIncrementalLabelCodeUnits';
  const incremental = withIncrementalDirectives(schema);
  const rejection = {
    phase: 'validation',
    result: {
      errors: [
        { message: 'GraphQL document exceeds ' + name + '.', extensions: { code: limitCode } },
      ],
    },
  };
  const documents = {
    stream: (label: string) => '{ list @stream(label: "' + label + '") { value } }',
    'inline defer': (label: string) => '{ child { ... @defer(label: "' + label + '") { value } } }',
    'named defer': (label: string) =>
      '{ child { ...F @defer(label: "' + label + '") } } fragment F on Item { value }',
  };
  test.each(Object.entries(documents))(
    'rejects an over-long %s label before any resolver runs',
    async (_, document) => {
      const resolve = vi.fn(() => 1);
      const runner = createRunner({
        schema: incremental,
        root: { child: {}, list: [{}] },
        resolvers: { 'Item.value': resolve },
      });
      const runFetch = createFetchHandler(runner);
      const query = document('a'.repeat(257));
      for (let sighting = 0; sighting < 3; sighting++) {
        expect(await runner.run({ query })).toMatchObject(rejection);
      }
      for (const accept of [
        'application/graphql-response+json',
        'multipart/mixed',
        'text/event-stream',
      ]) {
        const response = await runFetch(post(query, accept));
        expect(response.status).toBe(accept === 'text/event-stream' ? 200 : 422);
        const text = await response.text();
        expect(text).toContain(limitCode);
        expect(text).not.toContain('"data"');
        expect(text).not.toContain('aaaa');
      }
      expect(resolve).not.toHaveBeenCalled();

      const boundary = 'a'.repeat(256);
      for (let sighting = 0; sighting < 3; sighting++) {
        const response = await runFetch(post(document(boundary), 'multipart/mixed'));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('"label":"' + boundary + '"');
      }
      expect(resolve).toHaveBeenCalled();
    },
  );

  test('is overridable and counts decoded UTF-16 code units', async () => {
    const strict = createRunner({ schema: incremental, security: { limits: { [name]: 4 } } });
    for (const label of ['\\u00e9é🚀', '\\u0061\\u0061\\u0061\\u0061']) {
      for (const document of Object.values(documents)) {
        expect((await strict.run({ query: document(label) })).phase).toBe('execution');
        expect(await strict.run({ query: document(label + 'a') })).toMatchObject(rejection);
      }
    }
    expect(
      await strict.run({ query: '{ list @stream(label: """abcde""") { value } }' }),
    ).toMatchObject(rejection);
    const disabled = createRunner({
      schema: incremental,
      security: { limits: { [name]: Infinity } },
    });
    for (const document of Object.values(documents)) {
      expect((await disabled.run({ query: document('a'.repeat(257)) })).phase).toBe('execution');
    }
    for (const invalid of [0, -1, 1.5]) {
      expect(() =>
        createRunner({ schema: incremental, security: { limits: { [name]: invalid } } }),
      ).toThrow(RangeError);
    }
    expect(validate(incremental, parse(documents.stream('a'.repeat(257))))).toEqual([]);
  });

  test.each(['stream', 'inline defer'] as const)(
    'checks inactive and unreachable %s labels',
    async directive => {
      const runner = createRunner({ schema: incremental, security: { limits: { [name]: 4 } } });
      const selection = documents[directive]('abcd\\u0065');
      for (const query of [
        'query Selected ' + selection.replace('label:', 'if: false, label:'),
        'query Selected { one } query Other ' + selection,
        'query Selected { one } fragment Unused on Query ' + selection,
      ]) {
        expect(await runner.run({ query, operationName: 'Selected' })).toMatchObject(rejection);
      }
    },
  );

  test('leaves application directives outside the incremental profile alone', async () => {
    const ordinary = schemaFromSDL(
      parseSchema('directive @stream(label: String) on FIELD type Query { one: Int }'),
    );
    const runner = createRunner({ schema: ordinary, security: { limits: { [name]: 4 } } });
    expect((await runner.run({ query: '{ one @stream(label: "abcde") }' })).phase).toBe(
      'execution',
    );
  });

  test('holds across parse caches, validation routes and policies without other static ceilings', async () => {
    const parseCache = new Map();
    const lax = createRunner({ schema: incremental, parseCache });
    const strict = createRunner({
      schema: incremental,
      parseCache,
      security: { limits: { [name]: 4 } },
    });
    const alone = createRunner({
      schema: incremental,
      security: {
        limits: { ...unlimited, maxVariableListDepth: Infinity, [name]: 4 },
        introspection: unlimitedIntrospection,
      },
    });
    const security = { limits: { [name]: 4 } };
    const configured = [
      strict,
      alone,
      createRunner({ schema: incremental, security, parseCache: false }),
      createRunner({ schema: incremental, security, additionalRules: [() => ({})] }),
      createRunner({
        schema: incremental,
        security,
        scalars: new Map([['Int', { coerceLiteral: () => 1 }]]),
      }),
    ];
    for (const document of Object.values(documents)) {
      const query = document('abcde');
      for (let sighting = 0; sighting < 3; sighting++) {
        expect((await lax.run({ query })).phase).toBe('execution');
        for (const run of configured) expect(await run.run({ query })).toMatchObject(rejection);
      }
      for (const run of configured)
        expect((await run.run({ query: document('abcd') })).phase).toBe('execution');
    }
  });

  test('keeps rejecting variable labels and admits registered documents', async () => {
    const runner = createRunner({ schema: incremental });
    const variables = { label: 'a'.repeat(257) };
    for (const query of [
      'query ($label: String) { list @stream(label: $label) { value } }',
      'query ($label: String) { child { ... @defer(label: $label) { value } } }',
    ]) {
      expect(await runner.run({ query, variables })).toMatchObject({
        phase: 'validation',
        result: {
          errors: [{ message: 'An incremental directive label must be a string literal.' }],
        },
      });
    }
    const trusted = createRunner({
      schema: incremental,
      trustedDocuments: new Map([['long', documents.stream(variables.label)]]),
    });
    expect((await trusted.run({ documentId: 'long' })).phase).toBe('execution');
  });

  test('rejects an over-long label as a WebSocket operation error', async () => {
    const resolve = vi.fn(() => 1);
    const attach = createWebSocketRunner({
      schema: incremental,
      root: { list: [{}] },
      resolvers: { 'Item.value': resolve },
    });
    const frames: unknown[] = [];
    const finished = deferredPromise<void>();
    const connection = attach({
      protocol: graphqlTransportWs,
      close() {
        finished.reject(new Error('Unexpected protocol close'));
      },
      send(text) {
        const frame = JSON.parse(text);
        frames.push(frame);
        if (frame.type === 'error' || frame.type === 'complete') finished.resolve();
      },
    });
    await connection.receive('{"type":"connection_init"}');
    await connection.receive(
      JSON.stringify({
        type: 'subscribe',
        id: '1',
        payload: { query: documents.stream('a'.repeat(257)) },
      }),
    );
    await finished.promise;
    expect(frames).toEqual([
      { type: 'connection_ack' },
      { type: 'error', id: '1', payload: rejection.result.errors },
    ]);
    expect(resolve).not.toHaveBeenCalled();
    connection.closed();
  });
});

describe('incremental directive and pending ceilings', () => {
  const name = 'maxIncrementalDirectives';
  const incremental = withIncrementalDirectives(schema);
  const rejection = {
    phase: 'validation',
    result: {
      errors: [
        { message: 'GraphQL document exceeds ' + name + '.', extensions: { code: limitCode } },
      ],
    },
  };
  const defers = (count: number) =>
    '{ ' + Array.from({ length: count }, (_, i) => `... @defer { a${i}: one }`).join(' ') + ' }';

  test('enforces default ceiling 16, custom values, 0, Infinity and invalid settings', async () => {
    const resolve = vi.fn(() => 1);
    const runner = createRunner({
      schema: incremental,
      root: { one: 1, list: [{ value: 1 }] },
      resolvers: { 'Query.one': resolve },
    });
    const runFetch = createFetchHandler(runner);
    expect((await runner.run({ query: defers(16) })).phase).toBe('execution');
    resolve.mockClear();
    expect(await runner.run({ query: defers(17) })).toMatchObject(rejection);
    expect(resolve).not.toHaveBeenCalled();

    for (const accept of [
      'application/graphql-response+json',
      'multipart/mixed',
      'text/event-stream',
    ]) {
      const response = await runFetch(post(defers(17), accept));
      expect(response.status).toBe(accept === 'text/event-stream' ? 200 : 422);
      const text = await response.text();
      expect(text).toContain(limitCode);
      expect(text).not.toContain('"data"');
    }

    const custom = createRunner({ schema: incremental, security: { limits: { [name]: 2 } } });
    expect(
      (await custom.run({ query: '{ ... @defer { one } list @stream { value } }' })).phase,
    ).toBe('execution');
    expect(
      await custom.run({
        query: '{ ... @defer { one } ... @defer { two } list @stream { value } }',
      }),
    ).toMatchObject(rejection);

    const zero = createRunner({ schema: incremental, security: { limits: { [name]: 0 } } });
    expect((await zero.run({ query: '{ one two }' })).phase).toBe('execution');
    expect(await zero.run({ query: '{ ... @defer { one } }' })).toMatchObject(rejection);
    expect(await zero.run({ query: '{ list @stream { value } }' })).toMatchObject(rejection);
    expect(await zero.run({ query: '{ ... @defer(if: false) { one } }' })).toMatchObject(rejection);

    const disabled = createRunner({
      schema: incremental,
      security: { limits: { [name]: Infinity } },
    });
    expect((await disabled.run({ query: defers(20) })).phase).toBe('execution');

    for (const invalid of [-1, 1.5, Number.NaN]) {
      expect(() =>
        createRunner({ schema: incremental, security: { limits: { [name]: invalid } } }),
      ).toThrow(RangeError);
    }
  });

  test('counts expanded occurrences across fragment spreads and unused fragments', async () => {
    const runner = createRunner({ schema: incremental, security: { limits: { [name]: 3 } } });
    const repeatedOk = '{ ...F ...F ...F } fragment F on Query { ... @defer { one } }';
    const repeatedOver = '{ ...F ...F ...F ...F } fragment F on Query { ... @defer { one } }';
    expect((await runner.run({ query: repeatedOk })).phase).toBe('execution');
    expect(await runner.run({ query: repeatedOver })).toMatchObject(rejection);

    const nestedOver = `
      { ...G ...G }
      fragment G on Query { ...F ...F }
      fragment F on Query { list @stream { value } }
    `;
    expect(await runner.run({ query: nestedOver })).toMatchObject(rejection);

    const spreadAndBody = `
      { ...F @defer ...F @defer }
      fragment F on Query { list @stream { value } }
    `;
    expect(await runner.run({ query: spreadAndBody })).toMatchObject(rejection);

    const unusedOver = `
      query Selected { one }
      fragment Unused on Query {
        ... @defer { a: one }
        ... @defer { b: one }
        ... @defer { c: one }
        ... @defer { d: one }
      }
    `;
    expect(await runner.run({ query: unusedOver, operationName: 'Selected' })).toMatchObject(
      rejection,
    );

    const perOperation = `
      query A { ... @defer { a: one } ... @defer { b: one } ... @defer { c: one } }
      query B { ... @defer { a: one } ... @defer { b: one } ... @defer { c: one } }
    `;
    expect((await runner.run({ query: perOperation, operationName: 'A' })).phase).toBe('execution');

    const wideRoots = createRunner({
      schema: incremental,
      security: {
        limits: {
          maxQueryRootKeys: Infinity,
          maxMutationRootKeys: Infinity,
          maxIncrementalDirectives: 20,
        },
      },
    });
    expect(
      await wideRoots.run({
        query:
          '{ ...A ...A ...A ...A ...A } fragment A on Query { a: list @stream { value } b: list @stream { value } c: list @stream { value } d: list @stream { value } e: list @stream { value } }',
      }),
    ).toMatchObject(rejection);

    const ordinaryUnlimited = resolveSecurity(
      schema,
      {
        limits: {
          maxDepth: Infinity,
          maxListDepth: Infinity,
          maxSelfReferences: Infinity,
          maxAliasesPerOperation: Infinity,
          maxDirectivesPerDocument: Infinity,
          maxDirectivesPerLocation: Infinity,
          maxQueryRootKeys: Infinity,
          maxMutationRootKeys: Infinity,
          maxExpandedSelections: Infinity,
          maxFieldMergeComparisons: Infinity,
        },
        introspection: {
          maxDepth: Infinity,
          maxListDepth: Infinity,
          maxSelfReferences: Infinity,
          coordinateOverrides: { '__Type.ofType': { maxSelfReferences: Infinity } },
        },
      },
      false,
      false,
    );
    expect(ordinaryUnlimited.validation.admission).toBeUndefined();
    const incrementalUnlimited = resolveSecurity(
      schema,
      {
        limits: {
          maxDepth: Infinity,
          maxListDepth: Infinity,
          maxSelfReferences: Infinity,
          maxAliasesPerOperation: Infinity,
          maxDirectivesPerDocument: Infinity,
          maxDirectivesPerLocation: Infinity,
          maxQueryRootKeys: Infinity,
          maxMutationRootKeys: Infinity,
          maxExpandedSelections: Infinity,
          maxFieldMergeComparisons: Infinity,
        },
        introspection: {
          maxDepth: Infinity,
          maxListDepth: Infinity,
          maxSelfReferences: Infinity,
          coordinateOverrides: { '__Type.ofType': { maxSelfReferences: Infinity } },
        },
      },
      false,
      true,
    );
    expect(incrementalUnlimited.validation.admission).toBeDefined();
  });

  test('leaves custom directives on non-incremental schemas alone and exempts trusted documents', async () => {
    const ordinary = schemaFromSDL(
      parseSchema('directive @stream on FIELD type Query { one: Int }'),
    );
    const runner = createRunner({ schema: ordinary, security: { limits: { [name]: 0 } } });
    expect((await runner.run({ query: '{ one @stream }' })).phase).toBe('execution');

    const trusted = createRunner({
      schema: incremental,
      trustedDocuments: new Map([['many', defers(20)]]),
      security: { limits: { [name]: 1 } },
    });
    expect((await trusted.run({ documentId: 'many' })).phase).toBe('execution');
  });

  test('rejects excess incremental directives as a WebSocket operation error', async () => {
    const resolve = vi.fn(() => 1);
    const attach = createWebSocketRunner({
      schema: incremental,
      root: { one: 1 },
      resolvers: { 'Query.one': resolve },
      security: { limits: { [name]: 0 } },
    });
    const frames: unknown[] = [];
    const finished = deferredPromise<void>();
    const connection = attach({
      protocol: graphqlTransportWs,
      close() {
        finished.reject(new Error('Unexpected protocol close'));
      },
      send(text) {
        const frame = JSON.parse(text);
        frames.push(frame);
        if (frame.type === 'error' || frame.type === 'complete') finished.resolve();
      },
    });
    await connection.receive('{"type":"connection_init"}');
    await connection.receive(
      JSON.stringify({
        type: 'subscribe',
        id: 'inc',
        payload: { query: '{ ... @defer { one } }' },
      }),
    );
    await finished.promise;
    expect(frames).toEqual([
      { type: 'connection_ack' },
      { type: 'error', id: 'inc', payload: rejection.result.errors },
    ]);
    expect(resolve).not.toHaveBeenCalled();
    connection.closed();
  });

  test('bounds runtime pending fan-out with maxPendingIncremental and inlines excess @defer work', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ value: i }));
    const query = '{ list { ... @defer { value } } }';
    const run = createFetchHandler(createRunner({ schema: incremental, root: { list: rows } }));
    const response = await run(post(query, 'multipart/mixed'));
    expect(response.status).toBe(200);
    const text = await response.text();
    const parts = text
      .split(/\r\n\r\n/)
      .slice(1)
      .map(chunk => JSON.parse(chunk.split('\r\n--')[0]));
    expect(parts[0].pending).toHaveLength(256);
    expect(parts[0].data.list[0]).toEqual({});
    expect(parts[0].data.list[256]).toEqual({ value: 256 });
    expect(parts[1].incremental).toHaveLength(256);
    expect(parts[1].hasNext).toBe(false);

    const zeroPending = createFetchHandler(
      createRunner({
        schema: incremental,
        root: { list: rows.slice(0, 5) },
        security: { limits: { maxPendingIncremental: 0 } },
      }),
    );
    const inlined = await zeroPending(
      post(query, 'multipart/mixed, application/graphql-response+json'),
    );
    expect(inlined.headers.get('content-type')).toContain('application/graphql-response+json');
    expect(await inlined.json()).toEqual({ data: { list: rows.slice(0, 5) } });

    for (const invalid of [-1, 1.5, Number.NaN]) {
      expect(() =>
        createRunner({
          schema: incremental,
          security: { limits: { maxPendingIncremental: invalid } },
        }),
      ).toThrow(RangeError);
    }
  });

  test('preserves maxPendingIncremental OPERATION_LIMIT_EXCEEDED on excess unbounded @stream cursors under default masking', async () => {
    const streamSchema = withIncrementalDirectives(
      buildTestSchema(`
        type Box { s2: [Int] s3: [Int]! }
        type Query { s1: [Int] s2: [Int] box: Box }
      `),
    );
    const makeSync = (onClose?: () => void) => ({
      [Symbol.iterator]() {
        let i = 0;
        return {
          next: () =>
            i < 2
              ? { done: false as const, value: i++ }
              : { done: true as const, value: undefined },
          return: () => {
            onClose?.();
            return { done: true as const, value: undefined };
          },
        };
      },
    });
    const makeAsync = (onClose?: () => void) => ({
      [Symbol.asyncIterator]() {
        let i = 0;
        return {
          next: async () =>
            i < 2
              ? { done: false as const, value: i++ }
              : { done: true as const, value: undefined },
          return: async () => {
            onClose?.();
            return { done: true as const, value: undefined };
          },
        };
      },
    });

    for (const make of [makeSync, makeAsync]) {
      const closed = vi.fn();
      const query = '{ s1 @stream(initialCount: 1) s2 @stream(initialCount: 1) }';
      const expectedError = {
        message: 'GraphQL operation exceeds maxPendingIncremental.',
        path: ['s2'],
        extensions: { code: limitCode, coordinate: 'Query.s2' },
      };
      const options = {
        schema: streamSchema,
        resolvers: {
          'Query.s1': () => make(),
          'Query.s2': () => make(closed),
        },
        security: { limits: { maxPendingIncremental: 1 } },
      };
      const run = createFetchHandler(createRunner(options));

      const multipartRes = await run(post(query, 'multipart/mixed'));
      expect(multipartRes.status).toBe(294);
      const multipartParts = (await multipartRes.text())
        .split(/\r\n\r\n/)
        .slice(1)
        .map(chunk => JSON.parse(chunk.split('\r\n--')[0]));
      expect(multipartParts[0]).toMatchObject({
        data: { s1: [0], s2: null },
        errors: [expectedError],
        hasNext: true,
      });

      const sseRes = await run(post(query, 'text/event-stream'));
      expect(sseRes.status).toBe(294);
      const ssePayloads = (await sseRes.text())
        .trim()
        .split('\n\n')
        .map(frame => JSON.parse(frame.replace(/^data: /, '')));
      expect(ssePayloads[0]).toMatchObject({
        data: { s1: [0], s2: null },
        errors: [expectedError],
        hasNext: true,
      });

      const frames: unknown[] = [];
      const finished = deferredPromise<void>();
      const connection = createWebSocketRunner(options)({
        protocol: graphqlTransportWs,
        close() {
          finished.reject(new Error('Unexpected protocol close'));
        },
        send(text) {
          const frame = JSON.parse(text);
          frames.push(frame);
          if (frame.type === 'complete' || frame.type === 'error') finished.resolve();
        },
      });
      await connection.receive('{"type":"connection_init"}');
      await connection.receive(JSON.stringify({ type: 'subscribe', id: 's', payload: { query } }));
      await finished.promise;
      expect(frames[1]).toMatchObject({
        type: 'next',
        id: 's',
        payload: { data: { s1: [0], s2: null }, errors: [expectedError], hasNext: true },
      });
      connection.closed();
      expect(closed).toHaveBeenCalledTimes(3);
    }

    const nestedQuery =
      '{ s1 @stream(initialCount: 1) box { ... @defer { s2 @stream(initialCount: 1) } ... @defer { s3 @stream(initialCount: 1) } } }';
    const nestedRun = createFetchHandler(
      createRunner({
        schema: streamSchema,
        resolvers: {
          'Query.s1': () => makeSync(),
          'Query.box': () => ({}),
          'Box.s2': () => makeSync(),
          'Box.s3': () => makeSync(),
        },
        security: { limits: { maxPendingIncremental: 3 } },
      }),
    );
    const nestedRes = await nestedRun(post(nestedQuery, 'multipart/mixed'));
    expect(nestedRes.status).toBe(200);
    const nestedParts = (await nestedRes.text())
      .split(/\r\n\r\n/)
      .slice(1)
      .map(chunk => JSON.parse(chunk.split('\r\n--')[0]));
    expect(nestedParts[1]).toMatchObject({
      incremental: expect.arrayContaining([
        {
          id: '1',
          data: { s2: null },
          errors: [
            {
              message: 'GraphQL operation exceeds maxPendingIncremental.',
              path: ['box', 's2'],
              extensions: { code: limitCode, coordinate: 'Box.s2' },
            },
          ],
        },
      ]),
      completed: expect.arrayContaining([
        {
          id: '2',
          errors: [
            {
              message: 'GraphQL operation exceeds maxPendingIncremental.',
              path: ['box', 's3'],
              extensions: { code: limitCode, coordinate: 'Box.s3' },
            },
          ],
        },
      ]),
    });
  });

  test('keeps client input coercion and negative @stream(initialCount) errors unmasked while masking resolver and unmarked scalar hook throws', async () => {
    const inputSchema = withIncrementalDirectives(
      buildTestSchema(`
        scalar Custom
        input P { a: Int! }
        input Choice @oneOf { a: Int b: Int }
        type Row { p(p: P): Int }
        type Query {
          p(p: P): Int
          direct(a: Int!): Int
          oneOf(p: Choice): Int
          rows: [Row]
          list: [Int]
          custom(x: Custom): String
          broken: Int
        }
      `),
    );
    const safeHookErr = markSafeError(new Error('Safe scalar error.'), { code: 'SAFE_SCALAR' });
    const runner = createRunner({
      schema: inputSchema,
      scalars: new Map([
        [
          'Custom',
          {
            coerceLiteral(node, vars) {
              if (vars.mode === 'safe') throw safeHookErr;
              if (vars.mode === 'secret') throw new Error('private hook leak');
              return node.kind;
            },
          },
        ],
      ]),
      resolvers: {
        'Query.p': () => 1,
        'Query.direct': () => 1,
        'Query.oneOf': () => 1,
        'Query.rows': () => [{}, {}],
        'Row.p': () => 1,
        'Query.list': () => [1, 2, 3],
        'Query.custom': () => 'ok',
        'Query.broken': () => {
          throw new Error('private resolver leak');
        },
      },
    });
    const runFetch = createFetchHandler(runner);

    const nullFieldRes = await runFetch(
      new Request(endpoint, {
        method: 'POST',
        headers: bodyHeaders,
        body: JSON.stringify({
          query: 'query($n: Int = 1) { p(p: { a: $n }) }',
          variables: { n: null },
        }),
      }),
    );
    expect(nullFieldRes.status).toBe(294);
    expect(await nullFieldRes.json()).toEqual({
      data: { p: null },
      errors: [
        {
          message: 'Expected a non-null input value.',
          path: ['p'],
          extensions: { inputPath: ['p', 'a'], coordinate: 'Query.p' },
        },
      ],
    });

    const batchNullField = await runner.run({
      query: 'query($n: Int = 1) { rows { p(p: { a: $n }) } }',
      variables: { n: null },
    });
    expect(batchNullField.result).toEqual({
      data: { rows: [{ p: null }, { p: null }] },
      errors: [
        {
          message: 'Expected a non-null input value.',
          path: ['rows', 0, 'p'],
          extensions: { inputPath: ['p', 'a'], coordinate: 'Row.p' },
        },
        {
          message: 'Expected a non-null input value.',
          path: ['rows', 1, 'p'],
          extensions: { inputPath: ['p', 'a'], coordinate: 'Row.p' },
        },
      ],
    });

    const directArgNull = await runner.run({
      query: 'query($n: Int = 1) { direct(a: $n) }',
      variables: { n: null },
    });
    expect(directArgNull.result).toEqual({
      data: { direct: null },
      errors: [
        {
          message: 'Expected a non-null input value.',
          path: ['direct'],
          extensions: { inputPath: ['a'], coordinate: 'Query.direct' },
        },
      ],
    });

    const oneOfNull = await runner.run({
      query: 'query($n: Int = 1) { oneOf(p: { a: $n }) }',
      variables: { n: null },
    });
    expect(oneOfNull.result).toEqual({
      errors: [
        {
          message: 'Variable $n is not compatible with its input position.',
          extensions: { coordinate: 'Choice.a' },
        },
      ],
    });

    const negStreamRes = await runFetch(
      new Request(endpoint, {
        method: 'POST',
        headers: bodyHeaders,
        body: JSON.stringify({
          query: 'query($n: Int!) { list @stream(initialCount: $n) }',
          variables: { n: -1 },
        }),
      }),
    );
    expect(negStreamRes.status).toBe(294);
    expect(await negStreamRes.json()).toEqual({
      data: { list: null },
      errors: [
        {
          message: 'The @stream initialCount must be non-negative.',
          path: ['list'],
          extensions: { coordinate: 'Query.list' },
        },
      ],
    });

    const nullStreamCount = await runner.run({
      query: 'query($n: Int = 1) { list @stream(initialCount: $n) }',
      variables: { n: null },
    });
    expect(nullStreamCount.result).toEqual({
      data: { list: null },
      errors: [
        {
          message: 'Expected a non-null input value.',
          path: ['list'],
          extensions: { inputPath: ['initialCount'], coordinate: 'Query.list' },
        },
      ],
    });

    const secretScalar = await runner.run({
      query: 'query($mode: String) { custom(x: { a: $mode }) }',
      variables: { mode: 'secret' },
    });
    expect(secretScalar.result).toEqual({
      data: { custom: null },
      errors: [{ ...masked, path: ['custom'] }],
    });

    const safeScalar = await runner.run({
      query: 'query($mode: String) { custom(x: { a: $mode }) }',
      variables: { mode: 'safe' },
    });
    expect(safeScalar.result).toEqual({
      data: { custom: null },
      errors: [
        { message: 'Safe scalar error.', path: ['custom'], extensions: { code: 'SAFE_SCALAR' } },
      ],
    });

    const resolverThrow = await runner.run({ query: '{ broken }' });
    expect(resolverThrow.result).toEqual({
      data: { broken: null },
      errors: [{ ...masked, path: ['broken'] }],
    });

    const cappedRun = createRunner({
      schema: inputSchema,
      resolvers: {
        'Query.rows': () => [{}, {}, {}, {}, {}],
        'Row.p': () => 1,
      },
      security: { limits: { maxFieldErrors: 2 } },
    });
    const cappedInputErrors = await cappedRun.run({
      query: 'query($n: Int = 1) { rows { p(p: { a: $n }) } }',
      variables: { n: null },
    });
    expect(cappedInputErrors.result).toEqual({
      data: null,
      errors: [
        {
          message: 'GraphQL operation exceeds maxFieldErrors.',
          extensions: { code: limitCode },
        },
      ],
    });

    const cappedStreamSchema = withIncrementalDirectives(
      buildTestSchema('type Row { list: [Int] } type Query { rows: [Row] }'),
    );
    const makeStream = () => ({
      [Symbol.iterator]() {
        let i = 0;
        return {
          next: () =>
            i < 2
              ? { done: false as const, value: i++ }
              : { done: true as const, value: undefined },
        };
      },
    });
    const cappedStreamRun = createRunner({
      schema: cappedStreamSchema,
      resolvers: {
        'Query.rows': () => [{}, {}, {}, {}],
        'Row.list': () => makeStream(),
      },
      security: { limits: { maxFieldErrors: 2, maxPendingIncremental: 0 } },
    });
    const cappedStreamRunFetch = createFetchHandler(cappedStreamRun);
    const cappedNegStream = await cappedStreamRun.run({
      query: 'query($n: Int!) { rows { list @stream(initialCount: $n) } }',
      variables: { n: -1 },
    });
    expect(cappedNegStream.result).toEqual({
      data: null,
      errors: [
        {
          message: 'GraphQL operation exceeds maxFieldErrors.',
          extensions: { code: limitCode },
        },
      ],
    });
    const cappedPendingStream = await cappedStreamRunFetch(
      post(
        '{ rows { list @stream(initialCount: 1) } }',
        'multipart/mixed, application/graphql-response+json',
      ),
    );
    expect(cappedPendingStream.status).toBe(294);
    expect(await cappedPendingStream.json()).toEqual({
      data: null,
      errors: [
        {
          message: 'GraphQL operation exceeds maxFieldErrors.',
          extensions: { code: limitCode },
        },
      ],
    });
  });
});

test('an unresolved root starts its own admission path after a resolved sibling', async () => {
  const runner = createRunner({
    schema,
    security: { limits: { maxQueryRootKeys: 2, maxDepth: 2 } },
  });
  const query = '{ child { value } missing { ... on Query { child { value } } } child { value } }';
  const { result } = await runner.run({ query });
  expect(result.errors?.[0].message).toContain('missing');
});

test.each([1, 2])(
  'preserves the deadline after a warmed abstract list discriminator at sample %i',
  async cutoff => {
    const schema = buildTestSchema(`
    type Query { box: Box } type Box { rows: [Item] }
    interface Item { n: Int } type Row implements Item { n: Int }
  `);
    let samples: number | undefined;
    let limit = Infinity;
    vi.spyOn(performance, 'now').mockImplementation(() =>
      samples !== undefined && ++samples >= limit ? 10 : 0,
    );
    const run = createFetchHandler(
      createRunner({
        schema,
        root: { box: { rows: [{}] } },
        security: { deadlines: { queryMs: 10 } },
        abstractResolvers: {
          Item: () => {
            samples = 0;
            return 'Row';
          },
        },
        resolvers: { 'Row.n': () => 3 },
      }),
    );
    const query = '{ box { rows { n } } }';
    for (let i = 0; i < 5; i++) expect((await run(post(query))).status).toBe(200);
    expect(samples).toBe(2);
    samples = undefined;
    limit = cutoff;
    const response = await run(post(query));
    expect(response.status).toBe(294);
    expect(await response.json()).toEqual({
      data: { box: { rows: [{ n: cutoff === 1 ? null : 3 }] } },
      errors: [
        cutoff === 1 ? { ...argumentTimeout, path: ['box', 'rows', 0, 'n'] } : argumentTimeout,
      ],
    });
  },
);

test.each([1, 2])(
  'preserves the abstract column deadline after a sibling list fails at sample %i',
  async cutoff => {
    const schema = buildTestSchema(`
    type Query { boxes: [Box] } type Box { rows: [Item!] }
    interface Item { n: Int } type A implements Item { n: Int }
  `);
    let samples: number | undefined;
    vi.spyOn(performance, 'now').mockImplementation(() =>
      samples !== undefined && ++samples >= cutoff ? 10 : 0,
    );
    const run = createFetchHandler(
      createRunner({
        schema,
        root: { boxes: [{ rows: [{}, null] }, { rows: [{}] }] },
        security: { deadlines: { queryMs: 10 } },
        abstractResolvers: {
          Item: () => {
            samples = 0;
            return 'A';
          },
        },
        resolvers: { 'A.n': () => 3 },
      }),
    );
    const response = await run(post('{ boxes { rows { n } } }'));
    expect(response.status).toBe(294);
    expect(await response.json()).toEqual({
      data: { boxes: [{ rows: null }, { rows: [{ n: cutoff === 1 ? null : 3 }] }] },
      errors: [
        { ...masked, path: ['boxes', 0, 'rows', 1] },
        cutoff === 1 ? { ...argumentTimeout, path: ['boxes', 1, 'rows', 0, 'n'] } : argumentTimeout,
      ],
    });
    expect(samples).toBe(cutoff);
  },
);

test.each(['query', 'mutation'])(
  'checks the deadline at publication after rich Float coercion in a %s',
  async operation => {
    const schema = buildTestSchema(
      'type Query { rows: [Row] } type Mutation { rows: [Row] } type Row { f: Float }',
    );
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const run = createFetchHandler(
      createRunner({
        schema,
        root: { rows: [{}, {}] },
        security: { deadlines: { queryMs: 10, mutationMs: 10 } },
        resolvers: {
          'Row.f': () => {
            clock.mockReturnValue(10);
            return 1;
          },
        },
      }),
    );
    const response = await run(post(operation + ' { rows { kind: __typename f } }'));
    expect(response.status).toBe(294);
    expect(await response.json()).toEqual({
      data: {
        rows: [
          { kind: 'Row', f: 1 },
          { kind: 'Row', f: 1 },
        ],
      },
      errors: [argumentTimeout],
    });
  },
);

test.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])('enforces warm deadlines (trusted %s, incremental %s)', async (trusted, incremental) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const source = parseSchema(`
    scalar Key
    type Query { one: Int list: [Row] item: Item row: Row other(n: Int): [Row] }
    type Mutation { one: Int }
    interface Item { value: Int }
    type Row implements Item { value: Int }
  `);
  const schema = schemaFromSDL(source);
  const unrelated = schemaFromSDL(source, {
    fieldPolicies: { 'Query.other': { pagination: { sizeArgument: 'n' } } },
  });
  for (const [query, data] of [
    ['{ one }', { one: 1 }],
    ['mutation { one }', { one: 1 }],
    ['{ row { value } }', { row: { value: 1 } }],
    ['{ list { value } }', { list: [{ value: 1 }] }],
    ['{ item { value } }', { item: { value: 1 } }],
  ] as const) {
    let late = false;
    const resolve = () => {
      if (late) vi.advanceTimersByTime(10);
      return 1;
    };
    const options = {
      schema: incremental ? withIncrementalDirectives(schema) : schema,
      security: { deadlines: { queryMs: 10, mutationMs: 10 } },
      trustedDocuments: trusted ? new Map([['id', query]]) : undefined,
      scalars: new Map([['Key', { coerceInput: String }]]),
      root: { row: {}, list: [{}], item: {} },
      abstractResolvers: { Item: () => 'Row' },
      resolvers: { 'Query.one': resolve, 'Mutation.one': resolve, 'Row.value': resolve },
    };
    const runners = [
      createRunner(options),
      createRunner({ ...options, createContext: () => undefined }),
      createRunner({
        ...options,
        schema: incremental ? withIncrementalDirectives(unrelated) : unrelated,
      }),
    ];
    if (trusted) runners.push(createRunner({ ...options, parseCache: new Map() }));
    const params = trusted ? { documentId: 'id' } : { query };
    for (const run of runners) {
      for (let i = 0; i < 5; i++) expect((await run.run(params)).result.errors).toBeUndefined();
    }
    const frames: unknown[] = [];
    const connection = createWebSocketRunner(options)({
      protocol: graphqlTransportWs,
      close: vi.fn(),
      send(text) {
        frames.push(JSON.parse(text));
      },
    });
    await connection.receive('{"type":"connection_init"}');
    const subscribe = JSON.stringify({ type: 'subscribe', id: '1', payload: params });
    for (let i = 0; i < 5; i++) await connection.receive(subscribe);
    expect(frames).toHaveLength(11);
    frames.length = 0;
    late = true;
    await connection.receive(subscribe);
    expect(frames).toEqual([
      { type: 'next', id: '1', payload: { data, errors: [argumentTimeout] } },
      { type: 'complete', id: '1' },
    ]);
    connection.closed();
    for (const run of runners) {
      const response = await createFetchHandler(run)(
        new Request(endpoint, {
          method: 'POST',
          headers: bodyHeaders,
          body: JSON.stringify(params),
        }),
      );
      expect(response.status).toBe(294);
      expect(await response.json()).toEqual({ data, errors: [argumentTimeout] });
    }
  }
});

test.each(['{ one }', 'mutation { one }', '{ one ... @defer { two } }'])(
  'keeps the WebSocket operation deadline through %s',
  async query => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const deferred = query.includes('@defer');
    let signal: AbortSignal | undefined;
    const stall: FieldResolver = (_, __, ___, field) => {
      signal = field.signal;
      return new Promise(() => {});
    };
    const attach = createWebSocketRunner({
      schema: deferred ? withIncrementalDirectives(schema) : schema,
      security: { deadlines: { queryMs: 10, mutationMs: 10 } },
      resolvers: {
        'Query.one': deferred ? () => 1 : stall,
        'Query.two': stall,
        'Mutation.one': stall,
      },
    });
    const frames: unknown[] = [];
    const connection = attach({
      protocol: graphqlTransportWs,
      close: vi.fn(),
      send(text) {
        frames.push(JSON.parse(text));
      },
    });
    await connection.receive('{"type":"connection_init"}');
    await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: { query } }));
    await vi.advanceTimersByTimeAsync(10);
    expect(signal?.aborted).toBe(true);
    const key = deferred ? 'two' : 'one';
    const partial = { data: { [key]: null }, errors: [{ ...argumentTimeout, path: [key] }] };
    const next = (payload: unknown) => ({ type: 'next', id: '1', payload });
    expect(frames).toEqual([
      { type: 'connection_ack' },
      ...(deferred
        ? [
            next({ data: { one: 1 }, pending: [{ id: '0', path: [] }], hasNext: true }),
            next({
              incremental: [{ id: '0', ...partial }],
              completed: [{ id: '0' }],
              hasNext: false,
            }),
          ]
        : [next(partial)]),
      { type: 'complete', id: '1' },
    ]);
    connection.closed();
  },
);

test('expires a pending WebSocket list stream against the original query deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
  const frames: unknown[] = [];
  const connection = createWebSocketRunner({
    schema: withIncrementalDirectives(schema),
    security: { deadlines: { queryMs: 10 } },
    root: {
      list: {
        [Symbol.asyncIterator]() {
          let first = true;
          return {
            async next() {
              if (!first) return new Promise<never>(() => {});
              first = false;
              return { done: false, value: { value: 1 } };
            },
            return: returned,
          };
        },
      },
    },
  })({
    protocol: graphqlTransportWs,
    close: vi.fn(),
    send(text) {
      frames.push(JSON.parse(text));
    },
  });
  await connection.receive('{"type":"connection_init"}');
  const query = '{ list @stream(initialCount: 1) { value } }';
  await connection.receive(JSON.stringify({ type: 'subscribe', id: '1', payload: { query } }));
  await vi.advanceTimersByTimeAsync(10);
  expect(frames).toEqual([
    { type: 'connection_ack' },
    {
      type: 'next',
      id: '1',
      payload: {
        data: { list: [{ value: 1 }] },
        pending: [{ id: '0', path: ['list'] }],
        hasNext: true,
      },
    },
    {
      type: 'next',
      id: '1',
      payload: {
        completed: [{ id: '0', errors: [{ ...argumentTimeout, path: ['list', 1] }] }],
        hasNext: false,
      },
    },
    { type: 'complete', id: '1' },
  ]);
  expect(returned).toHaveBeenCalledOnce();
  connection.closed();
});

test.each(['list', 'stream', 'subscription'])(
  'keeps completed WebSocket %s items when a later item expires',
  async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = mode === 'stream';
    const subscription = mode === 'subscription';
    const dataSchema = buildTestSchema(
      'type Query { list: [Row] } type Subscription { row: Row } type Row { value: Int }',
    );
    const query = subscription
      ? 'subscription { row { value } }'
      : stream
        ? '{ list @stream(initialCount: 1) { value } }'
        : '{ list { value } }';
    const frames: unknown[] = [];
    const returned = vi.fn();
    let late = false;
    let signal: AbortSignal | undefined;
    const connection = createWebSocketRunner({
      schema: stream ? withIncrementalDirectives(dataSchema) : dataSchema,
      security: { deadlines: { queryMs: 10, subscriptionEventMs: 10 } },
      root: { list: [1, 2, 3] },
      subscribeResolvers: {
        'Subscription.row': async function* () {
          try {
            for (const row of [1, 2, 3, 4]) yield { row };
          } finally {
            returned();
          }
        },
      },
      resolvers: {
        'Row.value': (item, _, __, field) => {
          if (late && item === 3) {
            signal = field.signal;
            return new Promise(() => {});
          }
          return item;
        },
      },
    })({
      protocol: graphqlTransportWs,
      close: vi.fn(),
      send(text) {
        frames.push(JSON.parse(text));
      },
    });
    await connection.receive('{"type":"connection_init"}');
    const subscribe = JSON.stringify({ type: 'subscribe', id: '1', payload: { query } });
    const complete = { type: 'complete', id: '1' };
    for (let i = 0; i < 3; i++) {
      await connection.receive(subscribe);
      await vi.advanceTimersByTimeAsync(0);
      expect(frames.at(-1)).toEqual(complete);
      frames.length = 0;
    }
    returned.mockClear();
    late = true;
    await connection.receive(subscribe);
    await vi.advanceTimersByTimeAsync(10);
    const errors = [
      { ...argumentTimeout, path: subscription ? ['row', 'value'] : ['list', 2, 'value'] },
    ];
    const next = (payload: unknown) => ({ type: 'next', id: '1', payload });
    expect(frames).toEqual([
      ...(subscription
        ? [
            next({ data: { row: { value: 1 } } }),
            next({ data: { row: { value: 2 } } }),
            next({ data: { row: { value: null } }, errors }),
          ]
        : stream
          ? [
              next({
                data: { list: [{ value: 1 }] },
                pending: [{ id: '0', path: ['list'] }],
                hasNext: true,
              }),
              next({
                incremental: [
                  { id: '0', subPath: [1], items: [{ value: 2 }, { value: null }], errors },
                ],
                completed: [{ id: '0' }],
                hasNext: false,
              }),
            ]
          : [next({ data: { list: [{ value: 1 }, { value: 2 }, { value: null }] }, errors })]),
      complete,
    ]);
    expect(signal?.aborted).toBe(true);
    if (subscription) expect(returned).toHaveBeenCalledOnce();
    connection.closed();
  },
);

test('stops a warm incremental-profile plain resolver when planning consumed the deadline', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let expire = false;
  const one = vi.fn(() => 1);
  const runner = createRunner({
    schema: withIncrementalDirectives(schema),
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: { 'Query.one': one },
    onPhase(phase) {
      if (expire && phase === 'plan') clock.mockReturnValue(10);
    },
  });
  for (let i = 0; i < 5; i++) await runner.run({ query: '{ one }' });
  expire = true;
  expect((await runner.run({ query: '{ one }' })).result).toEqual({
    data: { one: null },
    errors: [{ ...argumentTimeout, path: ['one'] }],
  });
  expect(one).toHaveBeenCalledTimes(5);
});

test('expires a warm inline async list and closes its pending read exactly once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const started = deferredPromise<void>();
  const closed = vi.fn();
  const query = '{ one list { value } }';
  const root = { one: 1, list: [] as unknown };
  const runner = createRunner({
    schema: withIncrementalDirectives(schema),
    root,
    security: { deadlines: { queryMs: 10 } },
  });
  const runFetch = createFetchHandler(runner);
  for (let i = 0; i < 5; i++) await runner.run({ query });
  root.list = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          started.resolve();
          return new Promise(() => {});
        },
        return: closed,
      };
    },
  };
  const pending = runFetch(post(query));
  await started.promise;
  await vi.advanceTimersByTimeAsync(10);
  const response = await pending;
  expect(response.status).toBe(294);
  expect(await response.json()).toEqual({
    data: { one: 1, list: null },
    errors: [{ ...argumentTimeout, path: ['list'] }],
  });
  expect(closed).toHaveBeenCalledOnce();
});

test('reports publication timeout on warm incremental-profile property expiry', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let expire = false;
  const root = {
    list: [
      { value: 1 },
      {
        get value() {
          if (expire) clock.mockReturnValue(10);
          return 2;
        },
      },
    ],
  };
  const runner = createRunner({
    schema: withIncrementalDirectives(schema),
    root,
    security: { deadlines: { queryMs: 10 } },
  });
  const runFetch = createFetchHandler(runner);
  const query = '{ list { value } }';
  for (let i = 0; i < 5; i++) await runner.run({ query });
  expire = true;
  const response = await runFetch(post(query));
  expect(response.status).toBe(294);
  expect(await response.json()).toEqual({
    data: { list: [{ value: 1 }, { value: 2 }] },
    errors: [argumentTimeout],
  });
});

test('reports expiry after completing a warm incremental-profile scalar root', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  let expire = false;
  const runner = createRunner({
    schema: withIncrementalDirectives(schema),
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: {
      'Query.one': () => {
        if (expire) clock.mockReturnValue(10);
        return 1;
      },
    },
  });
  for (let i = 0; i < 5; i++) await runner.run({ query: '{ one }' });
  expire = true;
  expect((await runner.run({ query: '{ one }' })).result).toEqual({
    data: { one: 1 },
    errors: [argumentTimeout],
  });
});

test('retains input deadline checks for each fixed policy-free scope and at handoff', async () => {
  const schema = schemaFromSDL(input, {
    fieldPolicies: { 'Query.page': { pagination: { sizeArgument: 'n' } } },
  });
  const child = vi.fn(() => ({ value: 1 }));
  const runner = createRunner({
    schema,
    security: { deadlines: { queryMs: 10 } },
    plainResolvers: { 'Query.child': child },
  });
  const runFetch = createFetchHandler(runner);
  const query = '{ child { value } }';
  for (let i = 0; i < 6; i++) await runner.run({ query });
  child.mockClear();
  const clock = vi.spyOn(performance, 'now');
  for (const cutoff of [2, 3, 4]) {
    const request = post(query);
    let count = 0;
    clock.mockImplementation(() => (++count >= cutoff ? 10 : 0));
    const response = await runFetch(request);
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ errors: [argumentTimeout] });
  }
  expect(child).not.toHaveBeenCalled();
});

test.each([true, false])(
  'checks an inherited policy on a warm abstract selection (conditional %s)',
  async conditional => {
    const schema = schemaFromSDL(
      parseSchema(`
    type Query { entry: Entry }
    interface Entry { page(n: Int): [Int] }
    type Row implements Entry { page(n: Int): [Int] }
  `),
      { fieldPolicies: { 'Entry.page': { pagination: { sizeArgument: 'n' } } } },
    );
    const entry = vi.fn(() => ({ __typename: 'Row', page: [] }));
    const runner = createRunner({
      schema,
      plainResolvers: { 'Query.entry': entry },
      security: { deadlines: { queryMs: Infinity } },
    });
    const query = conditional
      ? 'query($show: Boolean!, $n: Int) { entry { page(n: $n) @include(if: $show) } }'
      : 'query($n: Int) { entry { page(n: $n) } }';
    for (let i = 0; i < 6; i++) await runner.run({ query, variables: { show: false, n: 1 } });
    entry.mockClear();
    expect(await runner.run({ query, variables: { show: true, n: -1 } })).toMatchObject({
      phase: 'input',
      result: { errors: [{ extensions: { code: 'INPUT_LIMIT_EXCEEDED' } }] },
    });
    expect(entry).not.toHaveBeenCalled();
  },
);

test.each([
  ['maxAliasesPerOperation', '{ a: one }'],
  ['maxDirectivesPerDocument', '{ one @tag }'],
  ['maxDirectivesPerLocation', '{ one @tag }'],
  ['maxSelfReferences', '{ child { child { child { value } } } }'],
])('zero forbids %s without forbidding an ordinary selection', async (name, query) => {
  const runner = createRunner({ schema, security: { limits: { [name]: 0 } } });
  expect((await runner.run({ query: '{ child { child { value } } }' })).phase).toBe('execution');
  expect(await runner.run({ query })).toMatchObject({
    phase: 'validation',
    result: { errors: [{ message: expect.stringContaining(name) }] },
  });
});

test('deadlines default to disabled when omitted', () => {
  const disabled = {
    queryMs: Infinity,
    mutationMs: Infinity,
    subscriptionEventMs: Infinity,
  };
  expect(resolveSecurity(schema, undefined, false).deadlines).toEqual(disabled);
  expect(resolveSecurity(schema, undefined, true).deadlines).toEqual(disabled);
});

test('zero disables each deadline independently', () => {
  const deadlines = { queryMs: 0, mutationMs: 0, subscriptionEventMs: 0 };
  expect(resolveSecurity(schema, { deadlines }, false).deadlines).toEqual({
    queryMs: Infinity,
    mutationMs: Infinity,
    subscriptionEventMs: Infinity,
  });
});

test('runner factories reject a plain scalar registry', () => {
  for (const create of [createRunner, createWebSocketRunner]) {
    // @ts-expect-error
    expect(() => create({ schema, scalars: {} })).toThrow(/scalars.*Map/);
  }
});

test('runner factories validate incremental option object shape and reject unknown keys', () => {
  for (const create of [createRunner, createWebSocketRunner]) {
    for (const invalid of [null, [], 5, 'fast']) {
      // @ts-expect-error
      expect(() => create({ schema, incremental: invalid })).toThrow(
        new TypeError('Expected incremental to be an object.'),
      );
    }
    for (const key of ['maxPending', 'flushWindow']) {
      expect(() => create({ schema, incremental: { [key]: 5 } as never })).toThrow(
        new TypeError('Unknown incremental option: ' + key + '.'),
      );
    }
  }
});
