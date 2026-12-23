import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import type { IncrementalPayload, SubsequentIncrementalPayload } from '../response';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { validate } from '@gqqql/validation';
import { expect, it, vi } from 'vitest';
import { ExecutionDeadline, operationDeadline } from '../deadline';
import { IncrementalDelivery } from '../incremental';
import {
  createLoader,
  execute,
  executeIncrementally,
  fieldFailure,
  type IncrementalExecutionResult,
} from '../index';

const ordinarySchema = buildTestSchema(`
  type Query { viewer: Person, loose: [Int], strict: [Int!], health: String }
  type Person { name: String, bio: String, years: Int, required: Int!, friends: [Person!] }
  type Mutation { update: Person, audit: String }
  type Subscription { changes: Person }
`);

const schema = withIncrementalDirectives(ordinarySchema);

function stream(result: IncrementalExecutionResult): AsyncIterableIterator<IncrementalPayload> {
  if (!('next' in result))
    throw new Error('Expected more than one payload: ' + JSON.stringify(result));
  return result;
}

async function payloads(result: IncrementalExecutionResult): Promise<IncrementalPayload[]> {
  const values: IncrementalPayload[] = [];
  for await (const value of stream(result)) values.push(value);
  return values;
}

it('reuses field arguments for detached stream items', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema(`
    scalar Filter
    type Query { items(filter: Filter!): [Int!]! }
  `),
  );
  const coerceLiteral = vi.fn((_value, variables) => variables.id);
  const resolve = vi.fn((_source, args) => [args.filter, 2, 3]);
  const result = await executeIncrementally({
    schema,
    document: parse('query($id: Int!) { items(filter: { id: $id }) @stream(initialCount: 1) }'),
    variables: { id: 1 },
    scalars: new Map([['Filter', { coerceLiteral }]]),
    resolvers: { 'Query.items': resolve },
  });
  const [initial, second] = await payloads(result);
  expect(initial).toMatchObject({ data: { items: [1] } });
  expect(second).toMatchObject({
    incremental: [{ items: [2, 3], subPath: [1] }],
    completed: [{ id: '0' }],
    hasNext: false,
  });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(coerceLiteral).toHaveBeenCalledTimes(1);
});

it('completes mixed leaf columns inside a deferred payload with absolute error paths', async () => {
  const method = vi.fn(function (this: { years: number }) {
    return this.years;
  });
  const friends = Array.from({ length: 8 }, (_, index) => ({
    years: index,
    required: index === 2 ? 'bad' : index === 1 ? Promise.resolve(index) : index,
    get name() {
      return index === 5 ? method : 'friend';
    },
  }));
  const result = await executeIncrementally({
    schema,
    document: parse('{ viewer { name ... @defer { friends { required name } } } }'),
    root: { viewer: { name: 'viewer', friends } },
  });
  const delivered = await payloads(result);
  expect(delivered[0]).toMatchObject({
    data: { viewer: { name: 'viewer' } },
    pending: [{ path: ['viewer'] }],
  });
  expect(delivered[1]).toMatchObject({
    incremental: [
      { data: { friends: null }, errors: [{ path: ['viewer', 'friends', 2, 'required'] }] },
    ],
  });
  expect(method).not.toHaveBeenCalled();
});

it('gates directive definitions and validates labels, positions and operation restrictions', () => {
  const check = (source: string) => validate(schema, parse(source)).map(error => error.message);
  const document = parse(
    '{ viewer { ... @defer(label: "Bio") { bio } friends @stream(initialCount: 1) { name } } }',
  );
  expect(validate(ordinarySchema, document).map(error => error.message)).toEqual([
    'Unknown directive @defer.',
    'Unknown directive @stream.',
  ]);
  expect(validate(schema, document)).toHaveLength(0);
  expect(ordinarySchema.directives.has('stream')).toBe(false);
  expect(schema.directives.get('stream')?.argumentMap.has('initialCount')).toBe(true);
  expect(check('query($label: String) { viewer { ... @defer(label: $label) { bio } } }')).toContain(
    'An incremental directive label must be a string literal.',
  );
  expect(check('{ loose @stream(label: "x") ... @defer(label: "x") { health } }')).toContain(
    'Incremental directive labels must be unique.',
  );
  expect(check('{ health @stream }')).toContain('Directive @stream requires a list field.');
  expect(
    check('mutation { ...Root @defer } fragment Root on Mutation { update { name } }'),
  ).toContain('Directive @defer cannot be used on a mutation or subscription root selection.');
  expect(check('subscription { changes { ... @defer { bio } } }')).toContain(
    'Directive @defer must be disabled in a subscription.',
  );
  expect(check('subscription { changes { ... @defer(if: false) { bio } } }')).toEqual([]);
});

it('announces nested groups once across sibling list positions in stage order', async () => {
  const friends = Array.from({ length: 64 }, (_, years) => ({
    years,
    name: String(years),
    bio: 'bio',
  }));
  const document = parse('{ viewer { friends { name ... @defer { bio ... @defer { years } } } } }');
  const [initial, ...rest] = await payloads(
    await executeIncrementally({ schema, document, root: { viewer: { friends } } }),
  );
  expect(initial.pending).toEqual(
    friends.map((_, i) => ({ id: String(i), path: ['viewer', 'friends', i] })),
  );
  expect(rest).toHaveLength(2);
  expect(rest[0]).toEqual({
    pending: friends.map((_, i) => ({
      id: String(friends.length + i),
      path: ['viewer', 'friends', i],
    })),
    incremental: friends.map((_, i) => ({ id: String(i), data: { bio: 'bio' } })),
    completed: friends.map((_, i) => ({ id: String(i) })),
    hasNext: true,
  });
  expect(rest[1]).toEqual({
    incremental: friends.map((_, i) => ({ id: String(friends.length + i), data: { years: i } })),
    completed: friends.map((_, i) => ({ id: String(friends.length + i) })),
    hasNext: false,
  });
});

it('publishes nested groups and separate stream items on demand with absolute patch paths', async () => {
  const events: string[] = [];
  const friends = function* () {
    for (const name of ['first', 'next', 'last']) {
      events.push('read ' + name);
      yield { name, bio: name + ' bio' };
    }
    events.push('end');
  };
  const bio = vi.fn((person: unknown) => (person as { bio: string }).bio);
  const document = parse(`
    {
      viewer {
        name
        ... @defer(label: "Bio") { bio ... @defer(label: "Years") { years } }
        friends @stream(initialCount: 1, label: "Friends") {
          name ... @defer(label: "FriendBio") { bio }
        }
      }
    }
  `);
  const output = stream(
    await executeIncrementally({
      schema,
      document,
      root: {
        viewer: {
          name: 'Ada',
          bio: 'Root bio',
          years: 12,
          friends: { [Symbol.iterator]: friends },
        },
      },
      resolvers: { 'Person.bio': bio },
    }),
  );
  expect(bio).not.toHaveBeenCalled();
  const first = (await output.next()).value;
  expect(first).toMatchObject({
    data: { viewer: { name: 'Ada', friends: [{ name: 'first' }] } },
    pending: [
      { id: '0', label: 'Bio', path: ['viewer'] },
      { id: '1', label: 'Friends', path: ['viewer', 'friends'] },
      { id: '2', label: 'FriendBio', path: ['viewer', 'friends', 0] },
    ],
    hasNext: true,
  });
  expect(events).toEqual(['read first']);
  expect(bio).not.toHaveBeenCalled();
  const rest = (await payloads(output)).map(value => value as SubsequentIncrementalPayload);
  expect(rest.flatMap(value => value.pending ?? [])).toEqual([
    { id: '3', label: 'Years', path: ['viewer'] },
    { id: '4', label: 'FriendBio', path: ['viewer', 'friends', 1] },
    { id: '5', label: 'FriendBio', path: ['viewer', 'friends', 2] },
  ]);
  expect(rest.flatMap(value => value.incremental ?? [])).toEqual([
    { id: '0', data: { bio: 'Root bio' } },
    { id: '1', subPath: [1], items: [{ name: 'next' }, { name: 'last' }] },
    { id: '2', data: { bio: 'first bio' } },
    { id: '3', data: { years: 12 } },
    { id: '4', data: { bio: 'next bio' } },
    { id: '5', data: { bio: 'last bio' } },
  ]);
  expect(rest.at(-1)?.hasNext).toBe(false);
  expect(rest.flatMap(value => (value.completed ?? []).map(entry => entry.id)).sort()).toEqual([
    '0',
    '1',
    '2',
    '3',
    '4',
    '5',
  ]);
  expect(events).toEqual(['read first', 'read next', 'read last', 'end']);
  expect(first.data.viewer.friends).toEqual([{ name: 'first' }]);
});

it('keeps streamed selection reuse local to each request and its variables', async () => {
  const document = parse(`
    query Stream($deferred: Boolean!) {
      viewer { friends @stream { name ... @defer(if: $deferred) { bio } } }
    }
  `);
  const friends = [
    { name: 'Ada', bio: 'first' },
    { name: 'Sam', bio: 'second' },
  ];
  const root = { viewer: { friends } };
  const run = async (deferred: boolean) =>
    payloads(
      await executeIncrementally({
        schema,
        document,
        root,
        variables: { deferred },
      }),
    );
  const [deferred, inline] = await Promise.all([run(true), run(false)]);
  const patches = (results: readonly IncrementalPayload[]) =>
    results.flatMap(result => result.incremental ?? []);
  expect(patches(deferred).flatMap(patch => patch.items ?? [])).toEqual([
    { name: 'Ada' },
    { name: 'Sam' },
  ]);
  expect(patches(deferred).flatMap(patch => (patch.data ? [patch.data] : []))).toEqual([
    { bio: 'first' },
    { bio: 'second' },
  ]);
  expect(patches(inline).flatMap(patch => patch.items ?? [])).toEqual(friends);
  expect(patches(inline).flatMap(patch => (patch.data ? [patch.data] : []))).toEqual([]);
});

