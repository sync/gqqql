import { createFetchHandler } from '@gqqql/runtime/fetch';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
// @ref LLP 0016#verification-and-completion
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { expect, test, vi } from 'vitest';
import { createRunner } from '../runner';

const endpoint = 'https://example.test/graphql';
const modern = 'application/graphql-response+json';
const legacy = 'application/json';
const schema = buildTestSchema(`
  scalar Tag
  type Query {
    greeting: String!
    echo(text: String!): String!
    tag(input: Tag!): Tag!
    broken: String
    fatal: String!
  }
  type Mutation { change: String! }
  type Subscription { greeting: String! }
`);

function post(body: unknown, accept?: string) {
  const headers = new Headers({ 'Content-Type': legacy });
  if (accept !== undefined) headers.set('Accept', accept);
  return new Request(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
}

function get(params: Record<string, string>) {
  return new Request(endpoint + '?' + new URLSearchParams(params), {
    headers: { 'GraphQL-Require-Preflight': '1' },
  });
}

function expectContentType(response: Response, type: string) {
  expect(response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()).toBe(type);
}

test('GET decodes URL parameters and selects the named operation (HTTP §4.3)', async () => {
  const run = createFetchHandler(
    createRunner({
      schema,
      root: { greeting: 'Hello' },
      resolvers: { 'Query.echo': (_parent, args) => args.text },
    }),
  );
  const response = await run(
    get({
      query: 'mutation Write { change } query Echo($text: String!) { echo(text: $text) }',
      operationName: 'Echo',
      variables: JSON.stringify({ text: 'Zoë + 李 & friends' }),
      extensions: JSON.stringify({ ignored: true }),
    }),
  );
  expect(response.status).toBe(200);
  expectContentType(response, modern);
  expect(await response.json()).toEqual({ data: { echo: 'Zoë + 李 & friends' } });
});

test.each([
  { variables: { show: false }, includes: false, skip: false },
  { variables: { show: true }, includes: true, skip: true },
  { variables: {}, includes: true, skip: true },
])(
  'collects fields and fragments using coerced directive variables ($variables)',
  async ({ variables, includes, skip }) => {
    const greeting = vi.fn(() => 'Hello');
    const run = createFetchHandler(
      createRunner({ schema, resolvers: { 'Query.greeting': greeting } }),
    );
    const response = await run(
      post(
        {
          query: `
      query Selection($show: Boolean = true) {
        field: greeting @include(if: $show)
        ... on Query @include(if: $show) { inline: greeting }
        ...Spread @include(if: $show)
        control: greeting @skip(if: $show)
        literal: greeting @include(if: true) @skip(if: false)
      }
      fragment Spread on Query { spread: greeting }
    `,
          variables,
        },
        modern,
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        ...(includes && { field: 'Hello', inline: 'Hello', spread: 'Hello' }),
        ...(!skip && { control: 'Hello' }),
        literal: 'Hello',
      },
    });
    expect(greeting).toHaveBeenCalledTimes(1 + (includes ? 3 : 0) + (skip ? 0 : 1));
  },
);

test('runs nothing when a null reaches a directive condition', async () => {
  const greeting = vi.fn(() => 'Hello');
  const { result } = await createRunner({ schema, resolvers: { 'Query.greeting': greeting } }).run({
    query: 'query ($show: Boolean = true) { greeting hidden: greeting @skip(if: $show) }',
    variables: { show: null },
  });
  expect(result).toEqual({
    data: null,
    errors: [{ message: 'Expected a non-null input value.', extensions: { inputPath: ['if'] } }],
  });
  expect(greeting).not.toHaveBeenCalled();
});

test('GET treats empty optional parameters as omitted (HTTP §4.1)', async () => {
  const run = createFetchHandler(createRunner({ schema, root: { greeting: 'Hello' } }));
  const response = await run(
    get({ query: '{ greeting }', operationName: '', variables: '', extensions: '' }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: { greeting: 'Hello' } });
});