it('resolves overlapping groups once and honors include, skip and if', async () => {
  const root = { viewer: { name: 'Ada', bio: 'A' }, loose: [1, 2], health: 'healthy' };
  const resolve = vi.fn(() => root.viewer);
  const result = await executeIncrementally({
    schema,
    root,
    variables: { enabled: false },
    resolvers: { 'Query.viewer': resolve },
    document: parse(`
      query($enabled: Boolean!) {
        ... @defer { viewer { bio } }
        viewer { name }
        ... @defer @skip(if: true) { health }
        loose @stream(if: $enabled)
      }
    `),
  });
  expect(await payloads(result)).toEqual([
    {
      data: { viewer: { name: 'Ada' }, loose: [1, 2] },
      pending: [{ id: '0', path: [] }],
      hasNext: true,
    },
    {
      incremental: [{ id: '0', subPath: ['viewer'], data: { bio: 'A' } }],
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(
    execute({
      schema: ordinarySchema,
      root,
      validate: true,
      document: parse('{ loose @stream }'),
    }),
  ).toEqual({ errors: [{ message: 'Unknown directive @stream.' }] });
  expect(
    await executeIncrementally({
      schema,
      root,
      document: parse('{ loose @stream(initialCount: 2) }'),
    }),
  ).toEqual({ data: { loose: [1, 2] } });
});

// @ref LLP 0009#executor
it('preserves stream suppression when preparing merged list fields', async () => {
  const document = parse('{ loose @stream(initialCount: 1) loose }');
  for (const value of [1, 2, 3, 4]) {
    const root = { loose: [value, value + 1] };
    expect(await executeIncrementally({ schema, document, root })).toEqual({ data: root });
  }
});

it('reuses static overlaps and keeps variable-dependent partitions per request', async () => {
  const document = parse('{ viewer { name ... @defer { name bio } } }');
  for (const name of ['Ada', 'Sam']) {
    const result = await executeIncrementally({
      schema,
      document,
      root: { viewer: { name, bio: 'Bio' } },
    });
    expect(await payloads(result)).toEqual([
      { data: { viewer: { name } }, pending: [{ id: '0', path: ['viewer'] }], hasNext: true },
      {
        incremental: [{ id: '0', data: { bio: 'Bio' } }],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ]);
  }

  const dynamic = parse(`query($merge: Boolean!) {
    viewer { name ... @defer { name @include(if: $merge) bio } }
  }`);
  const request = { schema, document: dynamic, root: { viewer: { name: 'Ada', bio: 'Bio' } } };
  for (const merge of [true, false]) {
    const staged = await payloads(await executeIncrementally({ ...request, variables: { merge } }));
    expect(staged[0]).toMatchObject({ data: { viewer: { name: 'Ada' } }, hasNext: true });
    expect(staged[1].incremental).toEqual([{ id: '0', data: { bio: 'Bio' } }]);
  }
});

it('puts nullable item errors on patches and non-null failures on completion', async () => {
  const request = {
    schema,
    document: parse('{ loose @stream(initialCount: 1) strict @stream(initialCount: 1) }'),
    root: { loose: [1, fieldFailure('bad loose'), 3], strict: [4, fieldFailure('bad strict'), 6] },
  };
  const values = await payloads(await executeIncrementally(request));
  expect(values[0]).toEqual({
    data: { loose: [1], strict: [4] },
    pending: [
      { id: '0', path: ['loose'] },
      { id: '1', path: ['strict'] },
    ],
    hasNext: true,
  });
  expect(values.slice(1)).toEqual([
    {
      incremental: [
        {
          id: '0',
          subPath: [1],
          items: [null, 3],
          errors: [
            { message: 'bad loose', path: ['loose', 1], extensions: { coordinate: 'Query.loose' } },
          ],
        },
      ],
      completed: [
        { id: '0' },
        {
          id: '1',
          errors: [
            {
              message: 'bad strict',
              path: ['strict', 1],
              extensions: { coordinate: 'Query.strict' },
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);
});

it('discards deferred groups and closes a stream under a nulled object', async () => {
  const cursor = vi.fn(async () => ({ done: true, value: undefined }));
  const bio = vi.fn();
  const result = await executeIncrementally({
    schema,
    document: parse('{ viewer { friends @stream { name } ... @defer { bio } required } health }'),
    root: {
      viewer: {
        required: null,
        friends: { [Symbol.asyncIterator]: () => ({ next: vi.fn(), return: cursor }) },
      },
      health: 'ok',
    },
    resolvers: { 'Person.bio': bio },
  });
  expect(result).toMatchObject({
    data: { viewer: null, health: 'ok' },
    errors: [{ path: ['viewer', 'required'] }],
  });
  expect(cursor).toHaveBeenCalledTimes(1);
  expect(bio).not.toHaveBeenCalled();
});

it.each(['abort', 'return'])(
  'releases queued reads and retained resolver signals on %s',
  async stop => {
    const controller = new AbortController();
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const started = deferredPromise<void>();
    const blocked = deferredPromise<IteratorResult<number>>();
    const close = vi.fn(async () => ({ done: true, value: undefined }));
    let readSignal!: () => AbortSignal;
    const next = vi.fn(() => {
      started.resolve();
      return blocked.promise;
    });
    const output = stream(
      await executeIncrementally({
        schema,
        document: parse('{ strict @stream }'),
        signal: controller.signal,
        resolvers: {
          'Query.strict': (_parent, _args, _ctx, field) => {
            readSignal = () => field.signal;
            if (stop === 'return') expect(readSignal().aborted).toBe(false);
            return { [Symbol.asyncIterator]: () => ({ next, return: close }) };
          },
        },
      }),
    );
    expect(next).not.toHaveBeenCalled();
    expect((await output.next()).value).toMatchObject({ data: { strict: [] }, hasNext: true });
    expect(next).not.toHaveBeenCalled();
    const payload = output.next();
    const queued = output.next();
    await started.promise;
    if (stop === 'abort') controller.abort('gone');
    else expect(await output.return!()).toEqual({ done: true, value: undefined });
    expect(await Promise.race([payload, 'pending'])).toEqual({ done: true, value: undefined });
    expect(await queued).toEqual({ done: true, value: undefined });
    expect(next).toHaveBeenCalledOnce();
    expect(readSignal().aborted).toBe(true);
    if (stop === 'abort') expect(readSignal().reason).toBe('gone');
    expect(close).toHaveBeenCalledTimes(1);
    blocked.resolve({ done: false, value: 1 });
    expect(await output.next()).toEqual({ done: true, value: undefined });
  },
);

it('reports failures before the initial list boundary as ordinary field errors', async () => {
  const close = vi.fn(async () => ({ done: true, value: undefined }));
  const source = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        throw new Error('cannot read feed');
      },
      return: close,
    }),
  };
  expect(
    await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: source },
    }),
  ).toEqual({
    data: { loose: null },
    errors: [
      { message: 'cannot read feed', path: ['loose'], extensions: { coordinate: 'Query.loose' } },
    ],
  });
  expect(close).toHaveBeenCalledTimes(1);
  expect(
    await executeIncrementally({
      schema,
      document: parse('query($count: Int!) { strict @stream(initialCount: $count) }'),
      variables: { count: -1 },
      root: { strict: [1] },
    }),
  ).toEqual({
    data: { strict: null },
    errors: [
      {
        message: 'The @stream initialCount must be non-negative.',
        path: ['strict'],
        extensions: { coordinate: 'Query.strict' },
      },
    ],
  });
});

it('completes a failed deferred group and keeps streaming at its null boundary', async () => {
  let pulls = 0;
  const next = vi.fn(async () =>
    pulls++ ? { done: true, value: undefined } : { done: false, value: { name: 'Grace' } },
  );
  const close = vi.fn(async () => ({ done: true, value: undefined }));
  const result = await executeIncrementally({
    schema,
    document: parse('{ viewer { friends @stream { name } ... @defer { required } } }'),
    root: {
      viewer: {
        required: null,
        friends: { [Symbol.asyncIterator]: () => ({ next, return: close }) },
      },
    },
  });
  const values = await payloads(result);
  expect(values).toEqual([
    {
      data: { viewer: { friends: [] } },
      hasNext: true,
      pending: [
        { id: '0', path: ['viewer'] },
        { id: '1', path: ['viewer', 'friends'] },
      ],
    },
    {
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'Cannot return null for non-nullable field Person.required.',
              path: ['viewer', 'required'],
              extensions: { coordinate: 'Person.required' },
            },
          ],
        },
      ],
      hasNext: true,
    },
    {
      incremental: [{ id: '1', subPath: [0], items: [{ name: 'Grace' }] }],
      hasNext: true,
    },
    { completed: [{ id: '1' }], hasNext: false },
  ]);
  expect(next).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
});

it.each(['next', 'then', 'done', 'value'])(
  'reports a later iterator %s failure without retracting streamed data',
  async site => {
    const returned = vi.fn(() => ({ done: true, value: undefined }));
    let pulls = 0;
    const source = {
      [Symbol.iterator]: () => ({
        next() {
          if (pulls++ === 0) return { done: false, value: 1 };
          const cause = new Error('source failed after initial item');
          if (site === 'next') throw cause;
          return {
            get done() {
              if (site === 'done') throw cause;
              return false;
            },
            get value() {
              if (site === 'value') throw cause;
              return 2;
            },
            get then() {
              if (site === 'then') throw cause;
              return undefined;
            },
          };
        },
        return: returned,
      }),
    };
    const output = stream(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: source },
      }),
    );
    const initial = (await output.next()).value;
    expect(initial).toEqual({
      data: { loose: [1] },
      pending: [{ id: '0', path: ['loose'] }],
      hasNext: true,
    });
    expect(pulls).toBe(1);
    expect((await output.next()).value).toEqual({
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'source failed after initial item',
              path: ['loose'],
              extensions: { coordinate: 'Query.loose' },
            },
          ],
        },
      ],
      hasNext: false,
    });
    expect(returned).toHaveBeenCalledTimes(1);
    expect(initial.data).toEqual({ loose: [1] });
  },
);

it('inspects iterator result then and done getters only once per step', async () => {
  let pulls = 0;
  let thenReads = 0;
  let doneReads = 0;
  const source = {
    [Symbol.iterator]: () => ({
      next() {
        const index = pulls++;
        if (index >= 2) return { done: true, value: undefined };
        return {
          get then() {
            thenReads++;
            return undefined;
          },
          get done() {
            doneReads++;
            return false;
          },
          value: index + 1,
        };
      },
    }),
  };
  const parts = await payloads(
    await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: source },
    }),
  );
  expect(parts).toEqual([
    { data: { loose: [1] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    {
      incremental: [{ id: '0', subPath: [1], items: [2] }],
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
  expect(thenReads).toBe(2);
  expect(doneReads).toBe(2);

  let thenablePulls = 0;
  let thenableThenReads = 0;
  let thenableDoneReads = 0;
  let receiverMatches = 0;
  let asyncChecks = 0;
  const thenableSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = thenablePulls++;
        if (index >= 2) return { done: true, value: undefined };
        let reads = 0;
        const step = {
          get then() {
            thenableThenReads++;
            if (++reads > 1) throw new Error('second then read');
            let synchronous = true;
            queueMicrotask(() => {
              synchronous = false;
            });
            return function (this: unknown, resolve: (value: IteratorResult<number>) => void) {
              if (this === step) receiverMatches++;
              if (!synchronous) asyncChecks++;
              resolve({
                get done() {
                  thenableDoneReads++;
                  return false;
                },
                value: index + 10,
              });
            };
          },
        };
        return step;
      },
    }),
  };
  const thenableParts = await payloads(
    await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: thenableSource },
    }),
  );
  expect(thenableParts).toEqual([
    { data: { loose: [10] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    {
      incremental: [{ id: '0', subPath: [1], items: [11] }],
      hasNext: true,
    },
    {
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
  expect(thenableThenReads).toBe(2);
  expect(thenableDoneReads).toBe(2);
  expect(receiverMatches).toBe(2);
  expect(asyncChecks).toBe(2);

  let nativePulls = 0;
  let nativeThenReads = 0;
  const nativePromiseSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = nativePulls++;
        if (index >= 2) return { done: true, value: undefined };
        const p = Promise.resolve({ done: false as const, value: index + 20 });
        let reads = 0;
        Object.defineProperty(p, 'then', {
          get() {
            nativeThenReads++;
            if (++reads > 1) throw new Error('second native then read');
            return Promise.prototype.then;
          },
        });
        return p;
      },
    }),
  };
  const nativeParts = await payloads(
    await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: nativePromiseSource },
    }),
  );
  expect(nativeParts).toEqual([
    { data: { loose: [20] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [1], items: [21] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(nativeThenReads).toBe(2);
});

it('accounts for a terminal synchronous pull on the deadline stride without reading value', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    let pulls = 0;
    const readTerminalValue = vi.fn(() => 999);
    const source = {
      [Symbol.iterator]: () => ({
        next() {
          const index = pulls++;
          if (index < 1023) return { done: false, value: index };
          return {
            get done() {
              clock.mockReturnValue(20);
              return true;
            },
            get value() {
              return readTerminalValue();
            },
          };
        },
      }),
    };
    const result = await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1024) }'),
      root: { loose: source },
      ...{ [operationDeadline]: 10 },
    });
    expect(result).toMatchObject({
      data: { loose: null },
      errors: [{ path: ['loose'], extensions: { code: 'OPERATION_TIMEOUT' } }],
    });
    expect(readTerminalValue).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('assimilates Promise subclasses with custom species or one-read then accessors cleanly', async () => {
  class CapabilitySpeciesPromise<T> extends Promise<T> {
    static override get [Symbol.species]() {
      return function (
        executor: (resolve: (v: unknown) => void, reject: (r: unknown) => void) => void,
      ) {
        const capability = { customCapability: true };
        executor(
          () => {},
          () => {},
        );
        return capability;
      } as unknown as PromiseConstructor;
    }
  }

  let pulls = 0;
  const speciesSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = pulls++;
        if (index >= 2) return { done: true, value: undefined };
        return CapabilitySpeciesPromise.resolve({ done: false as const, value: index + 30 });
      },
    }),
  };
  expect(
    await payloads(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: speciesSource },
      }),
    ),
  ).toEqual([
    { data: { loose: [30] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [1], items: [31] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);

  let oneReadPulls = 0;
  class OneReadPromise<T> extends Promise<T> {
    reads = 0;
  }
  Object.defineProperty(OneReadPromise.prototype, 'then', {
    get(this: OneReadPromise<unknown>) {
      if (++this.reads > 1) throw new Error('second subclass then read');
      return Promise.prototype.then;
    },
  });
  const oneReadSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = oneReadPulls++;
        if (index >= 2) return { done: true, value: undefined };
        return new OneReadPromise<IteratorResult<number>>(resolve =>
          resolve({ done: false, value: index + 40 }),
        );
      },
    }),
  };
  expect(
    await payloads(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: oneReadSource },
      }),
    ),
  ).toEqual([
    { data: { loose: [40] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [1], items: [41] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);
});

it('quiets own value promises on callable iterator results when then or done throws', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const site of ['then', 'done'] as const) {
      let pulls = 0;
      const source = {
        [Symbol.iterator]: () => ({
          next() {
            if (pulls++ === 0) return { done: false, value: 1 };
            const callable = Object.assign(() => {}, {
              value: Promise.reject(new Error('callable-' + site + '-reject')),
            });
            Object.defineProperty(callable, site, {
              get() {
                throw new Error('callable-' + site + '-boom');
              },
            });
            return callable as unknown as IteratorResult<number>;
          },
        }),
      };
      const parts = await payloads(
        await executeIncrementally({
          schema,
          document: parse('{ loose @stream(initialCount: 1) }'),
          root: { loose: source },
        }),
      );
      expect(parts).toEqual([
        { data: { loose: [1] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
        {
          completed: [
            {
              id: '0',
              errors: [
                {
                  message: 'callable-' + site + '-boom',
                  path: ['loose'],
                  extensions: { coordinate: 'Query.loose' },
                },
              ],
            },
          ],
          hasNext: false,
        },
      ]);
    }
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

it('handles fulfilled one-read steps, proxy thenables with throwing getPrototypeOf, and throwing then methods', async () => {
  let stepReads = 0;
  let pulls = 0;
  const fulfilledOneReadSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = pulls++;
        if (index >= 2) return { done: true, value: undefined };
        let reads = 0;
        const step = {
          done: false as const,
          value: index + 50,
          get then() {
            stepReads++;
            if (++reads > 1) throw new Error('second step.then read');
            return undefined;
          },
        };
        return Promise.resolve(step);
      },
    }),
  };
  expect(
    await payloads(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: fulfilledOneReadSource },
      }),
    ),
  ).toEqual([
    { data: { loose: [50] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [1], items: [51] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(stepReads).toBe(2);

  let proxyPulls = 0;
  const proxyThenableSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = proxyPulls++;
        if (index >= 2) return { done: true, value: undefined };
        return new Proxy(
          {
            then(resolve: (step: IteratorResult<number>) => void) {
              resolve({ done: false, value: index + 60 });
            },
          },
          {
            getPrototypeOf() {
              throw new Error('getPrototypeOf trap boom');
            },
          },
        );
      },
    }),
  };
  expect(
    await payloads(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: proxyThenableSource },
      }),
    ),
  ).toEqual([
    { data: { loose: [60] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [1], items: [61] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let throwPulls = 0;
    const throwingThenMethodSource = {
      [Symbol.iterator]: () => ({
        next() {
          if (throwPulls++ === 0) return { done: false, value: 1 };
          return {
            value: Promise.reject(new Error('throwing-then-method-value')),
            then() {
              throw new Error('throwing-then-method-boom');
            },
          } as unknown as IteratorResult<number>;
        },
      }),
    };
    expect(
      await payloads(
        await executeIncrementally({
          schema,
          document: parse('{ loose @stream(initialCount: 1) }'),
          root: { loose: throwingThenMethodSource },
        }),
      ),
    ).toEqual([
      { data: { loose: [1] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
      {
        completed: [
          {
            id: '0',
            errors: [
              {
                message: 'throwing-then-method-boom',
                path: ['loose'],
                extensions: { coordinate: 'Query.loose' },
              },
            ],
          },
        ],
        hasNext: false,
      },
    ]);
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

it('handles nested thenable adoption cleanup, cross-realm promises, and throwing step value proxies', async () => {
  const vm = await import('node:vm');
  const crossRealmResolve = vm.runInNewContext('(step) => Promise.resolve(step)') as (
    step: unknown,
  ) => Promise<IteratorResult<number>>;
  const crossRealmSubclassResolve = vm.runInNewContext(`
    class SubPromise extends Promise {
      constructor(executor) {
        super(executor);
        this.reads = 0;
      }
      static get [Symbol.species]() {
        return function (executor) {
          const cap = { foreignCapability: true };
          executor(() => {}, () => {});
          return cap;
        };
      }
    }
    Object.defineProperty(SubPromise.prototype, 'then', {
      get() {
        if (++this.reads > 1) throw new Error('second cross-realm subclass then read');
        return Promise.prototype.then;
      },
    });
    (step) => new SubPromise(resolve => resolve(step));
  `) as (step: unknown) => Promise<IteratorResult<number>>;

  let nestedReads = 0;
  let nestedPulls = 0;
  const nestedNativeSource = {
    [Symbol.iterator]: () => ({
      next() {
        const index = nestedPulls++;
        if (index >= 3) return { done: true, value: undefined };
        let reads = 0;
        const step = {
          done: false as const,
          value: index + 70,
          get then() {
            nestedReads++;
            if (++reads > 1) throw new Error('second nested step.then read');
            return undefined;
          },
        };
        const wrapped =
          index === 0
            ? Promise.resolve(step)
            : index === 1
              ? crossRealmResolve(step)
              : crossRealmSubclassResolve(step);
        return {
          then(resolve: (value: unknown) => void) {
            resolve(wrapped);
          },
        };
      },
    }),
  };
  expect(
    await payloads(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: nestedNativeSource },
      }),
    ),
  ).toEqual([
    { data: { loose: [70] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [1], items: [71] }], hasNext: true },
    { incremental: [{ id: '0', subPath: [2], items: [72] }], hasNext: true },
    { completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(nestedReads).toBe(3);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let nestedThrowPulls = 0;
    const nestedThrowingThenSource = {
      [Symbol.iterator]: () => ({
        next() {
          if (nestedThrowPulls++ === 0) return { done: false, value: 1 };
          return {
            then(resolve: (value: unknown) => void) {
              resolve({
                done: false,
                value: Promise.reject(new Error('nested-inner-step-value')),
                get then() {
                  throw new Error('nested-inner-then-boom');
                },
              });
            },
          };
        },
      }),
    };
    expect(
      await payloads(
        await executeIncrementally({
          schema,
          document: parse('{ loose @stream(initialCount: 1) }'),
          root: { loose: nestedThrowingThenSource },
        }),
      ),
    ).toEqual([
      { data: { loose: [1] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
      {
        completed: [
          {
            id: '0',
            errors: [
              {
                message: 'nested-inner-then-boom',
                path: ['loose'],
                extensions: { coordinate: 'Query.loose' },
              },
            ],
          },
        ],
        hasNext: false,
      },
    ]);

    for (const mode of ['initial', 'sync', 'async'] as const) {
      let proxyPulls = 0;
      const makeStepProxy = (tag: string) =>
        new Proxy(
          { done: false as const, value: Promise.reject(new Error('step-proxy-value-' + tag)) },
          {
            get(target, prop, receiver) {
              if (prop === 'value') throw new Error('step-proxy-get-' + tag);
              return Reflect.get(target, prop, receiver);
            },
          },
        );
      const source =
        mode === 'async'
          ? {
              [Symbol.asyncIterator]: () => ({
                async next() {
                  if (proxyPulls++ === 0) return { done: false, value: 1 };
                  return makeStepProxy(mode);
                },
              }),
            }
          : {
              [Symbol.iterator]: () => ({
                next() {
                  if (mode === 'sync' && proxyPulls++ === 0) return { done: false, value: 1 };
                  return makeStepProxy(mode);
                },
              }),
            };
      const result = await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: source },
      });
      if (mode === 'initial') {
        expect(result).toEqual({
          data: { loose: null },
          errors: [
            {
              message: 'step-proxy-get-initial',
              path: ['loose'],
              extensions: { coordinate: 'Query.loose' },
            },
          ],
        });
      } else {
        expect(await payloads(result)).toEqual([
          { data: { loose: [1] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
          {
            completed: [
              {
                id: '0',
                errors: [
                  {
                    message: 'step-proxy-get-' + mode,
                    path: ['loose'],
                    extensions: { coordinate: 'Query.loose' },
                  },
                ],
              },
            ],
            hasNext: false,
          },
        ]);
      }
    }
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

it('rechecks deadline after reading value at the sampled stride, detects cycles on first then read, and avoids late getters on caller abort', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    let pulls = 0;
    const source = {
      [Symbol.iterator]: () => ({
        next() {
          const index = pulls++;
          if (index < 1023) return { done: false, value: index };
          if (index === 1023) {
            return {
              done: false,
              get value() {
                clock.mockReturnValue(20);
                return 1023;
              },
            };
          }
          return { done: true, value: undefined };
        },
      }),
    };
    const result = await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1024) }'),
      root: { loose: source },
      ...{ [operationDeadline]: 10 },
    });
    expect(result).toMatchObject({
      data: { loose: null },
      errors: [{ path: ['loose'], extensions: { code: 'OPERATION_TIMEOUT' } }],
    });
  } finally {
    clock.mockRestore();
  }

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let cycleThenReads = 0;
    let cyclePulls = 0;
    const cycleSource = {
      [Symbol.iterator]: () => ({
        next() {
          if (cyclePulls++ === 0) return { done: false, value: 1 };
          let reads = 0;
          const self: Record<string, unknown> = {
            done: false,
            value: Promise.reject(new Error('cycle-own-value-reject')),
          };
          Object.defineProperty(self, 'then', {
            get() {
              cycleThenReads++;
              if (++reads === 1) {
                return (resolve: (v: unknown) => void) => resolve(self);
              }
              return undefined;
            },
          });
          return self as unknown as IteratorResult<number>;
        },
      }),
    };
    const cycleParts = await payloads(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: { loose: cycleSource },
      }),
    );
    expect(cycleParts).toEqual([
      { data: { loose: [1] }, pending: [{ id: '0', path: ['loose'] }], hasNext: true },
      {
        completed: [
          {
            id: '0',
            errors: [
              {
                message: 'Chaining cycle detected for promise.',
                path: ['loose'],
                extensions: { coordinate: 'Query.loose' },
              },
            ],
          },
        ],
        hasNext: false,
      },
    ]);
    expect(cycleThenReads).toBe(1);

    const controller = new AbortController();
    const deadline = new ExecutionDeadline(controller.signal, performance.now() + 60000);
    let resolvePull!: (step: IteratorResult<unknown>) => void;
    const latePull = new Promise<IteratorResult<unknown>>(resolve => {
      resolvePull = resolve;
    });
    const lateGetter = vi.fn(() => 42);
    try {
      const output = stream(
        await executeIncrementally({
          schema,
          document: parse('{ loose @stream }'),
          root: {
            loose: {
              [Symbol.asyncIterator]: () => ({
                next: () => latePull,
                return: async () => ({ done: true, value: undefined }),
              }),
            },
          },
          signal: controller.signal,
          ...{ [operationDeadline]: deadline },
        }),
      );
      await output.next();
      const pendingPatch = output.next();
      controller.abort(new Error('caller-abort'));
      await pendingPatch;
      deadline.expire();
      resolvePull({
        done: false,
        get value() {
          return lateGetter();
        },
      });
      for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setTimeout(resolve, 0));
      expect(lateGetter).not.toHaveBeenCalled();
    } finally {
      deadline.stop();
    }

    const asyncClock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const nextSpy = vi.fn();
    const coerceResult = vi.fn((value: unknown) => value);
    const scalarSchema = withIncrementalDirectives(
      buildTestSchema('scalar Tag type Query { tags: [Tag] }'),
    );
    try {
      let asyncPulls = 0;
      const asyncResult = await executeIncrementally({
        schema: scalarSchema,
        document: parse('{ tags @stream(initialCount: 2) }'),
        scalars: new Map([['Tag', { coerceResult }]]),
        ...{ [operationDeadline]: 10 },
        root: {
          tags: {
            [Symbol.asyncIterator]: () => ({
              async next() {
                nextSpy();
                if (asyncPulls++ === 0) {
                  return {
                    done: false,
                    get value() {
                      asyncClock.mockReturnValue(20);
                      return 'a';
                    },
                  };
                }
                return { done: true, value: undefined };
              },
            }),
          },
        },
      });
      expect(asyncResult).toMatchObject({
        data: { tags: null },
        errors: [{ path: ['tags'], extensions: { code: 'OPERATION_TIMEOUT' } }],
      });
      expect(nextSpy).toHaveBeenCalledTimes(1);
      expect(coerceResult).not.toHaveBeenCalled();
    } finally {
      asyncClock.mockRestore();
    }

    const abortController = new AbortController();
    const cancelledValueGetter = vi.fn(() => 7);
    const cancelledResult = await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      signal: abortController.signal,
      root: {
        loose: {
          [Symbol.iterator]: () => ({
            next() {
              abortController.abort(new Error('next-aborted'));
              return {
                done: false,
                get value() {
                  return cancelledValueGetter();
                },
              };
            },
          }),
        },
      },
    });
    expect(cancelledResult).toMatchObject({ data: null });
    expect(cancelledValueGetter).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