test.each([
  ['variables', '[]'],
  ['extensions', 'false'],
])('GET rejects malformed %s URL parameter (HTTP §4.3)', async (name, value) => {
  const run = createFetchHandler(createRunner({ schema, root: { greeting: 'Hello' } }));
  const response = await run(get({ query: '{ greeting }', [name]: value }));
  expect(response.status).toBe(422);
  expectContentType(response, modern);
  expect(await response.json()).not.toHaveProperty('data');
});

test('POST accepts UTF-8 JSON, optional nulls and unknown members (HTTP §4.4.1)', async () => {
  const run = createFetchHandler(
    createRunner({
      schema,
      resolvers: { 'Mutation.change': () => 'Changé' },
    }),
  );
  const response = await run(
    post({
      query: 'mutation { change }',
      operationName: null,
      variables: null,
      extensions: null,
      reserved: [false],
    }),
  );
  expect(response.status).toBe(200);
  expectContentType(response, modern);
  expect(await response.json()).toEqual({ data: { change: 'Changé' } });
});

test('GET rejects the selected mutation before execution (HTTP §4.3)', async () => {
  const change = vi.fn(() => 'changed');
  const run = createFetchHandler(
    createRunner({ schema, resolvers: { 'Mutation.change': change } }),
  );
  const response = await run(
    get({
      query: 'query Read { greeting } mutation Write { change }',
      operationName: 'Write',
    }),
  );
  expect(response.status).toBe(405);
  expect(response.headers.get('Allow')?.split(/\s*,\s*/)).toContain('POST');
  expect(change).not.toHaveBeenCalled();
});

test('unsupported methods provide Allow (HTTP §5.4)', async () => {
  const run = createFetchHandler(createRunner({ schema }));
  const response = await run(new Request(endpoint, { method: 'PUT' }));
  expect(response.status).toBe(405);
  expect(response.headers.get('Allow')?.split(/\s*,\s*/)).toEqual(
    expect.arrayContaining(['GET', 'POST']),
  );
});

test.each([
  ['missing Content-Type', undefined],
  ['unsupported Content-Type', 'text/plain'],
])('POST rejects %s (HTTP §4.4)', async (_label, contentType) => {
  const body = new TextEncoder().encode(JSON.stringify({ query: '{ greeting }' }));
  const headers = contentType === undefined ? undefined : { 'Content-Type': contentType };
  const response = await createFetchHandler(createRunner({ schema }))(
    new Request(endpoint, { method: 'POST', body, headers }),
  );
  expect(response.status).toBe(415);
});

test.each([
  [undefined, modern],
  [legacy, legacy],
  ['application/*', modern],
  ['*/*', modern],
  [`${modern};q=0, */*;q=0.5`, legacy],
  [`${legacy};q=0.4, ${modern};q=0.8`, modern],
  [`${modern};q=0.4, ${legacy};q=0.8`, legacy],
])('negotiates Accept %s as %s (HTTP §5.1)', async (accept, contentType) => {
  const run = createFetchHandler(createRunner({ schema, root: { greeting: 'Hi' } }));
  const response = await run(post({ query: '{ greeting }' }, accept));
  expect(response.status).toBe(200);
  expectContentType(response, contentType);
  expect(await response.json()).toEqual({ data: { greeting: 'Hi' } });
});

test.each(['text/plain', `${modern};q=0, ${legacy};q=0`])(
  'returns 406 before execution for unacceptable Accept %s (HTTP §5.1)',
  async accept => {
    const greeting = vi.fn(() => 'Hi');
    const run = createFetchHandler(
      createRunner({ schema, resolvers: { 'Query.greeting': greeting } }),
    );
    expect((await run(post({ query: '{ greeting }' }, accept))).status).toBe(406);
    expect(greeting).not.toHaveBeenCalled();
  },
);

test('unparsable JSON gets 400 (HTTP §5.4.1)', async () => {
  const request = new Request(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': legacy },
    body: '{"query":',
  });
  expect((await createFetchHandler(createRunner({ schema }))(request)).status).toBe(400);
});