it.each(['timeout', 'return'])(
  'shares a frozen request’s numeric deadline until %s',
  async stop => {
    vi.useFakeTimers();
    try {
      const next = vi.fn(() => new Promise<never>(() => {}));
      const request = Object.freeze({
        schema,
        document: parse('{ health loose @stream }'),
        root: {
          health: Promise.resolve('ok'),
          loose: { [Symbol.asyncIterator]: () => ({ next }) },
        },
        [operationDeadline]: performance.now() + 1000,
      });
      const output = stream(await executeIncrementally(request));
      expect((await output.next()).value).toMatchObject({ data: { health: 'ok', loose: [] } });
      expect(typeof request[operationDeadline]).toBe('number');
      const patch = output.next();
      await vi.advanceTimersByTimeAsync(0);
      expect(next).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      if (stop === 'return') {
        await output.return!();
        expect((await patch).done).toBe(true);
      } else {
        await vi.advanceTimersByTimeAsync(1000);
        expect((await patch).value).toMatchObject({
          hasNext: false,
          completed: [{ errors: [{ path: ['loose', 0] }] }],
        });
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([1, 2, 3])('preserves streamed leaf expiry at completion sample %i', async cutoff => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const request = {
      schema,
      document: parse('{ loose @stream }'),
      root: { loose: [7] },
      [operationDeadline]: 10,
    };
    const output = stream(await executeIncrementally(request));
    await output.next();
    let sample = 0;
    // NOTE(@kitten): The read checks the work and cursor before item completion.
    clock.mockImplementation(() => (++sample >= cutoff + 2 ? 10 : 0));
    const { value } = await output.next();
    const timeout = {
      message: 'The GraphQL operation deadline was exceeded.',
      extensions: { code: 'OPERATION_TIMEOUT' },
    };
    expect(value).toEqual({
      hasNext: false,
      completed: [{ id: '0' }],
      incremental: [
        {
          id: '0',
          subPath: [0],
          items: [cutoff === 3 ? 7 : null],
          errors: [cutoff === 3 ? timeout : { ...timeout, path: ['loose', 0] }],
        },
      ],
    });
  } finally {
    clock.mockRestore();
  }
});

it('shares arguments by field plan across items only within one delivery', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('scalar Filter type Query { rows: [Row] } type Row { n(f: Filter): Int }'),
  );
  const document = parse('query($id: Int!) { rows @stream { n(f: { id: $id }) } }');
  const coerceLiteral = vi.fn((_node, variables) => variables.id);
  for (const id of [1, 2]) {
    const result = await executeIncrementally({
      schema,
      document,
      variables: { id },
      root: { rows: [{}, {}] },
      scalars: new Map([['Filter', { coerceLiteral }]]),
      plainResolvers: { 'Row.n': (_, args) => args.f },
    });
    const [, first] = await payloads(result);
    expect(first).toMatchObject({
      incremental: [{ items: [{ n: id }, { n: id }], subPath: [0] }],
      completed: [{ id: '0' }],
      hasNext: false,
    });
  }
  expect(coerceLiteral).toHaveBeenCalledTimes(2);
});

it('reports a streamed coercion failure once at its item path and continues the list', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('scalar Token type Query { tokens: [Token] }'),
  );
  const coerceResult = vi.fn((value: unknown) => {
    if (value === 'bad') throw new Error('bad token');
    return value;
  });
  const result = await executeIncrementally({
    schema,
    document: parse('{ tokens @stream }'),
    root: { tokens: ['bad', 'ok'] },
    scalars: new Map([['Token', { coerceResult }]]),
  });
  const [, first] = await payloads(result);
  expect(first).toMatchObject({
    incremental: [{ items: [null, 'ok'], subPath: [0], errors: [{ path: ['tokens', 0] }] }],
    completed: [{ id: '0' }],
    hasNext: false,
  });
  expect(coerceResult).toHaveBeenCalledTimes(2);
});

it('rejects the pending read and aborts active streams when async publication throws', async () => {
  const bio = deferredPromise<string>();
  const close = vi.fn(async () => ({ done: true, value: undefined }));
  const output = stream(
    await executeIncrementally({
      schema,
      document: parse('{ viewer { name ... @defer { bio } friends @stream { name } } }'),
      root: {
        viewer: {
          name: 'Ada',
          bio: () => bio.promise,
          friends: { [Symbol.asyncIterator]: () => ({ next: vi.fn(), return: close }) },
        },
      },
    }),
  );
  expect((await output.next()).value).toMatchObject({
    data: { viewer: { name: 'Ada', friends: [] } },
    hasNext: true,
  });

  const failure = new Error('publish failed');
  const publish = vi
    .spyOn(IncrementalDelivery.prototype as unknown as { publish(): never }, 'publish')
    .mockImplementationOnce(() => {
      throw failure;
    });
  try {
    const failed = output.next();
    const queued = output.next();
    bio.resolve('ready');
    await expect(failed).rejects.toBe(failure);
    expect(await queued).toEqual({ done: true, value: undefined });
    expect(close).toHaveBeenCalledTimes(1);
    expect(await output.next()).toEqual({ done: true, value: undefined });
  } finally {
    publish.mockRestore();
  }
});

it.each([1, 16, 64, 256])(
  'reports each expired deferred path in one traversal of %i rows',
  async count => {
    const schema = withIncrementalDirectives(
      buildTestSchema(
        'type Query { rows: [Row] } type Row { id: Int! required: Int! other: Int child: Row }',
      ),
    );
    const rows = Array.from({ length: count }, (_, id) => ({ id, child: { id } }));
    const deadline = new ExecutionDeadline(undefined, Infinity);
    void deadline.signal;
    const request = {
      schema,
      document: parse(
        '{ rows { id ... @defer { required } ... @defer { other } child { id ... @defer { other } } } }',
      ),
      root: { rows },
      [operationDeadline]: deadline,
    };
    const output = stream(await executeIncrementally(request));
    const initial: IncrementalPayload = (await output.next()).value;
    const pending = initial.pending!;
    expect(pending).toHaveLength(count * 3);
    let reads = 0;
    for (const path of new Set(pending.map(entry => entry.path))) {
      for (let i = 0; i < path.length; i++) {
        const value = path[i];
        Object.defineProperty(path, i, {
          get() {
            reads++;
            return value;
          },
        });
      }
    }
    deadline.expire();
    const final = await output.next();
    expect(reads).toBeGreaterThanOrEqual(count * 2);
    expect(reads).toBeLessThanOrEqual(count * 12);
    expect(final.value).toEqual({
      hasNext: false,
      completed: [
        ...rows.map(({ id }) => ({
          id: String(id),
          errors: [
            {
              message: 'The GraphQL operation deadline was exceeded.',
              extensions: { code: 'OPERATION_TIMEOUT' },
              path: ['rows', id, 'required'],
            },
          ],
        })),
        ...Array.from({ length: count * 2 }, (_, i) => ({ id: String(count + i) })),
      ],
      incremental: Array.from({ length: count * 2 }, (_, i) => ({
        id: String(count + i),
        data: { other: null },
        errors: [
          {
            message: 'The GraphQL operation deadline was exceeded.',
            extensions: { code: 'OPERATION_TIMEOUT' },
            path: i < count ? ['rows', i, 'other'] : ['rows', i - count, 'child', 'other'],
          },
        ],
      })),
    });
    expect(initial.data).toEqual({ rows });
    expect((await output.next()).done).toBe(true);
  },
);

it('closes pending streams once when a deferred deadline fails a root field', async () => {
  const schema = withIncrementalDirectives(
    buildTestSchema('type Query { required: Int! items: [Int] }'),
  );
  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  const next = vi.fn(() => ({ value: 1, done: false }));
  const close = vi.fn(() => ({ done: true }));
  const request = {
    schema,
    document: parse('{ ... @defer { required } items @stream }'),
    root: { items: { [Symbol.iterator]: () => ({ next, return: close }) } },
    [operationDeadline]: deadline,
  };
  const output = stream(await executeIncrementally(request));
  expect((await output.next()).value.pending).toEqual([
    { id: '0', path: [] },
    { id: '1', path: ['items'] },
  ]);
  deadline.expire();
  expect((await output.next()).value).toMatchObject({
    hasNext: false,
    completed: [{ id: '0', errors: [{ path: ['required'] }] }, { id: '1' }],
  });
  expect(next).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('batches large synchronous streams in bounded chunks and attaches completed on the final chunk', async () => {
  const values = Array.from({ length: 150 }, (_, index) => index);
  const result = await executeIncrementally({
    schema,
    document: parse('{ loose @stream(initialCount: 10) }'),
    root: { loose: values },
  });
  const [initial, ...rest] = await payloads(result);
  expect(initial).toEqual({
    data: { loose: values.slice(0, 10) },
    pending: [{ id: '0', path: ['loose'] }],
    hasNext: true,
  });
  expect(rest).toEqual([
    {
      incremental: [{ id: '0', subPath: [10], items: values.slice(10, 74) }],
      hasNext: true,
    },
    {
      incremental: [{ id: '0', subPath: [74], items: values.slice(74, 138) }],
      hasNext: true,
    },
    {
      incremental: [{ id: '0', subPath: [138], items: values.slice(138, 150) }],
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
});

it('preserves valid prefix items when a later item fails non-null or throws mid-batch', async () => {
  const nonNullResult = await executeIncrementally({
    schema,
    document: parse('{ strict @stream(initialCount: 1) }'),
    root: { strict: [1, 2, 3, fieldFailure('boom'), 5] },
  });
  const [, nonNullPatch] = await payloads(nonNullResult);
  expect(nonNullPatch).toEqual({
    incremental: [{ id: '0', subPath: [1], items: [2, 3] }],
    completed: [
      {
        id: '0',
        errors: [
          { message: 'boom', path: ['strict', 3], extensions: { coordinate: 'Query.strict' } },
        ],
      },
    ],
    hasNext: false,
  });

  let index = 0;
  const throwingSource = {
    [Symbol.iterator]() {
      return {
        next() {
          if (index === 3) throw new Error('iterator boom');
          return { done: false, value: { name: 'n' + index++ } };
        },
      };
    },
  };
  const sourceResult = await executeIncrementally({
    schema,
    document: parse('{ viewer { friends @stream(initialCount: 1) { name } } }'),
    root: { viewer: { friends: throwingSource } },
  });
  const [sourceInitial, sourcePatch] = await payloads(sourceResult);
  expect(sourceInitial).toMatchObject({ data: { viewer: { friends: [{ name: 'n0' }] } } });
  expect(sourcePatch).toEqual({
    incremental: [{ id: '0', subPath: [1], items: [{ name: 'n1' }, { name: 'n2' }] }],
    completed: [
      {
        id: '0',
        errors: [
          {
            message: 'iterator boom',
            path: ['viewer', 'friends'],
            extensions: { coordinate: 'Person.friends' },
          },
        ],
      },
    ],
    hasNext: false,
  });
});

it('runs sibling @defer stages concurrently while keeping loader caches isolated per stage', async () => {
  const first = deferredPromise<string>();
  const second = deferredPromise<number>();
  const started: string[] = [];
  const batch = vi.fn((keys: readonly string[]) => keys.map(key => key + '!'));
  const loader = createLoader({ batch });

  const output = stream(
    await executeIncrementally({
      schema,
      document: parse(
        '{ viewer { name ... @defer(label: "A") { bio } ... @defer(label: "B") { years } } }',
      ),
      root: { viewer: { name: 'Ada' } },
      resolvers: {
        'Person.bio': async () => {
          started.push('bio');
          await first.promise;
          return loader.load('same');
        },
        'Person.years': async () => {
          started.push('years');
          await second.promise;
          return 42;
        },
      },
    }),
  );

  expect((await output.next()).value).toMatchObject({
    data: { viewer: { name: 'Ada' } },
    pending: [
      { id: '0', label: 'A', path: ['viewer'] },
      { id: '1', label: 'B', path: ['viewer'] },
    ],
    hasNext: true,
  });
  expect(started).toEqual([]);

  const nextPayload = output.next();
  await Promise.resolve();
  await Promise.resolve();
  expect(started).toEqual(['bio', 'years']);

  second.resolve(42);
  expect((await nextPayload).value).toEqual({
    incremental: [{ id: '1', data: { years: 42 } }],
    completed: [{ id: '1' }],
    hasNext: true,
  });

  first.resolve('ready');
  expect((await output.next()).value).toEqual({
    incremental: [{ id: '0', data: { bio: 'same!' } }],
    completed: [{ id: '0' }],
    hasNext: false,
  });
  expect(batch).toHaveBeenCalledTimes(1);

  const sharedBatch = vi.fn((keys: readonly string[]) => keys.map(key => key + '-v'));
  const sharedLoader = createLoader({ batch: sharedBatch });
  const isolated = await executeIncrementally({
    schema,
    document: parse('{ viewer { name ... @defer { bio } ... @defer { name2: bio } } }'),
    root: { viewer: { name: 'Ada' } },
    plainResolvers: { 'Person.bio': () => sharedLoader.load('k') },
  });
  const isolatedPayloads = await payloads(isolated);
  expect(isolatedPayloads).toHaveLength(2);
  expect(sharedBatch).toHaveBeenCalledTimes(2);
});

it('dynamically inlines over-budget @defer and bounded @stream branches while preserving error boundaries', async () => {
  const friends = Array.from({ length: 10 }, (_, years) => ({
    years,
    name: 'f' + years,
    bio: 'bio' + years,
    required: years,
  }));
  const document = parse('{ viewer { friends { name ... @defer { bio } } } }');

  const allInline = await executeIncrementally(
    { schema, document, root: { viewer: { friends } } },
    { maxPending: 0 },
  );
  expect(allInline).toEqual({
    data: { viewer: { friends: friends.map(({ name, bio }) => ({ name, bio })) } },
  });

  const capped = await payloads(
    await executeIncrementally(
      { schema, document, root: { viewer: { friends } } },
      { maxPending: 3 },
    ),
  );
  expect(capped[0]).toEqual({
    data: {
      viewer: {
        friends: friends.map(({ name, bio }, index) => (index < 3 ? { name } : { name, bio })),
      },
    },
    pending: [
      { id: '0', path: ['viewer', 'friends', 0] },
      { id: '1', path: ['viewer', 'friends', 1] },
      { id: '2', path: ['viewer', 'friends', 2] },
    ],
    hasNext: true,
  });
  expect(capped[1]).toEqual({
    incremental: [
      { id: '0', data: { bio: 'bio0' } },
      { id: '1', data: { bio: 'bio1' } },
      { id: '2', data: { bio: 'bio2' } },
    ],
    completed: [{ id: '0' }, { id: '1' }, { id: '2' }],
    hasNext: false,
  });

  const brokenInline = await executeIncrementally(
    {
      schema,
      document: parse('{ viewer { name ... @defer { required } } }'),
      root: { viewer: { name: 'Ada', required: null } },
    },
    { maxPending: 0 },
  );
  expect(brokenInline).toMatchObject({
    data: { viewer: null },
    errors: [{ path: ['viewer', 'required'] }],
  });

  const inlineStream = await executeIncrementally(
    {
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: [1, 2, 3] },
    },
    { maxPending: 0 },
  );
  expect(inlineStream).toEqual({ data: { loose: [1, 2, 3] } });

  const infinite = {
    [Symbol.iterator]: () => ({ next: () => ({ done: false, value: 1 }) }),
  };
  const rejectedStream = await executeIncrementally(
    {
      schema,
      document: parse('{ loose @stream(initialCount: 0) }'),
      root: { loose: infinite },
    },
    { maxPending: 0 },
  );
  expect(rejectedStream).toMatchObject({
    data: { loose: null },
    errors: [
      {
        path: ['loose'],
        extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
      },
    ],
  });

  expect(() =>
    executeIncrementally({ schema, document, root: { viewer: { friends } } }, { maxPending: -1 }),
  ).toThrow(RangeError);
  expect(() =>
    executeIncrementally(
      { schema, document, root: { viewer: { friends } } },
      { flushWindowMs: -1 },
    ),
  ).toThrow(RangeError);
  expect(() =>
    executeIncrementally(
      { schema, document, root: { viewer: { friends } } },
      { flushWindowMs: Infinity },
    ),
  ).toThrow(RangeError);
});

it('coalesces between-pulls completions across ticks for both @defer and @stream', async () => {
  const d0 = deferredPromise<string>();
  const d1 = deferredPromise<string>();
  const d2 = deferredPromise<number>();
  const deferOut = stream(
    await executeIncrementally({
      schema,
      document: parse(
        '{ viewer { ... @defer(label: "A") { name } ... @defer(label: "B") { bio } ... @defer(label: "C") { years } } }',
      ),
      root: { viewer: {} },
      resolvers: {
        'Person.name': () => d0.promise,
        'Person.bio': () => d1.promise,
        'Person.years': () => d2.promise,
      },
    }),
  );
  expect((await deferOut.next()).value).toMatchObject({ hasNext: true });
  const firstRead = deferOut.next();
  d0.resolve('Ada');
  expect((await firstRead).value).toEqual({
    incremental: [{ id: '0', data: { name: 'Ada' } }],
    completed: [{ id: '0' }],
    hasNext: true,
  });
  d1.resolve('Bio');
  await new Promise(resolve => setTimeout(resolve, 5));
  d2.resolve(99);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await deferOut.next()).value).toEqual({
    incremental: [
      { id: '1', data: { bio: 'Bio' } },
      { id: '2', data: { years: 99 } },
    ],
    completed: [{ id: '1' }, { id: '2' }],
    hasNext: false,
  });

  async function* asyncNumbers() {
    yield 1;
    yield 2;
    await new Promise(resolve => setTimeout(resolve, 2));
    yield 3;
    await new Promise(resolve => setTimeout(resolve, 2));
    yield 4;
  }
  const streamOut = stream(
    await executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: asyncNumbers() },
    }),
  );
  expect((await streamOut.next()).value).toMatchObject({
    data: { loose: [1] },
    hasNext: true,
  });
  expect((await streamOut.next()).value).toEqual({
    incremental: [{ id: '0', subPath: [1], items: [2] }],
    hasNext: true,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect((await streamOut.next()).value).toEqual({
    incremental: [{ id: '0', subPath: [2], items: [3, 4] }],
    completed: [{ id: '0' }],
    hasNext: false,
  });
});

it('coalesces staggered async @defer and @stream completions with flushWindowMs and flushes immediately when done or cancelled', async () => {
  vi.useFakeTimers();
  try {
    const a = deferredPromise<string>();
    const b = deferredPromise<number>();
    const deferOut = stream(
      await executeIncrementally(
        {
          schema,
          document: parse('{ viewer { name ... @defer { bio } ... @defer { years } } }'),
          root: { viewer: { name: 'Ada' } },
          resolvers: {
            'Person.bio': () => a.promise,
            'Person.years': () => b.promise,
          },
        },
        { flushWindowMs: 50 },
      ),
    );
    await deferOut.next();
    const pendingPayload = deferOut.next();
    await vi.advanceTimersByTimeAsync(0);
    a.resolve('Bio');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    b.resolve(7);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect((await pendingPayload).value).toEqual({
      incremental: [
        { id: '0', data: { bio: 'Bio' } },
        { id: '1', data: { years: 7 } },
      ],
      completed: [{ id: '0' }, { id: '1' }],
      hasNext: false,
    });

    const single = deferredPromise<string>();
    const singleOut = stream(
      await executeIncrementally(
        {
          schema,
          document: parse('{ viewer { name ... @defer { bio } } }'),
          root: { viewer: { name: 'Ada' } },
          resolvers: { 'Person.bio': () => single.promise },
        },
        { flushWindowMs: 50 },
      ),
    );
    await singleOut.next();
    const singleRead = singleOut.next();
    await vi.advanceTimersByTimeAsync(0);
    single.resolve('Only');
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
    expect((await singleRead).value).toEqual({
      incremental: [{ id: '0', data: { bio: 'Only' } }],
      completed: [{ id: '0' }],
      hasNext: false,
    });

    const item1 = deferredPromise<IteratorResult<number>>();
    const item2 = deferredPromise<IteratorResult<number>>();
    const item3 = deferredPromise<IteratorResult<number>>();
    let reads = 0;
    const streamOut = stream(
      await executeIncrementally(
        {
          schema,
          document: parse('{ loose @stream(initialCount: 0) }'),
          root: {
            loose: {
              [Symbol.asyncIterator]: () => ({
                next() {
                  reads++;
                  if (reads === 1) return item1.promise;
                  if (reads === 2) return item2.promise;
                  return item3.promise;
                },
              }),
            },
          },
        },
        { flushWindowMs: 25 },
      ),
    );
    await streamOut.next();
    const streamRead = streamOut.next();
    await vi.advanceTimersByTimeAsync(0);
    item1.resolve({ done: false, value: 10 });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    item2.resolve({ done: false, value: 20 });
    await vi.advanceTimersByTimeAsync(25);
    expect(vi.getTimerCount()).toBe(0);
    expect((await streamRead).value).toEqual({
      incremental: [{ id: '0', subPath: [0], items: [10, 20] }],
      hasNext: true,
    });
    const finalRead = streamOut.next();
    item3.resolve({ done: true, value: undefined });
    expect((await finalRead).value).toEqual({
      completed: [{ id: '0' }],
      hasNext: false,
    });

    const c1 = deferredPromise<string>();
    const c2 = deferredPromise<number>();
    const cancelOut = stream(
      await executeIncrementally(
        {
          schema,
          document: parse('{ viewer { name ... @defer { bio } ... @defer { years } } }'),
          root: { viewer: { name: 'Ada' } },
          resolvers: {
            'Person.bio': () => c1.promise,
            'Person.years': () => c2.promise,
          },
        },
        { flushWindowMs: 100 },
      ),
    );
    await cancelOut.next();
    const cancelledRead = cancelOut.next();
    await vi.advanceTimersByTimeAsync(0);
    c1.resolve('Done');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    expect(await cancelOut.return!()).toEqual({ done: true, value: undefined });
    expect(vi.getTimerCount()).toBe(0);
    expect(await cancelledRead).toEqual({ done: true, value: undefined });
  } finally {
    vi.useRealTimers();
  }
});

it('coalesces staggered completions across a host turn with flushWindowMs: 0', async () => {
  const deferOut = stream(
    await executeIncrementally(
      {
        schema,
        document: parse('{ viewer { name ... @defer { bio } ... @defer { years } } }'),
        root: { viewer: { name: 'Ada' } },
        resolvers: {
          'Person.bio': () => Promise.resolve('Bio'),
          'Person.years': () => new Promise<number>(resolve => setImmediate(() => resolve(5))),
        },
      },
      { flushWindowMs: 0 },
    ),
  );
  await deferOut.next();
  expect((await deferOut.next()).value).toEqual({
    incremental: [
      { id: '0', data: { bio: 'Bio' } },
      { id: '1', data: { years: 5 } },
    ],
    completed: [{ id: '0' }, { id: '1' }],
    hasNext: false,
  });
});

it('propagates fatal rejections raised during between-pulls lookahead on the next pull', async () => {
  const first = deferredPromise<string>();
  const fatal = new Error('fatal lookahead rejection');
  let deferredCalls = 0;
  const orig = IncrementalDelivery.prototype.runDeferred;
  const spy = vi.spyOn(IncrementalDelivery.prototype, 'runDeferred').mockImplementation(function (
    this: IncrementalDelivery<unknown>,
    ...args
  ) {
    deferredCalls++;
    if (deferredCalls === 2) return Promise.reject(fatal);
    return orig.apply(this, args);
  });
  try {
    const out = stream(
      await executeIncrementally({
        schema,
        document: parse('{ viewer { ... @defer { bio ... @defer { name } } } }'),
        root: { viewer: { name: 'Ada' } },
        resolvers: { 'Person.bio': () => first.promise },
      }),
    );
    await out.next();
    const read1 = out.next();
    first.resolve('first');
    expect((await read1).value).toMatchObject({
      incremental: [{ id: '0', data: { bio: 'first' } }],
      pending: [{ id: '1', path: ['viewer'] }],
      hasNext: true,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(deferredCalls).toBe(2);
    await expect(out.next()).rejects.toBe(fatal);
    expect(deferredCalls).toBe(2);
    expect(await out.next()).toEqual({ done: true, value: undefined });
  } finally {
    spy.mockRestore();
  }
});

it('keeps sibling streams running when an earlier async @defer fails under flushWindowMs or between pulls', async () => {
  const req = deferredPromise<number>();
  const other = deferredPromise<string>();
  let pulls = 0;
  async function* friends() {
    pulls++;
    yield { name: 'first' };
  }
  const out = stream(
    await executeIncrementally(
      {
        schema,
        document: parse(
          '{ viewer { ... @defer { required } friends @stream(initialCount: 0) { name } } ... @defer { health } }',
        ),
        root: { viewer: { friends: friends() }, health: 'ok' },
        resolvers: {
          'Person.required': () => req.promise,
          'Query.health': () => other.promise,
        },
      },
      { flushWindowMs: 50 },
    ),
  );
  await out.next();
  const nextRead = out.next();
  req.reject(new Error('boom'));
  const second = await nextRead;
  expect(second.value).toMatchObject({
    completed: [{ id: '1', errors: [{ message: 'boom', path: ['viewer', 'required'] }] }],
    hasNext: true,
  });
  other.resolve('healthy');
  expect((await out.next()).value).toEqual({
    incremental: [
      { id: '2', subPath: [0], items: [{ name: 'first' }] },
      { id: '0', data: { health: 'healthy' } },
    ],
    completed: [{ id: '2' }, { id: '0' }],
    hasNext: false,
  });
  expect(pulls).toBe(1);
});

it('preserves already-completed zero-item streams and source errors when another stage times out', async () => {
  const trigger = deferredPromise<string>();
  const slow = deferredPromise<string>();
  const gate = deferredPromise<void>();
  async function* emptyAfterInitial() {
    yield 1;
    await gate.promise;
  }
  async function* failingAfterInitial() {
    yield 1;
    await gate.promise;
    throw new Error('source broke');
  }
  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  let call = 0;
  const out = stream(
    await executeIncrementally(
      Object.assign(
        {
          schema,
          document: parse(
            '{ ... @defer { health } viewer { ... @defer { bio } } a: loose @stream(initialCount: 1) b: loose @stream(initialCount: 1) }',
          ),
          root: { viewer: {} },
          resolvers: {
            'Query.health': () => trigger.promise,
            'Person.bio': () => slow.promise,
            'Query.loose': () => (call++ === 0 ? emptyAfterInitial() : failingAfterInitial()),
          },
        },
        { [operationDeadline]: deadline },
      ),
    ),
  );
  await out.next();
  const firstRead = out.next();
  trigger.resolve('ready');
  expect((await firstRead).value).toEqual({
    incremental: [{ id: '0', data: { health: 'ready' } }],
    completed: [{ id: '0' }],
    hasNext: true,
  });
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 15));
  deadline.expire();
  const finalPayload = (await out.next()).value as SubsequentIncrementalPayload;
  expect(finalPayload.hasNext).toBe(false);
  expect(finalPayload.completed).toEqual([
    { id: '1' },
    { id: '2' },
    {
      id: '3',
      errors: [expect.objectContaining({ message: 'source broke', path: ['b'] })],
    },
  ]);
  expect(finalPayload.incremental).toEqual([
    {
      id: '1',
      data: { bio: null },
      errors: [
        {
          message: 'The GraphQL operation deadline was exceeded.',
          path: ['viewer', 'bio'],
          extensions: { code: 'OPERATION_TIMEOUT' },
        },
      ],
    },
  ]);
  slow.resolve('late');
});

it('handles non-null and nullable @stream batches with nested @defer and stops sync generators at failure', async () => {
  const strictSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query {
        strictItems: [Item!]!
        nullableItems: [Item]
        genItems: [Item!]
      }
      type Item { id: Int! detail: String }
    `),
  );

  const strictOut = await payloads(
    await executeIncrementally(
      {
        schema: strictSchema,
        document: parse('{ strictItems @stream(initialCount: 0) { id ... @defer { detail } } }'),
        root: { strictItems: [{ id: 1, detail: 'one' }, null, { id: 3, detail: 'three' }] },
      },
      { maxPending: 4 },
    ),
  );
  expect(strictOut).toMatchObject([
    {
      data: { strictItems: [] },
      pending: [{ id: '0', path: ['strictItems'] }],
      hasNext: true,
    },
    {
      incremental: [{ id: '0', subPath: [0], items: [{ id: 1 }] }],
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'Cannot return null for non-nullable field Query.strictItems.',
              path: ['strictItems', 1],
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);
  expect(strictOut).toHaveLength(2);

  const nullableOut = await payloads(
    await executeIncrementally({
      schema: strictSchema,
      document: parse('{ nullableItems @stream(initialCount: 0) { id ... @defer { detail } } }'),
      root: {
        nullableItems: [
          { id: 1, detail: 'one' },
          { id: null, detail: 'bad' },
        ],
      },
    }),
  );
  expect(nullableOut[1]).toMatchObject({
    pending: [{ id: '1', path: ['nullableItems', 0] }],
    incremental: [
      {
        id: '0',
        subPath: [0],
        items: [{ id: 1 }, null],
        errors: [
          {
            message: 'Cannot return null for non-nullable field Item.id.',
            path: ['nullableItems', 1, 'id'],
          },
        ],
      },
    ],
    completed: [{ id: '0' }],
    hasNext: true,
  });
  expect(nullableOut[2]).toEqual({
    incremental: [{ id: '1', data: { detail: 'one' } }],
    completed: [{ id: '1' }],
    hasNext: false,
  });

  let genPulls = 0;
  function* syncGen() {
    genPulls++;
    yield { id: 1, detail: 'one' };
    genPulls++;
    yield null;
    genPulls++;
    yield { id: 3, detail: 'three' };
  }
  const genOut = await payloads(
    await executeIncrementally({
      schema: strictSchema,
      document: parse('{ genItems @stream(initialCount: 0) { id } }'),
      root: { genItems: syncGen() },
    }),
  );
  expect(genPulls).toBe(2);
  expect(genOut[1]).toMatchObject({
    incremental: [{ id: '0', subPath: [0], items: [{ id: 1 }] }],
    completed: [{ id: '0', errors: [{ path: ['genItems', 1] }] }],
    hasNext: false,
  });
});

it('handles maxPending: 0 for non-iterables and short async streams without false limit errors', async () => {
  const nonIterable = await executeIncrementally(
    {
      schema,
      document: parse('{ loose @stream(initialCount: 0) }'),
      root: { loose: 42 },
    },
    { maxPending: 0 },
  );
  expect('next' in nonIterable).toBe(false);
  expect(nonIterable).toMatchObject({
    data: { loose: null },
    errors: [{ message: 'A list field must return an iterable.', path: ['loose'] }],
  });

  const emptyAsync: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: true, value: undefined };
        },
      };
    },
  };
  const shortAsync = await executeIncrementally(
    {
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      root: { loose: emptyAsync },
    },
    { maxPending: 0 },
  );
  expect('next' in shortAsync).toBe(false);
  expect(shortAsync).toEqual({ data: { loose: [] } });
});

it('flushes immediately when deadline expires during flushWindowMs or all work settles', async () => {
  vi.useFakeTimers();
  try {
    const a = deferredPromise<string>();
    const b = deferredPromise<number>();
    const deadline = new ExecutionDeadline(undefined, 50);
    const out = stream(
      await executeIncrementally(
        {
          schema,
          document: parse('{ viewer { name ... @defer { bio } ... @defer { years } } }'),
          root: { viewer: { name: 'Ada' } },
          resolvers: {
            'Person.bio': () => a.promise,
            'Person.years': () => b.promise,
          },
          [operationDeadline]: deadline,
        } as never,
        { flushWindowMs: 5000 },
      ),
    );
    await out.next();
    const pendingPayload = out.next();
    await vi.advanceTimersByTimeAsync(10);
    a.resolve('Bio');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(45);
    const result = (await pendingPayload).value as SubsequentIncrementalPayload;
    expect(result.hasNext).toBe(false);
    expect(result.incremental).toEqual([
      { id: '0', data: { bio: 'Bio' } },
      {
        id: '1',
        data: { years: null },
        errors: [
          {
            message: 'The GraphQL operation deadline was exceeded.',
            path: ['viewer', 'years'],
            extensions: { code: 'OPERATION_TIMEOUT' },
          },
        ],
      },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    b.resolve(1);

    const gate = deferredPromise<string>();
    const syncStreamOut = stream(
      await executeIncrementally(
        {
          schema,
          document: parse(
            '{ viewer { ... @defer { bio } friends @stream(initialCount: 0) { name } } }',
          ),
          root: { viewer: { friends: [{ name: 'Grace' }] } },
          resolvers: { 'Person.bio': () => gate.promise },
        },
        { flushWindowMs: 5000 },
      ),
    );
    await syncStreamOut.next();
    const read = syncStreamOut.next();
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve('Bio');
    await vi.advanceTimersByTimeAsync(0);
    expect((await read).value).toEqual({
      incremental: [
        { id: '1', subPath: [0], items: [{ name: 'Grace' }] },
        { id: '0', data: { bio: 'Bio' } },
      ],
      completed: [{ id: '1' }, { id: '0' }],
      hasNext: false,
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('folds unannounced staged children of an already-settled defer when deadline expires', async () => {
  const slow = deferredPromise<string>();
  const fast = deferredPromise<string>();
  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  const out = stream(
    await executeIncrementally(
      {
        schema,
        document: parse(
          '{ viewer { ... @defer { bio ... @defer { name } } } ... @defer { health } }',
        ),
        root: { viewer: { name: 'Ada' }, health: 'ok' },
        resolvers: {
          'Person.bio': () => fast.promise,
          'Query.health': () => slow.promise,
        },
        [operationDeadline]: deadline,
      } as never,
      { flushWindowMs: 5000 },
    ),
  );
  await out.next();
  const read = out.next();
  await Promise.resolve();
  fast.resolve('Bio');
  await new Promise(resolve => setTimeout(resolve, 10));
  deadline.expire();
  const finalPayload = (await read).value as SubsequentIncrementalPayload;
  expect(finalPayload.hasNext).toBe(false);
  expect(finalPayload.incremental).toEqual([
    {
      id: '0',
      data: { health: null },
      errors: [
        {
          message: 'The GraphQL operation deadline was exceeded.',
          path: ['health'],
          extensions: { code: 'OPERATION_TIMEOUT' },
        },
      ],
    },
    {
      id: '1',
      data: { bio: 'Bio', name: null },
      errors: [
        {
          message: 'The GraphQL operation deadline was exceeded.',
          path: ['viewer', 'name'],
          extensions: { code: 'OPERATION_TIMEOUT' },
        },
      ],
    },
  ]);
  slow.resolve('ok');
});

it('never emits an empty subsequent payload when a failed defer precedes maxPayloadEntries siblings', async () => {
  const listSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { box: Box, tail: Tail }
      type Box { fail: Int!, rows: [Row!]! }
      type Row { id: Int!, v: Int }
      type Tail { inner: Leaf }
      type Leaf { done: String }
    `),
  );
  const rows = Array.from({ length: 1030 }, (_, id) => ({ id, v: id }));
  const tailGate = deferredPromise<string>();
  const out = stream(
    await executeIncrementally({
      schema: listSchema,
      document: parse(
        '{ box { ... @defer { fail } rows { id ... @defer { v } } } tail { inner { ... @defer { done } } } }',
      ),
      root: { box: { fail: null, rows }, tail: { inner: {} } },
      resolvers: { 'Leaf.done': () => tailGate.promise },
    }),
  );
  const all: IncrementalPayload[] = [];
  const first = await out.next();
  all.push(first.value);
  const second = await out.next();
  all.push(second.value);
  tailGate.resolve('done');
  for await (const frame of out) all.push(frame);
  for (let i = 1; i < all.length; i++) {
    const frame = all[i] as SubsequentIncrementalPayload;
    expect(
      (frame.pending?.length ?? 0) +
        (frame.incremental?.length ?? 0) +
        (frame.completed?.length ?? 0),
    ).toBeGreaterThan(0);
  }
  const finalPatch = all.flatMap(frame =>
    'incremental' in frame ? (frame.incremental ?? []) : [],
  );
  expect(finalPatch).toHaveLength(rows.length + 1);
  expect(finalPatch.at(-1)).toEqual({ id: '1', data: { done: 'done' } });
});