test.each([
  ['a missing query', { qeury: '{ greeting }' }, 422],
  ['a non-string query', { query: 42 }, 422],
  ['a non-object body', [{ query: '{ greeting }' }], 422],
  ['a non-string operation name', { query: '{ greeting }', operationName: true }, 422],
  ['an array of variables', { query: '{ greeting }', variables: [] }, 422],
  ['non-object extensions', { query: '{ greeting }', extensions: 'bad' }, 422],
  ['a document syntax error', { query: '{' }, 400],
  ['a validation error', { query: '{ greeting unknown }' }, 422],
  ['an ambiguous operation', { query: 'query A { greeting } query B { greeting }' }, 422],
  ['an unknown operation', { query: 'query A { greeting }', operationName: 'B' }, 422],
  [
    'a variable coercion error',
    { query: 'query($text: String!) { greeting echo(text: $text) }', variables: { text: 7 } },
    422,
  ],
] as const)('returns a request error for %s (HTTP §5.4.1)', async (_label, body, status) => {
  const greeting = vi.fn(() => 'Hi');
  const run = createFetchHandler(
    createRunner({ schema, resolvers: { 'Query.greeting': greeting } }),
  );
  for (const accept of [modern, legacy]) {
    const response = await run(post(body, accept));
    expect(response.status).toBe(status);
    expectContentType(response, modern);
    const result = await response.json();
    expect(result).not.toHaveProperty('data');
    expect(result.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.any(String) })]),
    );
  }
  expect(greeting).not.toHaveBeenCalled();
});

test.each([
  ['{ greeting broken }', { greeting: 'Hi', broken: null }, 'broken'],
  ['{ greeting fatal }', null, 'fatal'],
] as const)(
  'returns 294 with data and execution errors for %s (HTTP §5.4)',
  async (query, data, field) => {
    const fail = () => {
      throw new Error('resolver failed');
    };
    const run = createFetchHandler(
      createRunner({
        schema,
        root: { greeting: 'Hi' },
        resolvers: { 'Query.broken': fail, 'Query.fatal': fail },
      }),
    );
    for (const accept of [modern, legacy]) {
      const response = await run(post({ query }, accept));
      expect(response.status).toBe(294);
      expectContentType(response, accept);
      expect(await response.json()).toMatchObject({
        data,
        errors: [{ message: 'Internal server error.', path: [field] }],
      });
    }
  },
);

test('reuses the document with fresh request context and scalar values', async () => {
  const context = vi.fn(async (request: Request) => request.headers.get('X-Prefix'));
  const onPhase = vi.fn<(phase: string, durationMs: number) => void>();
  const run = createFetchHandler(
    createRunner<string | null, Request>({
      schema,
      createContext: ({ metadata }) => context(metadata),
      onPhase,
      scalars: new Map([
        [
          'Tag',
          {
            coerceInput: (value: unknown) => String(value).toLowerCase(),
            coerceResult: (value: unknown) => '[' + String(value) + ']',
          },
        ],
      ]),
      resolvers: { 'Query.tag': (_parent, args, prefix) => `${prefix}:${args.input}` },
    }),
  );

  for (const [prefix, value] of [
    ['one', 'FIRST'],
    ['two', 'SECOND'],
  ]) {
    const request = post({
      query: 'query($input: Tag!) { tag(input: $input) }',
      variables: { input: value },
    });
    request.headers.set('X-Prefix', prefix);
    const response = await run(request, request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { tag: `[${prefix}:${value.toLowerCase()}]` } });
    expect(context).toHaveBeenLastCalledWith(request);
  }
  expect(context).toHaveBeenCalledTimes(2);
  expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual(
    expect.arrayContaining([
      'parse',
      'validate',
      'plan',
      'execute',
      expect.stringMatching(/^seriali[sz]e$/),
    ]),
  );
  for (const [, durationMs] of onPhase.mock.calls) {
    expect(Number.isFinite(durationMs)).toBe(true);
    expect(durationMs).toBeGreaterThanOrEqual(0);
  }
});