it('isolates signals and cancels sibling tickets in [Item!] stream batches without aborting valid prefixes', async () => {
  const batchSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { items: [Item!] }
      type Item { id: Int! slow: String req: String! hung: String! optFail: String }
    `),
  );

  const s0Gate = deferredPromise<string>();
  const s1Fail = deferredPromise<string>();
  let prefixAborted = false;
  const sigStream = stream(
    await executeIncrementally({
      schema: batchSchema,
      document: parse('{ items @stream(initialCount: 0) { id slow req } }'),
      root: {
        items: [
          { id: 0, req: 'ok' },
          { id: 1, slow: 'unused' },
        ],
      },
      resolvers: {
        'Item.slow': (source: { id: number }, _args, _ctx, info) => {
          if (source.id === 0) {
            info.signal.addEventListener('abort', () => {
              prefixAborted = true;
            });
            return s0Gate.promise;
          }
          return 'ok';
        },
        'Item.req': (source: { id: number }) =>
          source.id === 1 ? s1Fail.promise : Promise.resolve('ok'),
      },
    }),
  );
  await sigStream.next();
  const nextChunk = sigStream.next();
  await Promise.resolve();
  s1Fail.reject(new Error('item1-boom'));
  await Promise.resolve();
  expect(prefixAborted).toBe(false);
  s0Gate.resolve('prefix-ok');
  expect((await nextChunk).value).toMatchObject({
    incremental: [{ id: '0', subPath: [0], items: [{ id: 0, slow: 'prefix-ok', req: 'ok' }] }],
    completed: [{ id: '0', errors: [{ message: 'item1-boom', path: ['items', 1, 'req'] }] }],
    hasNext: false,
  });

  const reqFail = deferredPromise<string>();
  const neverResolves = new Promise<string>(() => {});
  const indexedStream = stream(
    await executeIncrementally({
      schema: batchSchema,
      document: parse('{ items @stream(initialCount: 0) { id optFail req hung } }'),
      root: { items: [{ id: 0 }, { id: 1 }, { id: 2 }] },
      resolvers: {
        'Item.optFail': (source: { id: number }) => {
          if (source.id === 0 || source.id === 2) throw new Error('nullable-fail-' + source.id);
          return 'ok';
        },
        'Item.req': (source: { id: number }) =>
          source.id === 1 ? reqFail.promise : Promise.resolve('ok'),
        'Item.hung': (source: { id: number }) =>
          source.id === 1 ? neverResolves : Promise.resolve('ok'),
      },
    }),
  );
  await indexedStream.next();
  const indexedChunk = indexedStream.next();
  await Promise.resolve();
  reqFail.reject(new Error('item1-req-fail'));
  expect((await indexedChunk).value).toMatchObject({
    incremental: [
      {
        id: '0',
        subPath: [0],
        items: [{ id: 0, optFail: null, req: 'ok', hung: 'ok' }],
        errors: [{ message: 'nullable-fail-0', path: ['items', 0, 'optFail'] }],
      },
    ],
    completed: [{ id: '0', errors: [{ message: 'item1-req-fail', path: ['items', 1, 'req'] }] }],
    hasNext: false,
  });
});

it('tracks intra-stage invalidations in foldTimedOutStage and folds staged children on partial defer timeout', async () => {
  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  const slowHealth = deferredPromise<string>();
  const initialTimeout = executeIncrementally(
    Object.assign(
      {
        schema,
        document: parse('{ viewer { ... @defer { required } ... @defer { bio } } health }'),
        root: { viewer: { required: 1, bio: 'Bio' } },
        resolvers: { 'Query.health': () => slowHealth.promise },
      },
      { [operationDeadline]: deadline },
    ),
  );
  await Promise.resolve();
  deadline.expire();
  const initialResult = await initialTimeout;
  expect('next' in initialResult).toBe(false);
  expect(initialResult).toEqual({
    data: { viewer: null, health: null },
    errors: [
      {
        message: 'The GraphQL operation deadline was exceeded.',
        path: ['health'],
        extensions: { code: 'OPERATION_TIMEOUT' },
      },
      {
        message: 'The GraphQL operation deadline was exceeded.',
        path: ['viewer', 'required'],
        extensions: { code: 'OPERATION_TIMEOUT' },
      },
    ],
  });
  slowHealth.resolve('late');

  const deadline2 = new ExecutionDeadline(undefined, Infinity);
  void deadline2.signal;
  const slowYears = deferredPromise<number>();
  const singleOut = stream(
    await executeIncrementally(
      Object.assign(
        {
          schema,
          document: parse('{ viewer { ... @defer { name years ... @defer { bio } } } }'),
          root: { viewer: { name: 'Ada', bio: 'Bio' } },
          resolvers: { 'Person.years': () => slowYears.promise },
        },
        { [operationDeadline]: deadline2 },
      ),
    ),
  );
  await singleOut.next();
  const read = singleOut.next();
  await Promise.resolve();
  deadline2.expire();
  expect((await read).value).toEqual({
    incremental: [
      {
        id: '0',
        data: { name: 'Ada', years: null, bio: null },
        errors: [
          {
            message: 'The GraphQL operation deadline was exceeded.',
            path: ['viewer', 'years'],
            extensions: { code: 'OPERATION_TIMEOUT' },
          },
          {
            message: 'The GraphQL operation deadline was exceeded.',
            path: ['viewer', 'bio'],
            extensions: { code: 'OPERATION_TIMEOUT' },
          },
        ],
      },
    ],
    completed: [{ id: '0' }],
    hasNext: false,
  });
  slowYears.resolve(1);
});

it('does not treat application errors with OPERATION_TIMEOUT code as deadline timeouts in stream batches', async () => {
  const spoofSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { items: [Item!], box: Box }
      type Item { id: Int!, req: String! }
      type Box { health: String }
    `),
  );
  const appError = Object.assign(new Error('app timeout'), {
    extensions: { code: 'OPERATION_TIMEOUT' },
  });
  const healthGate = deferredPromise<string>();
  const out = stream(
    await executeIncrementally({
      schema: spoofSchema,
      document: parse(
        '{ items @stream(initialCount: 0) { id req } box { ... @defer { health } } }',
      ),
      root: { items: [{ id: 0 }, { id: 1 }], box: {} },
      resolvers: {
        'Item.req': (source: { id: number }) => {
          if (source.id === 1) throw appError;
          return 'ok';
        },
        'Box.health': () => healthGate.promise,
      },
    }),
  );
  await out.next();
  const second = (await out.next()).value as SubsequentIncrementalPayload;
  expect(second.hasNext).toBe(true);
  expect(second.incremental).toEqual([{ id: '0', subPath: [0], items: [{ id: 0, req: 'ok' }] }]);
  expect(second.completed).toMatchObject([
    { id: '0', errors: [{ message: 'app timeout', path: ['items', 1, 'req'] }] },
  ]);
  healthGate.resolve('alive');
  expect((await out.next()).value).toEqual({
    incremental: [{ id: '1', data: { health: 'alive' } }],
    completed: [{ id: '1' }],
    hasNext: false,
  });
});

it('clears stored between-pulls fatal errors on iterator return()', async () => {
  const first = deferredPromise<string>();
  const fatal = new Error('between-pulls fatal');
  let deferredCalls = 0;
  const orig = IncrementalDelivery.prototype.runDeferred;
  const spy = vi.spyOn(IncrementalDelivery.prototype, 'runDeferred').mockImplementation(function (
    this: IncrementalDelivery<unknown>,
    ...args
  ) {
    deferredCalls++;
    if (deferredCalls === 2) return Promise.reject(fatal);
    return orig.apply(this, args);
  });
  try {
    const out = stream(
      await executeIncrementally({
        schema,
        document: parse('{ viewer { ... @defer { bio ... @defer { name } } } }'),
        root: { viewer: { name: 'Ada' } },
        resolvers: { 'Person.bio': () => first.promise },
      }),
    );
    await out.next();
    const read1 = out.next();
    first.resolve('first');
    await read1;
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(await out.return!()).toEqual({ done: true, value: undefined });
    expect(await out.next()).toEqual({ done: true, value: undefined });
  } finally {
    spy.mockRestore();
  }
});

it('fails non-null when an objectLoader resolves to null in a bounded [Item!] stream batch', async () => {
  const loaderSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { items: [Item!] }
      type Item { id: ID! name: String! }
    `),
  );
  const loader = createLoader({
    batch: (keys: readonly string[]) =>
      Promise.resolve(keys.map(key => (key === 'k0' ? { id: '0', name: 'Ada' } : null))),
  });
  const out = await payloads(
    await executeIncrementally({
      schema: loaderSchema,
      document: parse('{ items @stream(initialCount: 0) { id name } }'),
      root: { items: ['k0', 'k1', 'k2'] },
      objectLoaders: {
        Item: { loader, isKey: (value): value is string => typeof value === 'string' },
      },
    }),
  );
  expect(out).toMatchObject([
    {
      data: { items: [] },
      pending: [{ id: '0', path: ['items'] }],
      hasNext: true,
    },
    {
      incremental: [{ id: '0', subPath: [0], items: [{ id: '0', name: 'Ada' }] }],
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'Cannot return null for non-nullable field Query.items.',
              path: ['items', 1],
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);
  expect(out).toHaveLength(2);
});

it('reuses the pending slot of a failed defer for a stream that outlives it', async () => {
  const prunedSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { me: Me other: Other }
      type Me { items: [Row] inner: Inner! }
      type Inner { boom: String! }
      type Row { sideEffect: String nested: String }
      type Other { slow: String }
    `),
  );
  let resolveItem: ((result: IteratorResult<{ id: number }>) => void) | undefined;
  let resolveOther!: (value: string) => void;
  let streamClosed = false;
  let pulls = 0;
  const sideEffect = vi.fn(() => 'ran');
  const nested = vi.fn(() => 'nested');
  const out = await payloads(
    await executeIncrementally(
      {
        schema: prunedSchema,
        document: parse(`{
        me {
          items @stream(initialCount: 0) {
            sideEffect
            ... @defer { nested }
          }
          inner {
            ... @defer { boom }
          }
        }
        other {
          ... @defer { slow }
        }
      }`),
        root: { me: { inner: {} }, other: {} },
        resolvers: {
          'Me.items': () => ({
            [Symbol.asyncIterator]() {
              return {
                next: () => {
                  if (pulls++) return Promise.resolve({ done: true, value: undefined });
                  return new Promise<IteratorResult<{ id: number }>>(resolve => {
                    resolveItem = resolve;
                  });
                },
                return: () => {
                  streamClosed = true;
                  return Promise.resolve({ done: true, value: undefined });
                },
              };
            },
          }),
          'Inner.boom': () =>
            new Promise<string>((_, reject) => {
              setTimeout(() => reject(new Error('me failed')), 5);
            }),
          'Other.slow': () =>
            new Promise<string>(resolve => {
              resolveOther = resolve;
              setTimeout(() => {
                resolveItem?.({ done: false, value: { id: 1 } });
                setTimeout(() => resolveOther('ok'), 15);
              }, 20);
            }),
          'Row.sideEffect': sideEffect,
          'Row.nested': nested,
        },
      },
      { maxPending: 3 },
    ),
  );
  expect(pulls).toBe(2);
  expect(streamClosed).toBe(false);
  expect(sideEffect).toHaveBeenCalledTimes(1);
  expect(nested).toHaveBeenCalledTimes(1);
  const streamPending = out[0].pending!.find(entry => entry.path.join('.') === 'me.items')!;
  const otherPending = out[0].pending!.find(entry => entry.path.join('.') === 'other')!;
  expect(streamPending).toBeDefined();
  expect(otherPending).toBeDefined();
  expect(out[1]).toMatchObject({ completed: [{ errors: [{ message: 'me failed' }] }] });
  expect(out[2]).toEqual({
    pending: [{ id: '3', path: ['me', 'items', 0] }],
    incremental: [{ id: streamPending.id, subPath: [0], items: [{ sideEffect: 'ran' }] }],
    hasNext: true,
  });
  expect(out[3]).toMatchObject({
    incremental: [{ id: '3', data: { nested: 'nested' } }],
    completed: [{ id: '3' }],
  });
  expect(out.at(-1)).toMatchObject({
    incremental: [{ id: otherPending.id, data: { slow: 'ok' } }],
    completed: [{ id: otherPending.id }],
    hasNext: false,
  });
});

it('aborts suffix items immediately when an earlier item fails non-null asynchronously in a [Item!] stream batch', async () => {
  const batchSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Query { items: [Item!] }
      type Item { id: ID! slow: String }
    `),
  );
  let suffixAborted = false;
  let suffixTimer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = performance.now();
  try {
    const out = await payloads(
      await executeIncrementally({
        schema: batchSchema,
        document: parse('{ items @stream(initialCount: 0) { id slow } }'),
        root: { items: [{ id: '0' }, { id: '1' }, { id: '2' }] },
        resolvers: {
          'Item.id': (parent: { id: string }) =>
            parent.id === '1'
              ? new Promise<string>((_, reject) => {
                  setTimeout(() => reject(new Error('item 1 failed')), 5);
                })
              : parent.id,
          'Item.slow': (parent: { id: string }, _args, _ctx, info) => {
            if (parent.id !== '2') return 'fast-' + parent.id;
            return new Promise<string>(resolve => {
              info.signal.addEventListener(
                'abort',
                () => {
                  suffixAborted = true;
                  resolve('aborted');
                },
                { once: true },
              );
              suffixTimer = setTimeout(() => resolve('late'), 5000);
            });
          },
        },
      }),
    );
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(suffixAborted).toBe(true);
    expect(out).toMatchObject([
      {
        data: { items: [] },
        pending: [{ id: '0', path: ['items'] }],
        hasNext: true,
      },
      {
        incremental: [{ id: '0', subPath: [0], items: [{ id: '0', slow: 'fast-0' }] }],
        completed: [
          {
            id: '0',
            errors: [{ message: 'item 1 failed', path: ['items', 1, 'id'] }],
          },
        ],
        hasNext: false,
      },
    ]);
  } finally {
    if (suffixTimer) clearTimeout(suffixTimer);
  }
});

it('delivers settled siblings and staged children of a failed defer in the same batch', async () => {
  const closed = vi.fn(async () => ({ done: true, value: undefined }));
  const unsettledClosed = vi.fn(async () => ({ done: true, value: undefined }));
  const dFail = deferredPromise<number | null>();
  const dSibling = deferredPromise<string>();
  const dOther = deferredPromise<string>();
  const sWait = deferredPromise<IteratorResult<{ name: string }>>();
  const uWait = deferredPromise<IteratorResult<{ name: string }>>();

  const out = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        viewer {
          ... @defer(label: "fail") { required }
          ... @defer(label: "sibling") { name ... @defer(label: "nested") { bio } }
          a: friends @stream(initialCount: 0, label: "s1") { name ... @defer(label: "itemChild") { bio } }
          b: friends @stream(initialCount: 0, label: "s2") { name }
        }
        ... @defer(label: "other") { health }
      }`),
      root: {
        viewer: {
          name: 'Ada',
          bio: 'Bio',
          friends: {
            [Symbol.asyncIterator]: () => {
              let first = true;
              return {
                next: () => {
                  if (first) {
                    first = false;
                    return sWait.promise;
                  }
                  return uWait.promise;
                },
                return: closed,
              };
            },
          },
        },
        health: 'ok',
      },
      resolvers: {
        'Person.required': () => dFail.promise,
        'Person.name': (parent: { name: string }) =>
          parent.name === 'Ada' ? dSibling.promise : parent.name,
        'Person.friends': (_parent, _args, _ctx, info) => {
          if (info.responseKey === 'b') {
            return {
              [Symbol.asyncIterator]: () => ({
                next: () => uWait.promise,
                return: unsettledClosed,
              }),
            };
          }
          let step = 0;
          return {
            [Symbol.asyncIterator]: () => ({
              next: () => (step++ === 0 ? sWait.promise : uWait.promise),
              return: closed,
            }),
          };
        },
        'Query.health': () => dOther.promise,
      },
    }),
  );

  const initial = await out.next();
  expect(initial.done).toBe(false);
  expect(initial.value).toMatchObject({
    hasNext: true,
    pending: [
      { id: '0', path: [], label: 'other' },
      { id: '1', path: ['viewer'], label: 'fail' },
      { id: '2', path: ['viewer'], label: 'sibling' },
      { id: '3', path: ['viewer', 'a'], label: 's1' },
      { id: '4', path: ['viewer', 'b'], label: 's2' },
    ],
  });

  const nextRead = out.next();
  await Promise.resolve();
  dFail.resolve(null);
  dSibling.resolve('Ada');
  dOther.resolve('ok');
  sWait.resolve({ done: false, value: { name: 'Grace' } });

  const second = await nextRead;
  expect(second.done).toBe(false);
  const payload = second.value as SubsequentIncrementalPayload;
  expect(payload.hasNext).toBe(true);
  expect(payload.completed).toMatchObject([
    { id: '1', errors: [{ path: ['viewer', 'required'] }] },
    { id: '2' },
    { id: '0' },
  ]);
  expect(payload.incremental).toEqual([
    { id: '2', data: { name: 'Ada' } },
    { id: '0', data: { health: 'ok' } },
    { id: '3', subPath: [0], items: [{ name: 'Grace' }] },
  ]);
  expect(payload.pending).toEqual([
    { id: '5', path: ['viewer'], label: 'nested' },
    { id: '6', path: ['viewer', 'a', 0], label: 'itemChild' },
  ]);
  expect(closed).not.toHaveBeenCalled();
  await out.return!();
  expect(closed).toHaveBeenCalledTimes(1);
  expect(unsettledClosed).toHaveBeenCalledTimes(1);
});