test('reports selection once after validation and before context on warm, decoded and SSE requests', async () => {
  const phases: unknown[] = [];
  const runner = createRunner({
    schema,
    createContext() {
      phases.push('context');
    },
    root: { greeting: 'Hello' },
    onPhase(phase) {
      phases.push(phase);
    },
    onOperation(operation) {
      phases.push(operation);
    },
    subscribeResolvers: {
      'Subscription.greeting': async function* () {
        yield { greeting: 'Hello' };
        yield { greeting: 'Again' };
      },
    },
  });
  const runFetch = createFetchHandler(runner);
  const body = { query: 'query Hello { greeting }' };
  const selected = { name: 'Hello', kind: 'query' };
  for (let i = 0; i < 6; i++) {
    expect((await runner.run(body)).result).toEqual({
      data: { greeting: 'Hello' },
    });
    expect(phases.splice(0)).toEqual(['parse', 'validate', 'plan', selected, 'context', 'execute']);
  }
  await runner.run({ query: '{ unknown }' });
  expect(phases.splice(0)).toEqual(['parse', 'validate']);
  for (const [request, operation] of [
    [post(body), selected],
    [
      post({ query: 'subscription { greeting }' }, 'text/event-stream'),
      { name: null, kind: 'subscription' },
    ],
  ] as const) {
    const response = await runFetch(request);
    const text = await response.text();
    expect(text).toContain('Hello');
    if (operation.kind === 'subscription') expect(text).toContain('Again');
    expect(phases.splice(0)).toEqual([
      'parse',
      'validate',
      'plan',
      operation,
      'context',
      'execute',
      'serialize',
    ]);
  }
});

test('an operation observer failure stops before context and variable coercion', async () => {
  const cause = new Error('private host failure');
  const context = vi.fn();
  const formatResult = vi.fn();
  const coerceInput = vi.fn();
  const runner = createRunner({
    schema,
    createContext: context,
    formatResult,
    scalars: new Map([['Tag', { coerceInput }]]),
    onOperation() {
      throw cause;
    },
  });
  const runFetch = createFetchHandler(runner);
  const body = {
    query: 'query Tag($input: Tag!) { tag(input: $input) }',
    variables: { input: 'x' },
  };
  await expect(runner.run(body)).rejects.toBe(cause);
  const response = await runFetch(post(body));
  expect(response.status).toBe(500);
  expect(await response.text()).toBe('Unable to produce a GraphQL response.');
  expect(context).not.toHaveBeenCalled();
  expect(coerceInput).not.toHaveBeenCalled();
  expect(formatResult).not.toHaveBeenCalled();
});