it('keeps a stream running beside unsettled and failed defers', async () => {
  const rotateSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Inner { req: Int! }
      type Box { friends: [Int] inner: Inner! }
      type Other { health: String }
      type Query { box: Box other: Other }
    `),
  );
  const slowOther = deferredPromise<string>();
  const innerDefer = deferredPromise<number | null>();
  const streamPull = vi.fn(() => ({ done: false as const, value: 1 }));
  const streamClose = vi.fn(() => ({ done: true as const, value: undefined }));

  const output = stream(
    await executeIncrementally({
      schema: rotateSchema,
      document: parse(`{
        other { ... @defer(label: "other") { health } }
        box {
          friends @stream(initialCount: 0, label: "s")
          inner { ... @defer(label: "d") { req } }
        }
      }`),
      root: {
        other: {},
        box: {
          friends: {
            [Symbol.iterator]: () => ({
              next: streamPull,
              return: streamClose,
            }),
          },
          inner: {},
        },
      },
      resolvers: {
        'Inner.req': () => innerDefer.promise,
        'Other.health': () => slowOther.promise,
      },
    }),
  );

  expect((await output.next()).value).toMatchObject({
    hasNext: true,
    pending: [
      { id: '0', path: ['other'], label: 'other' },
      { id: '1', path: ['box', 'friends'], label: 's' },
      { id: '2', path: ['box', 'inner'], label: 'd' },
    ],
  });
  const firstBatch = await output.next();
  expect(firstBatch.value).toMatchObject({
    hasNext: true,
    incremental: [{ id: '1', subPath: [0] }],
  });
  expect(streamPull).toHaveBeenCalledTimes(64);

  innerDefer.resolve(null);
  const frames: SubsequentIncrementalPayload[] = [];
  while (!frames.some(frame => frame.completed)) frames.push((await output.next()).value);
  expect(frames.flatMap(frame => frame.completed ?? [])).toMatchObject([
    { id: '2', errors: [{ path: ['box', 'inner', 'req'] }] },
  ]);
  const seen = 64 * frames.filter(frame => frame.incremental).length + 64;
  expect((await output.next()).value).toMatchObject({
    hasNext: true,
    incremental: [{ id: '1', subPath: [seen], items: expect.arrayContaining([1]) }],
  });
  expect(streamPull.mock.calls.length).toBeGreaterThanOrEqual(seen + 64);
  expect(streamClose).not.toHaveBeenCalled();
  slowOther.resolve('ok');
  let healthy = (await output.next()).value;
  while (!healthy.completed) healthy = (await output.next()).value;
  expect(healthy).toMatchObject({
    hasNext: true,
    incremental: expect.arrayContaining([{ id: '0', data: { health: 'ok' } }]),
    completed: [{ id: '0' }],
  });
  await output.return!();
  expect(streamClose).toHaveBeenCalledTimes(1);

  const scaleSchema = withIncrementalDirectives(
    buildTestSchema(`
      type Item { a: Int req: Int! nums: [Int] }
      type Other { slow: Int }
      type Query { items: [Item] other: Other }
    `),
  );
  const failingCount = 2_000;
  const failingOut = await payloads(
    await executeIncrementally(
      {
        schema: scaleSchema,
        document: parse('{ items { a ... @defer { req } } }'),
        root: { items: Array.from({ length: failingCount }, (_, a) => ({ a })) },
        resolvers: {
          'Item.req': () => {
            throw new Error('boom');
          },
        },
      },
      { maxPending: Infinity },
    ),
  );
  const completedCount = failingOut
    .slice(1)
    .reduce(
      (sum, part) => sum + ((part as SubsequentIncrementalPayload).completed?.length ?? 0),
      0,
    );
  expect(completedCount).toBe(failingCount);

  const otherReady = deferredPromise<number>();
  const streamCount = 2_000;
  const streamOut = stream(
    await executeIncrementally(
      {
        schema: scaleSchema,
        document: parse(
          '{ other { ... @defer { slow } } items { a nums @stream(initialCount: 0) } }',
        ),
        root: {
          other: {},
          items: Array.from({ length: streamCount }, (_, a) => ({ a, nums: [a] })),
        },
        resolvers: { 'Other.slow': () => otherReady.promise },
      },
      { maxPending: Infinity },
    ),
  );
  const initStream = await streamOut.next();
  expect((initStream.value as { pending: unknown[] }).pending).toHaveLength(streamCount + 1);
  let streamedItems = 0;
  let completedStreams = 0;
  for (let i = 0; i < 2; i++) {
    const part = (await streamOut.next()).value as SubsequentIncrementalPayload;
    streamedItems += part.incremental?.length ?? 0;
    completedStreams += part.completed?.length ?? 0;
  }
  expect(streamedItems).toBe(streamCount);
  expect(completedStreams).toBe(streamCount);
  otherReady.resolve(42);
  const last = (await streamOut.next()).value as SubsequentIncrementalPayload;
  expect(last).toEqual({
    hasNext: false,
    incremental: [{ id: '0', data: { slow: 42 } }],
    completed: [{ id: '0' }],
  });
});

it('does not invoke a late stream value getter when closed before the deadline or aborted inside next()', async () => {
  const deadline = new ExecutionDeadline(undefined, performance.now() + 60_000);
  const pull = deferredPromise<IteratorResult<unknown>>();
  const lateGetter = vi.fn(() => 42);
  try {
    const output = stream(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream }'),
        root: {
          loose: {
            [Symbol.asyncIterator]: () => ({
              next: () => pull.promise,
              return: async () => ({ done: true, value: undefined }),
            }),
          },
        },
        ...{ [operationDeadline]: deadline },
      }),
    );
    await output.next();
    const pendingPatch = output.next();
    await new Promise(resolve => setTimeout(resolve, 0));
    await output.return!();
    expect(await pendingPatch).toEqual({ done: true, value: undefined });
    deadline.expire();
    pull.resolve({
      done: false,
      get value() {
        return lateGetter();
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(lateGetter).not.toHaveBeenCalled();
  } finally {
    deadline.stop();
  }

  const controller = new AbortController();
  const syncGetter = vi.fn(() => 99);
  const syncDeadline = new ExecutionDeadline(controller.signal, performance.now() + 60_000);
  try {
    const output = stream(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream }'),
        signal: controller.signal,
        root: {
          loose: {
            [Symbol.asyncIterator]: () => ({
              next() {
                controller.abort('stop');
                return Promise.resolve({
                  done: false,
                  get value() {
                    return syncGetter();
                  },
                });
              },
              return: async () => ({ done: true, value: undefined }),
            }),
          },
        },
        ...{ [operationDeadline]: syncDeadline },
      }),
    );
    await output.next();
    expect(await output.next()).toEqual({ done: true, value: undefined });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(syncGetter).not.toHaveBeenCalled();
  } finally {
    syncDeadline.stop();
  }

  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const clockPull = deferredPromise<IteratorResult<unknown>>();
  const clockGetter = vi.fn(() => 77);
  const clockDeadline = new ExecutionDeadline(undefined, 10);
  try {
    const output = stream(
      await executeIncrementally({
        schema,
        document: parse('{ loose @stream }'),
        root: {
          loose: {
            [Symbol.asyncIterator]: () => ({
              next: () => clockPull.promise,
              return: async () => ({ done: true, value: undefined }),
            }),
          },
        },
        ...{ [operationDeadline]: clockDeadline },
      }),
    );
    await output.next();
    const pendingPatch = output.next();
    await new Promise(resolve => setTimeout(resolve, 0));
    clock.mockReturnValue(20);
    await output.return!();
    expect(await pendingPatch).toEqual({ done: true, value: undefined });
    clockPull.resolve({
      done: false,
      get value() {
        return clockGetter();
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(clockGetter).not.toHaveBeenCalled();
  } finally {
    clockDeadline.stop();
    clock.mockRestore();
  }
});

it('observes a parked async stream pull once when deadline expires via timeout() but skips it on caller return()', async () => {
  const makeParkedSource = (pull: ReturnType<typeof deferredPromise<IteratorResult<unknown>>>) => {
    let calls = 0;
    return {
      [Symbol.iterator]: () => ({
        next() {
          if (calls++ === 0) return { done: false, value: 1 };
          return pull.promise as unknown as IteratorResult<unknown>;
        },
        return: () => ({ done: true, value: undefined }),
      }),
    };
  };

  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const deadline = new ExecutionDeadline(undefined, performance.now() + 60_000);
    const pull = deferredPromise<IteratorResult<unknown>>();
    const lateGetter = vi.fn(() => Promise.reject(new Error('parked-timeout-reject')));
    try {
      const output = stream(
        await executeIncrementally({
          schema,
          document: parse('{ loose @stream(initialCount: 0) }'),
          root: { loose: makeParkedSource(pull) },
          ...{ [operationDeadline]: deadline },
        }),
      );
      await output.next();
      expect((await output.next()).value).toEqual({
        incremental: [{ id: '0', subPath: [0], items: [1] }],
        hasNext: true,
      });
      deadline.expire();
      expect((await output.next()).value).toMatchObject({
        completed: [
          { id: '0', errors: [{ path: ['loose', 1], extensions: { code: 'OPERATION_TIMEOUT' } }] },
        ],
        hasNext: false,
      });
      pull.resolve({
        done: false,
        get value() {
          return lateGetter();
        },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(lateGetter).toHaveBeenCalledTimes(1);
    } finally {
      deadline.stop();
    }

    const cancelDeadline = new ExecutionDeadline(undefined, performance.now() + 60_000);
    const cancelPull = deferredPromise<IteratorResult<unknown>>();
    const cancelGetter = vi.fn(() => 99);
    try {
      const output = stream(
        await executeIncrementally({
          schema,
          document: parse('{ loose @stream(initialCount: 0) }'),
          root: { loose: makeParkedSource(cancelPull) },
          ...{ [operationDeadline]: cancelDeadline },
        }),
      );
      await output.next();
      expect((await output.next()).value).toEqual({
        incremental: [{ id: '0', subPath: [0], items: [1] }],
        hasNext: true,
      });
      await output.return!();
      cancelDeadline.expire();
      cancelPull.resolve({
        done: false,
        get value() {
          return cancelGetter();
        },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(cancelGetter).not.toHaveBeenCalled();
    } finally {
      cancelDeadline.stop();
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(leaked).toEqual([]);
});

it('observes late initialCount stream pull once when deadline wins and skips getter on abort', async () => {
  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const deadline = new ExecutionDeadline(undefined, performance.now() + 60_000);
    const pull = deferredPromise<IteratorResult<unknown>>();
    const timeoutGetter = vi.fn(() => Promise.reject(new Error('initial-timeout-reject')));
    try {
      const pendingResult = executeIncrementally({
        schema,
        document: parse('{ loose @stream(initialCount: 1) }'),
        root: {
          loose: {
            [Symbol.asyncIterator]: () => ({
              next: () => pull.promise,
              return: async () => ({ done: true, value: undefined }),
            }),
          },
        },
        ...{ [operationDeadline]: deadline },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      deadline.expire();
      expect(await pendingResult).toMatchObject({
        data: { loose: null },
        errors: [{ path: ['loose'], extensions: { code: 'OPERATION_TIMEOUT' } }],
      });
      pull.resolve({
        done: false,
        get value() {
          return timeoutGetter();
        },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(timeoutGetter).toHaveBeenCalledTimes(1);
    } finally {
      deadline.stop();
    }

    const controller = new AbortController();
    const abortPull = deferredPromise<IteratorResult<unknown>>();
    const abortGetter = vi.fn(() => 99);
    const pendingAbort = executeIncrementally({
      schema,
      document: parse('{ loose @stream(initialCount: 1) }'),
      signal: controller.signal,
      root: {
        loose: {
          [Symbol.asyncIterator]: () => ({
            next: () => abortPull.promise,
            return: async () => ({ done: true, value: undefined }),
          }),
        },
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort('stop');
    expect(await pendingAbort).toEqual({
      data: null,
      errors: [{ message: 'Execution was aborted.' }],
    });
    abortPull.resolve({
      done: false,
      get value() {
        return abortGetter();
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(abortGetter).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(leaked).toEqual([]);
});