test('HEAD describes a GET response without a body and cannot execute a mutation', async () => {
  const change = vi.fn(() => 'changed');
  const run = createFetchHandler(
    createRunner({
      schema,
      root: { greeting: 'Hi' },
      resolvers: { 'Mutation.change': change },
    }),
  );
  const read = await run(new Request(get({ query: '{ greeting }' }), { method: 'HEAD' }));
  expect(read.status).toBe(200);
  expectContentType(read, modern);
  expect(read.body).toBeNull();
  const write = await run(new Request(get({ query: 'mutation { change }' }), { method: 'HEAD' }));
  expect(write.status).toBe(405);
  expect(write.headers.get('Allow')).toBe('POST');
  expect(write.body).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

test('GET treats the literal operationName=null as an operation name', async () => {
  const response = await createFetchHandler(createRunner({ schema, root: { greeting: 'Hi' } }))(
    get({
      query: 'query A { a: greeting } query null { b: greeting }',
      operationName: 'null',
    }),
  );
  expect(await response.json()).toEqual({ data: { b: 'Hi' } });
});

test('separates malformed UTF-8 from an unsupported declared encoding', async () => {
  const run = createFetchHandler(createRunner({ schema }));
  const unsupported = new Request(endpoint, {
    method: 'POST',
    body: '{"query":"{ greeting }"}',
    headers: { 'Content-Type': 'application/json; charset=ISO-8859-1' },
  });
  const malformed = new Request(endpoint, {
    method: 'POST',
    body: Uint8Array.of(0xc3, 0x28),
    headers: { 'Content-Type': 'application/json; charset="UTF-8"' },
  });
  expect((await run(unsupported)).status).toBe(415);
  expect((await run(malformed)).status).toBe(400);
});

test('assumes UTF-8 when other content-type parameters are present (HTTP §3.1)', async () => {
  const run = createFetchHandler(createRunner({ schema, root: { greeting: 'Zoë' } }));
  const response = await run(
    new Request(endpoint, {
      method: 'POST',
      body: '{"query":"{ greeting }"}',
      headers: { 'Content-Type': 'application/json; profile="a;b"' },
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: { greeting: 'Zoë' } });
});

test('applies more specific Accept weights even when a wildcard would accept the same type', async () => {
  const run = createFetchHandler(createRunner({ schema, root: { greeting: 'Hi' } }));
  const response = await run(
    post({ query: '{ greeting }' }, `${modern}; charset="UTF-8"; q=0, application/*;q=1`),
  );
  expectContentType(response, legacy);
  expect(response.headers.get('Vary')).toBe('Accept');
});

test('returns a non-GraphQL 500 when no well-formed response can be produced (HTTP §5.4)', async () => {
  const run = createFetchHandler(
    createRunner({
      schema,
      formatResult: () => {
        throw new Error('broken formatter');
      },
    }),
  );
  const response = await run(post({ query: '{ greeting }' }, modern));
  expect(response.status).toBe(500);
  expectContentType(response, 'text/plain');
  expect(await response.text()).toBe('Unable to produce a GraphQL response.');
});

test('scopes shared parse caches to their feature profiles', async () => {
  const augmented = withIncrementalDirectives(schema);
  const parseCache = new Map();
  const options = { schema, root: { greeting: 'Hi' }, parseCache };
  const query = '{ greeting @stream }';
  const disabled = await createFetchHandler(createRunner(options))(post({ query }));
  expect(disabled.status).toBe(422);
  expect(await disabled.text()).toContain('Unknown directive');
  const incremental = createFetchHandler(createRunner({ ...options, schema: augmented }));
  const rejected = await incremental(post({ query }));
  expect(rejected.status).toBe(422);
  expect(await rejected.text()).toContain('@stream requires a list field');
  expect(parseCache.size).toBe(2);
});

test('default JSON replies have independent Fetch headers', async () => {
  const run = createFetchHandler(createRunner({ schema, root: { greeting: 'Hello' } }));
  const params = { query: '{ greeting }' };
  const first = await run(get(params));
  first.headers.set('cache-control', 'public');
  const second = await run(get(params));
  expect(second.headers.get('cache-control')).toBe('no-store');
  expect(await second.text()).toBe('{"data":{"greeting":"Hello"}}');
});

test('forwards plain resolvers to the native executor', async () => {
  const resolver = vi.fn((_parent, args) => args.text);
  const run = createFetchHandler(
    createRunner({ schema, plainResolvers: { 'Query.echo': resolver } }),
  );
  const response = await run(get({ query: '{ echo(text: "hello") }' }));
  expect(await response.json()).toEqual({ data: { echo: 'hello' } });
  expect(resolver).toHaveBeenCalledExactlyOnceWith(undefined, { text: 'hello' }, undefined);
});

test('decodes a bounded single Fetch chunk within its byte view', async () => {
  const json = new TextEncoder().encode(JSON.stringify({ query: '{ echo(text: "Olá 🚀") }' }));
  const backing = new Uint8Array(json.length + 4).fill(0xff);
  backing.set(json, 2);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(backing.subarray(2, 2 + json.length));
      controller.close();
    },
  });
  const run = createFetchHandler(
    createRunner({ schema, resolvers: { 'Query.echo': (_parent, args) => args.text } }),
  );
  const request = new Request(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': legacy },
    body,
    duplex: 'half',
  } as RequestInit);
  const response = await run(request);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: { echo: 'Olá 🚀' } });
});

test('uses the JSON fallback only for single results with a mixed SSE offer', async () => {
  const run = createFetchHandler(
    createRunner({
      schema,
      root: { greeting: 'Hello' },
      subscribeResolvers: {
        'Subscription.greeting': async function* () {
          yield { greeting: 'Hi' };
        },
      },
    }),
  );
  const accept = 'text/event-stream, application/json;q=0.5';
  const query = await run(post({ query: '{ greeting }' }, accept));
  expectContentType(query, legacy);
  expect(await query.json()).toEqual({ data: { greeting: 'Hello' } });
  const subscription = await run(post({ query: 'subscription { greeting }' }, accept));
  expectContentType(subscription, 'text/event-stream');
  expect(await subscription.text()).toContain('"greeting":"Hi"');
});

test('respects JSON quality exclusions when a preferred stream falls back on a request error', async () => {
  const run = createFetchHandler(createRunner({ schema }));
  for (const [quality, expected] of [
    ['0.1', legacy],
    ['0', modern],
  ]) {
    const response = await run(
      post({ query: '{ unknown }' }, `text/event-stream, ${legacy};q=0.8, ${modern};q=${quality}`),
    );
    expect(response.status).toBe(422);
    expectContentType(response, expected);
  }
});

test.each(['{ fatal }', '{ broken }', '{ broken fatal }'])(
  'returns a plain 500 for unreadable errors in %s',
  async query => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const cause of [
      {
        get message(): never {
          throw new Error('getter failed');
        },
      },
      new (class extends Error {
        get extensions(): never {
          throw new Error('getter failed');
        }
      })(),
      Object.assign(new Error('failure'), {
        extensions: {
          get code(): never {
            throw new Error('getter failed');
          },
        },
      }),
      proxy,
    ]) {
      const run = createFetchHandler(
        createRunner({
          schema,
          resolvers: {
            'Query.broken': () => Promise.reject(cause),
            'Query.fatal': () => {
              throw cause;
            },
          },
        }),
      );
      const response = await run(post({ query }));
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('Unable to produce a GraphQL response.');
    }
  },
);

test('keeps siblings when a nullable list item rejects with an unreadable cause', async () => {
  const cause = {
    get message(): never {
      throw new Error('getter failed');
    },
  };
  const run = createFetchHandler(
    createRunner({
      schema: buildTestSchema('type Query { items: [Int] sibling: Int }'),
      root: { sibling: 2 },
      resolvers: { 'Query.items': () => [1, Promise.reject(cause), 3] },
    }),
  );
  const response = await run(post({ query: '{ items sibling }' }));
  expect(response.status).toBe(294);
  expect(await response.json()).toEqual({
    data: { items: [1, null, 3], sibling: 2 },
    errors: [
      {
        message: 'Internal server error.',
        path: ['items', 1],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ],
  });
});

test('cancels pending work and stops serial mutations when a queued field failure cannot be inspected', async () => {
  const pending = deferredPromise<object>();
  const child = vi.fn(() => 1);
  const next = vi.fn(() => 2);
  let signal!: AbortSignal;
  const run = createFetchHandler(
    createRunner({
      schema: buildTestSchema(`
      type Query { unused: Int }
      type Mutation { first: Parent next: Int }
      type Parent { slow: Child bad: Int }
      type Child { value: Int }
    `),
      resolvers: {
        'Mutation.first': async () => ({}),
        'Parent.slow': (_parent, _args, _context, field) => {
          signal = field.signal;
          return pending.promise;
        },
        'Parent.bad': () => {
          throw {
            get message(): never {
              throw new Error('getter failed');
            },
          };
        },
        'Child.value': child,
        'Mutation.next': next,
      },
    }),
  );
  const response = await run(post({ query: 'mutation { first { slow { value } bad } next }' }));
  expect(response.status).toBe(500);
  expect(signal.aborted).toBe(true);
  pending.resolve({});
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(child).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});

test.each([
  [[], 'object'],
  [{}, 'query'],
  [{ query: '{}', operationName: 3 }, 'operationName'],
  [{ query: '{}', extensions: 'secret' }, 'extensions'],
  [{ query: '{}', variables: [] }, 'variables'],
] as const)('names the invalid request parameter %#', async (body, name) => {
  const response = await createFetchHandler(createRunner({ schema }))(post(body));
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({
    errors: [{ message: expect.stringContaining(name) }],
  });
});

test('names the required preflight header', async () => {
  const run = createFetchHandler(createRunner({ schema }), {
    http: { preflightHeader: 'X-Check' },
  });
  expect(await (await run(new Request(endpoint))).text()).toContain('X-Check');
});
