// @ref LLP 0010#overlapping-fragments
import { setImmediate as turn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { deferredPromise } from '../../../../verification/helpers/deferred';
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { fragmentArgumentsOption, resolveFeatures } from '@gqqql/ast/internal';
import { parse } from '@gqqql/query-parser';
import { parseWithFragmentArguments } from '@gqqql/query-parser/internal';
import { profileSchemaFromSDL, withIncrementalDirectives } from '@gqqql/schema/internal';
import { parseSchema } from '@gqqql/schema-parser';
import { InputPlan } from '@gqqql/values/internal';
import { expect, it, vi } from 'vitest';
import { deadlineExceeded, ExecutionDeadline, operationDeadline } from '../deadline';
import { Engine } from '../engine';
import {
  executeIncrementally,
  getSelection,
  type IncrementalExecutionResult,
  type IncrementalPayload,
} from '../index';

const sdl = `
  type Query {
    a: Int
    b: Int
    c: Int
    slow: Int
    other: Int
    required: Int!
    argued(n: Int): Int
    box: Box
    rows: [Box!]
    optionalRows: [Box]
  }
  type Box { id: Int a: Int b: Int slow: Int required: Int! box: Box rows: [Box!] items: [Int] }
`;
const schema = withIncrementalDirectives(buildTestSchema(sdl));

function stream(result: IncrementalExecutionResult): AsyncIterableIterator<IncrementalPayload> {
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  return result;
}

async function payloads(result: IncrementalExecutionResult): Promise<IncrementalPayload[]> {
  const values: IncrementalPayload[] = [];
  for await (const value of stream(result)) values.push(value);
  return values;
}

const timeout = (...path: (string | number)[]) => ({
  message: 'The GraphQL operation deadline was exceeded.',
  extensions: { code: 'OPERATION_TIMEOUT' },
  path,
});

it('reserves the fragments of one position together and collects the rest inline', async () => {
  const document = parse(`{
    rows {
      id
      ... @defer(label: "F") { id a slow }
      ... @defer(label: "G") { b slow }
    }
  }`);
  const rows = [
    { id: 0, a: 1, b: 2 },
    { id: 1, a: 3, b: 4 },
  ];
  for (const maxPending of [0, 1, 2, 3, 4]) {
    const slow = vi.fn(async () => 9);
    const result = await executeIncrementally(
      { schema, document, root: { rows }, resolvers: { 'Box.slow': slow } },
      { maxPending },
    );
    const staged = Math.floor(maxPending / 2);
    const inline = rows.map(row => ({ ...row, slow: 9 }));
    expect(slow.mock.calls.length).toBe(rows.length - staged);
    if (!staged) {
      expect(result).toEqual({ data: { rows: inline } });
      continue;
    }
    const [initial, ...rest] = await payloads(result);
    expect(initial.data).toEqual({
      rows: rows.map((row, index) => (index < staged ? { id: row.id } : inline[index])),
    });
    expect(initial.pending).toHaveLength(staged * 2);
    expect(rest.flatMap(payload => payload.completed ?? [])).toHaveLength(staged * 2);
    expect(slow).toHaveBeenCalledTimes(rows.length);
  }
});

it('splits fragments nested in an inlined position without announcing them', async () => {
  const result = await executeIncrementally(
    {
      schema,
      document: parse(`{
        ... @defer(label: "F") { a box { id ... @defer(label: "N") { id a } } }
        ... @defer(label: "G") { a box { id ... @defer(label: "M") { b } } }
      }`),
      root: { a: 1, box: { id: 2, a: 3, b: 4 } },
    },
    { maxPending: 2 },
  );
  const [initial, ...rest] = await payloads(result);
  expect(initial.pending).toHaveLength(2);
  const patches = rest.flatMap(payload => payload.incremental ?? []);
  const merged: Record<string, unknown> = {};
  for (const patch of patches) {
    const target = (patch.subPath ?? []).reduce<any>((value, key) => value[key], merged);
    Object.assign(target, (patch as { data: object }).data);
  }
  expect(merged).toEqual({ a: 1, box: { id: 2, a: 3, b: 4 } });
});

it('falls back to one inline result beyond the overlap limit', async () => {
  const fragments = Array.from({ length: 70 }, (_, i) => `... @defer(label: "D${i}") { a b }`);
  const read = vi.fn(() => 1);
  expect(
    await executeIncrementally({
      schema,
      document: parse(`{ ${fragments.join(' ')} a }`),
      resolvers: { 'Query.a': read, 'Query.b': () => 2 },
    }),
  ).toEqual({ data: { a: 1, b: 2 } });
  expect(read).toHaveBeenCalledTimes(1);
});

it('resolves a shared list field in one batch', async () => {
  const batch = vi.fn((_field, parents: readonly unknown[]) =>
    parents.map(parent => (parent as { id: number }).id * 10),
  );
  const [initial, ...rest] = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        rows { id }
        ... @defer(label: "F") { rows { id slow } }
        ... @defer(label: "G") { rows { slow } }
      }`),
      root: { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] },
      batchResolvers: { 'Box.slow': batch },
    }),
  );
  expect(initial.data).toEqual({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  expect(rest).toEqual([
    {
      incremental: [1, 2, 3].map((id, index) => ({
        id: '0',
        subPath: ['rows', index],
        data: { slow: id * 10 },
      })),
      completed: [{ id: '0' }, { id: '1' }],
      hasNext: false,
    },
  ]);
  expect(batch).toHaveBeenCalledTimes(1);
});

it('cancels work only once no live fragment selects it', async () => {
  const gate = deferredPromise<number>();
  const signals: Record<string, AbortSignal> = {};
  const wait =
    (name: string) => (_parent: unknown, _args: unknown, _context: unknown, field: any) => {
      signals[name] = field.signal;
      return gate.promise;
    };
  const out = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { slow a required }
        ... @defer(label: "G") { slow }
      }`),
      resolvers: {
        'Query.slow': wait('shared'),
        'Query.a': wait('own'),
        'Query.required': () => Promise.reject(new Error('failed')),
      },
    }),
  );
  await out.next();
  expect((await out.next()).value).toMatchObject({
    completed: [{ id: '0', errors: [{ message: 'failed', path: ['required'] }] }],
    hasNext: true,
  });
  expect(signals.own.aborted).toBe(true);
  expect(signals.shared.aborted).toBe(false);
  gate.resolve(1);
  expect((await out.next()).value).toEqual({
    incremental: [{ id: '1', data: { slow: 1 } }],
    completed: [{ id: '1' }],
    hasNext: false,
  });
});

it('aborts shared work and closes its streams when the consumer returns', async () => {
  const gate = deferredPromise<number>();
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
  let signal: AbortSignal | undefined;
  const out = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { box { items @stream(initialCount: 0, label: "S") } }
        ... @defer(label: "G") { box { id slow } }
      }`),
      root: {
        box: {
          id: 1,
          items: {
            [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: close }),
          },
        },
      },
      resolvers: {
        'Box.slow': (_parent, _args, _context, field) => {
          signal = field.signal;
          return gate.promise;
        },
      },
    }),
  );
  await out.next();
  const second = (await out.next()).value;
  expect(second).toMatchObject({ completed: [{ id: '0' }], hasNext: true });
  await out.return!();
  expect(close).toHaveBeenCalledTimes(1);
  expect(signal?.aborted).toBe(true);
  gate.resolve(1);
  expect(await out.next()).toEqual({ done: true, value: undefined });
});

it.each(['during', 'before'])('reports a deadline once per field %s a read', async timing => {
  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  const gate = deferredPromise<number>();
  const request = {
    schema,
    document: parse(`{
      ... @defer(label: "H") { slow required }
      ... @defer(label: "F") { a slow }
      ... @defer(label: "G") { slow b }
    }`),
    root: { a: 1, b: 2 },
    resolvers: { 'Query.slow': () => gate.promise, 'Query.required': () => gate.promise },
    [operationDeadline]: deadline,
  };
  const out = stream(await executeIncrementally(request));
  await out.next();
  if (timing === 'before') deadline.expire();
  const read = out.next();
  await new Promise(resolve => setImmediate(resolve));
  deadline.expire();
  const final = (await read).value as IncrementalPayload;
  expect(final.hasNext).toBe(false);
  expect(final.completed).toHaveLength(3);
  expect(final.completed).toEqual(
    expect.arrayContaining([{ id: '0', errors: [timeout('required')] }, { id: '1' }, { id: '2' }]),
  );
  const patches = final.incremental ?? [];
  const unstarted = timing === 'before' ? ['a', 'b'] : [];
  expect(patches.flatMap(patch => patch.errors ?? [])).toHaveLength(1 + unstarted.length);
  expect(patches.flatMap(patch => patch.errors ?? [])).toEqual(
    expect.arrayContaining(['slow', ...unstarted].map(name => timeout(name))),
  );
  expect(Object.assign({}, ...patches.map(patch => (patch as { data: object }).data))).toEqual(
    unstarted.length ? { a: null, b: null, slow: null } : { a: 1, b: 2, slow: null },
  );
  gate.resolve(1);
  expect((await out.next()).done).toBe(true);
});

it('completes fragments nested in a shared object when the deadline expires', async () => {
  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  const gate = deferredPromise<number>();
  const request = {
    schema,
    document: parse(`{
      box { id }
      ... @defer(label: "F") { box { id a ... @defer(label: "N") { b slow } } }
      ... @defer(label: "G") { box { a } slow }
    }`),
    root: { box: { id: 1, a: 2, b: 3 } },
    resolvers: { 'Query.slow': () => gate.promise, 'Box.slow': () => gate.promise },
    [operationDeadline]: deadline,
  };
  const out = stream(await executeIncrementally(request));
  await out.next();
  const read = out.next();
  await new Promise(resolve => setImmediate(resolve));
  deadline.expire();
  const frames = [(await read).value as IncrementalPayload];
  for await (const frame of out) frames.push(frame);
  const announced = new Set(['0', '1', ...frames.flatMap(f => f.pending ?? []).map(p => p.id)]);
  expect(
    frames
      .flatMap(frame => frame.completed ?? [])
      .map(({ id }) => id)
      .sort(),
  ).toEqual([...announced].sort());
  expect(frames.at(-1)?.hasNext).toBe(false);
  gate.resolve(1);
});

it('completes every fragment when the field error limit is reached', async () => {
  const [, ...rest] = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { a b c }
        ... @defer(label: "G") { b slow }
      }`),
      resolvers: {
        'Query.a': () => Promise.reject(new Error('a')),
        'Query.b': () => Promise.reject(new Error('b')),
        'Query.c': () => Promise.reject(new Error('c')),
        'Query.slow': () => new Promise(() => {}),
      },
      maxFieldErrors: 2,
    }),
  );
  expect(rest.at(-1)).toMatchObject({
    completed: [
      { id: '0', errors: [{ extensions: { code: 'OPERATION_LIMIT_EXCEEDED' } }] },
      { id: '1', errors: [{ extensions: { code: 'OPERATION_LIMIT_EXCEEDED' } }] },
    ],
    hasNext: false,
  });
});

it('keeps a fragment argument error inside its fragment', async () => {
  const [initial, ...rest] = await payloads(
    await executeIncrementally({
      schema: profileSchemaFromSDL(
        parseSchema(sdl),
        resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
      ),
      document: parseWithFragmentArguments(`
        query($x: Int) {
          a
          ... @defer(label: "F") { a ...Argued(n: $x) }
          ... @defer(label: "G") { a b }
        }
        fragment Argued($n: Int! = 1) on Query { argued(n: $n) }
      `),
      root: { a: 1, b: 2 },
      variables: { x: null },
    }),
  );
  expect(initial.data).toEqual({ a: 1 });
  expect(rest.flatMap(payload => payload.incremental ?? [])).toEqual([{ id: '1', data: { b: 2 } }]);
  expect(rest.flatMap(payload => payload.completed ?? [])).toEqual(
    expect.arrayContaining([
      { id: '0', errors: [expect.objectContaining({ extensions: { inputPath: ['n'] } })] },
      { id: '1' },
    ]),
  );
});

it('shows resolvers every field that a shared object selects', async () => {
  const names: string[][] = [];
  await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { box { id box { a } } }
        ... @defer(label: "G") { box { b ... @defer(label: "N") { slow } } }
      }`),
      resolvers: {
        'Query.box': (_parent, _args, _context, field) => {
          names.push([...getSelection(field).names()].sort());
          return { id: 1, b: 2, slow: 3, box: { a: 4 } };
        },
      },
    }),
  );
  expect(names).toEqual([['b', 'box', 'id', 'slow']]);
});

it('ends the delivery when shared work rejects internally', async () => {
  const fatal = new Error('internal');
  const run = vi
    .spyOn(Engine.prototype, 'runOverlap')
    .mockImplementationOnce(() => Promise.reject(fatal));
  try {
    const out = stream(
      await executeIncrementally({
        schema,
        document: parse('{ ... @defer(label: "F") { a b } ... @defer(label: "G") { a } }'),
        root: { a: 1, b: 2 },
      }),
    );
    await out.next();
    await expect(out.next()).rejects.toBe(fatal);
    expect((await out.next()).done).toBe(true);
  } finally {
    run.mockRestore();
  }
});

const tagged = `
  directive @defer(if: Boolean! = true, label: String, extra: Tag) on FRAGMENT_SPREAD | INLINE_FRAGMENT
  scalar Tag
  ${sdl}
`;

it('coerces a custom fragment directive once when it fails', async () => {
  const coerceLiteral = vi.fn(() => {
    if (coerceLiteral.mock.calls.length === 1) throw new Error('first');
    return 'x';
  });
  const a = vi.fn(() => 1);
  const [initial, ...rest] = await payloads(
    await executeIncrementally({
      schema: withIncrementalDirectives(buildTestSchema(tagged)),
      document: parse(`{
        a
        ... @defer(label: "F") { a ... @defer(extra: "x", label: "N") { b } }
      }`),
      scalars: new Map([['Tag', { coerceLiteral }]]),
      root: { a, b: 2 },
      validate: false,
    }),
  );
  expect(initial).toEqual({
    data: { a: 1 },
    pending: [{ id: '0', path: [], label: 'F' }],
    hasNext: true,
  });
  expect(rest).toEqual([
    { hasNext: false, completed: [{ id: '0', errors: [expect.objectContaining({})] }] },
  ]);
  expect(coerceLiteral).toHaveBeenCalledOnce();
  expect(a).toHaveBeenCalledOnce();
});

it('coerces a custom fragment directive once for equal merged selections', async () => {
  const coerceLiteral = vi.fn(() => {
    if (coerceLiteral.mock.calls.length > 1) throw new Error('again');
    return 'x';
  });
  const box = { box: { a: 1, b: 2, id: 3 } };
  const values = await payloads(
    await executeIncrementally({
      schema: withIncrementalDirectives(buildTestSchema(tagged)),
      document: parse(`{
        x: box { ...A }
        y: box { ...A }
        ... @defer { x: box { ...B } y: box { ...B } }
      }
      fragment A on Box { box { a ... @defer(extra: "x") { id } } }
      fragment B on Box { box { b } }`),
      scalars: new Map([['Tag', { coerceLiteral }]]),
      root: { box },
      validate: false,
    }),
  );
  expect(values[0].data).toEqual({ x: { box: { a: 1 } }, y: { box: { a: 1 } } });
  expect(
    values.flatMap(value => value.incremental ?? []).map(patch => 'data' in patch && patch.data),
  ).toEqual(expect.arrayContaining([{ b: 2 }, { b: 2 }, { id: 3 }, { id: 3 }]));
  expect(coerceLiteral).toHaveBeenCalledOnce();
});

it('coerces a custom fragment directive once when a position overflows', async () => {
  for (const maxPending of [0, 1, 2]) {
    const coerceLiteral = vi.fn(() => {
      if (coerceLiteral.mock.calls.length > 1) throw new Error('again');
      return 'x';
    });
    const result = await executeIncrementally(
      {
        schema: withIncrementalDirectives(buildTestSchema(tagged)),
        document: parse('{ rows { a ... @defer(extra: "x") { a b } } }'),
        scalars: new Map([['Tag', { coerceLiteral }]]),
        root: {
          rows: [
            { a: 1, b: 2 },
            { a: 3, b: 4 },
          ],
        },
        validate: false,
      },
      { maxPending },
    );
    const initial = 'next' in result ? (await payloads(result))[0] : result;
    expect(initial.data).toEqual({
      rows: [
        maxPending > 0 ? { a: 1 } : { a: 1, b: 2 },
        maxPending > 1 ? { a: 3 } : { a: 3, b: 4 },
      ],
    });
    expect(coerceLiteral).toHaveBeenCalledOnce();
  }
});

it('fails only the position whose inline collection fails', async () => {
  const [initial, ...rest] = await payloads(
    await executeIncrementally(
      {
        schema,
        document: parse(`query($on: Boolean) {
          optionalRows { a ... @defer(label: "F") { a ... @defer(if: $on) { b } } }
        }`),
        root: { optionalRows: [{ a: 1 }, { a: 2 }] },
        variables: { on: null },
      },
      { maxPending: 1 },
    ),
  );
  expect(initial).toEqual({
    data: { optionalRows: [{ a: 1 }, null] },
    errors: [expect.objectContaining({ path: ['optionalRows', 1] })],
    pending: [{ id: '0', path: ['optionalRows', 0], label: 'F' }],
    hasNext: true,
  });
  expect(rest).toEqual([
    { hasNext: false, completed: [{ id: '0', errors: [expect.objectContaining({})] }] },
  ]);
});

it('returns the reservation of a fragment found beneath a failed one', async () => {
  const values = await payloads(
    await executeIncrementally(
      {
        schema,
        document: parse(`{
          ... @defer(label: "F") { required box { a ... @defer(label: "N") { b } } }
          ... @defer(label: "G") { box { id items @stream(label: "S") } }
        }`),
        root: {
          required: null,
          box: async () => ({
            a: 1,
            b: 2,
            id: 3,
            async *items() {
              yield 4;
            },
          }),
        },
      },
      { maxPending: 3 },
    ),
  );
  expect(values.flatMap(value => value.pending ?? []).map(({ label }) => label)).toEqual([
    'F',
    'G',
    'S',
  ]);
  expect(values.flatMap(value => value.incremental ?? [])).toContainEqual(
    expect.objectContaining({ items: [4] }),
  );
});

it('runs shared work within the concurrency cap and without another pull', async () => {
  const gate = deferredPromise<void>();
  let active = 0;
  let peak = 0;
  const b = vi.fn(async () => {
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return 2;
  });
  const out = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        rows { a ... @defer(label: "N") { b } }
        ... @defer(label: "F") { rows { b } }
      }`),
      root: { rows: Array.from({ length: 200 }, () => ({ a: 1, b })) },
    }),
  );
  await out.next();
  const next = out.next();
  await new Promise(resolve => setTimeout(resolve));
  expect(b).toHaveBeenCalledTimes(64);
  gate.resolve();
  const values: IncrementalPayload[] = [(await next).value];
  await vi.waitFor(() => expect(b).toHaveBeenCalledTimes(200));
  for await (const value of out) values.push(value);
  expect(peak).toBe(64);
  expect(values.flatMap(value => value.completed ?? [])).toHaveLength(201);
  expect(
    new Set(
      values.flatMap(value => value.incremental ?? []).map(patch => JSON.stringify(patch.data)),
    ).size,
  ).toBe(1);
});

it('announces a fragment once when a named fragment is reached twice', async () => {
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`
        { box { ...S } ... @defer(label: "F") { box { ...S } b } }
        fragment S on Box { a ... @defer(label: "N") { b } }
      `),
      root: { b: 1, box: { a: 1, b: 2 } },
    }),
  );
  expect(
    values
      .flatMap(value => value.pending ?? [])
      .map(({ label }) => label)
      .sort(),
  ).toEqual(['F', 'N']);
  expect(values.flatMap(value => value.incremental ?? [])).toHaveLength(2);
});

it('continues below a deeply nested position', async () => {
  const depth = 5000;
  let box: Record<string, unknown> = { a: 1, b: 2 };
  for (let i = 0; i < depth; i++) box = { box };
  let source = 'query { ...F0 }';
  for (let i = 0; i < depth; i++) {
    source += ` fragment F${i} on ${i ? 'Box' : 'Query'} { box { ...F${i + 1} } }`;
  }
  source += ` fragment F${depth} on Box { a ... @defer { a b } }`;
  const [, last] = await payloads(
    await executeIncrementally({ schema, document: parse(source), root: box }),
  );
  expect(last.incremental).toEqual([{ id: '0', data: { b: 2 } }]);
});

it('delivers shared fields of the items before a failed one', async () => {
  const row = { a: 1, b: 2, required: 3 };
  const sources: Record<string, () => unknown> = {
    'null item': () => [row, null],
    'failed item': () => [row, { a: 1, b: 2, required: null }],
    'late failed item': () => [row, { a: 1, b: 2, required: async () => null }],
    *'failed source'() {
      yield row;
      throw new Error('source');
    },
    async *'failed async source'() {
      yield row;
      throw new Error('source');
    },
  };
  for (const [name, rows] of Object.entries(sources)) {
    for (const maxPending of [1000, 1]) {
      const values = await payloads(
        await executeIncrementally(
          {
            schema,
            document: parse(`{
              rows @stream(initialCount: 0) { a required ... @defer(label: "F") { a b } }
            }`),
            root: { rows },
          },
          { maxPending },
        ),
      );
      const patches = values.flatMap(value => value.incremental ?? []);
      const completed = values.flatMap(value => value.completed ?? []);
      expect(
        completed.filter(({ errors }) => errors),
        name,
      ).toHaveLength(1);
      expect(patches, name).toEqual(
        maxPending === 1
          ? [{ id: '0', subPath: [0], items: [{ a: 1, required: 3, b: 2 }] }]
          : [
              { id: '0', subPath: [0], items: [{ a: 1, required: 3 }] },
              { id: '1', data: { b: 2 } },
            ],
      );
      expect(completed, name).toHaveLength(maxPending === 1 ? 1 : 2);
    }
  }
});

it('unwinds long chains of fragments without a pending field of their own', async () => {
  const depth = 5000;
  let box: Record<string, unknown> = { a: 1, b: 2 };
  for (let i = 0; i < depth; i++) box = { box };
  for (const required of ['', 'required']) {
    let source = `query { ...A0 ... @defer(label: "F") { ${required} ...B0 } }`;
    for (let i = 0; i < depth; i++) {
      const type = i ? 'Box' : 'Query';
      source += ` fragment A${i} on ${type} { box { ...A${i + 1} } }`;
      source += ` fragment B${i} on ${type} { ... @defer { box { ...B${i + 1} } } }`;
    }
    source += ` fragment A${depth} on Box { a } fragment B${depth} on Box { b }`;
    const values = await payloads(
      await executeIncrementally({
        schema,
        document: parse(source),
        root: { ...box, required: null },
      }),
    );
    expect(values.flatMap(value => value.pending ?? [])).toHaveLength(1);
    expect(values.flatMap(value => value.incremental ?? []).map(patch => patch.data)).toEqual(
      required ? [] : [{ b: 2 }],
    );
  }
});

it('continues started fragments between pulls', async () => {
  const box = deferredPromise<unknown>();
  const child = vi.fn(() => 1);
  const out = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { box { a } }
        ... @defer(label: "G") { box { b } }
        ... @defer(label: "H") { c }
      }`),
      root: { box: () => box.promise, c: 3 },
    }),
  );
  await out.next();
  expect((await out.next()).value.completed).toEqual([{ id: '2' }]);
  box.resolve({ a: child, b: child });
  await vi.waitFor(() => expect(child).toHaveBeenCalledTimes(2));
  await out.return!();
});

it('gives slots freed by other work to started fragments', async () => {
  const gate = deferredPromise<void>();
  const other = deferredPromise<number>();
  const b = vi.fn(() => gate.promise);
  const rows = Array.from({ length: 200 }, () => ({ a: 1, b }));
  const out = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        box { ... @defer(label: "O") { slow } ... @defer(label: "S") { a } }
        shared: box { rows { a ... @defer(label: "N") { b } } ... @defer(label: "F") { rows { b } } }
      }`),
      root: { box: { a: 1, slow: () => other.promise, rows } },
    }),
  );
  await out.next();
  await out.next();
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(b).toHaveBeenCalledTimes(63);
  other.resolve(1);
  await vi.waitFor(() => expect(b).toHaveBeenCalledTimes(64));
  gate.resolve();
  await out.return!();
});

it('announces a fragment once when spreads pass equal arguments', async () => {
  const values = await payloads(
    await executeIncrementally({
      schema: profileSchemaFromSDL(
        parseSchema(sdl.replace('argued(n: Int)', 'argued(n: [Int])')),
        resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
      ),
      document: parseWithFragmentArguments(`
        { ...S(n: [1]) ... @defer(label: "F") { a ...S(n: [1]) b } }
        fragment S($n: [Int]) on Query { a ... @defer(label: "N") { argued(n: $n) } }
      `),
      root: { a: 1, b: 2, argued: async () => 3 },
    }),
  );
  const labels = values.flatMap(value => value.pending ?? []).map(({ label }) => label);
  expect(labels.sort()).toEqual(['F', 'N']);
});

it('never reads custom scalar values while matching equal arguments', async () => {
  const opaque = () => ({
    ok: true as const,
    value: {
      get content() {
        throw new Error('read');
      },
    },
  });
  const values = await payloads(
    await executeIncrementally({
      schema: profileSchemaFromSDL(
        parseSchema(`scalar Tag ${sdl.replace('argued(n: Int)', 'argued(n: Tag)')}`),
        resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
      ),
      document: parseWithFragmentArguments(`
        { ...S(n: "t") ... @defer(label: "F") { a ...S(n: "t") b } }
        fragment S($n: Tag) on Query { a ... @defer(label: "N") { argued(n: $n) } }
      `),
      root: { a: 1, b: 2, argued: () => 3 },
      scalars: new Map([['Tag', { coerceInput: opaque, coerceLiteral: opaque }]]),
    }),
  );
  expect(
    Object.assign({}, ...values.flatMap(value => value.incremental ?? []).map(patch => patch.data)),
  ).toEqual({ b: 2, argued: 3 });
  expect(values.flatMap(value => value.completed ?? []).filter(({ errors }) => errors)).toEqual([]);
});

it.each(['reading', 'starting'])(
  'locates a failed fragment argument when time runs out while %s',
  async timing => {
    const deadline = new ExecutionDeadline(undefined, Infinity);
    void deadline.signal;
    const request = {
      schema,
      document: parse(`query ($on: Boolean) {
        box { rows { a } }
        ... @defer(label: "D") { box { rows { a ... @defer(if: $on) { b } } } }
      }`),
      root: { box: { rows: [{ a: 1 }, { a: 2 }] } },
      variables: { on: null },
      [operationDeadline]: deadline,
    };
    const out = stream(await executeIncrementally(request));
    await out.next();
    let checks = timing === 'starting' ? 1 : 0;
    vi.spyOn(deadline, 'expired').mockImplementation(() => checks-- <= 0);
    const final = (await out.next()).value as IncrementalPayload;
    expect(final.completed).toEqual([
      { id: '0', errors: [timeout('box', 'rows', 0), timeout('box', 'rows', 1)] },
    ]);
    expect(final.hasNext).toBe(false);
  },
);

it.each(['', 'slow'])('delivers a split item beside a cancelled stream (%s)', async failing => {
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        rows @stream {
          ${failing}
          rows @stream(initialCount: 1) { a ... @defer(label: "D") { a b } }
        }
      }`),
      root: {
        *rows() {
          yield {
            rows: [
              { a: 1, b: 2 },
              { a: 1, b: 2 },
            ],
          };
          throw new Error('source');
        },
      },
      resolvers: {
        'Box.slow': () => {
          throw new Error('field');
        },
      },
    }),
  );
  expect(values.flatMap(value => value.incremental ?? [])).toContainEqual({
    id: '1',
    data: { b: 2 },
  });
  expect(values.flatMap(value => value.pending ?? [])).toContainEqual({
    id: '1',
    path: ['rows', 0, 'rows', 0],
    label: 'D',
  });
});

it('keeps ownership across long chains of nested fragments', async () => {
  const depth = 300;
  let box: Record<string, unknown> = { a: 1, b: 2, id: 3 };
  for (let i = 0; i < depth; i++) box = { a: 1, b: 2, id: 3, box };
  let source = `query { box { ...A0 } ... @defer(label: "F") { box { ...C0 ...B0 } } }`;
  for (let i = 0; i < depth; i++) {
    source += ` fragment A${i} on Box { a box { ...A${i + 1} } }`;
    source += ` fragment C${i} on Box { b box { ...C${i + 1} } }`;
    source += ` fragment B${i} on Box { ... @defer(label: "N${i}") { b id box { ...B${i + 1} } } }`;
  }
  source += ` fragment A${depth} on Box { a } fragment B${depth} on Box { a }`;
  source += ` fragment C${depth} on Box { a }`;
  const values = await payloads(
    await executeIncrementally({ schema, document: parse(source), root: { box } }),
  );
  const patches = values.flatMap(value => value.incremental ?? []) as {
    id: string;
    data: object;
  }[];
  const owned = (key: string) => patches.filter(({ data }) => key in data).map(({ id }) => id);
  expect(owned('b')).toEqual(Array.from({ length: depth }, () => '0'));
  expect(new Set(owned('id')).size).toBe(depth);
  expect(values.flatMap(value => value.pending ?? [])).toHaveLength(depth + 1);
});

it('keeps relative paths and errors with their row beneath a deep fragment', async () => {
  const depth = 40;
  const count = 30;
  let box: Record<string, unknown> = {
    rows: Array.from({ length: count }, (_, id) => ({ id, a: 1, b: 2 })),
  };
  for (let i = 0; i < depth; i++) box = { box };
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        box { ${'box { '.repeat(depth - 2)}
          box { rows { a } ... @defer(label: "R") { rows { b slow } } }
        ${'} '.repeat(depth - 2)} }
      }`),
      root: box,
      resolvers: {
        'Box.slow': source => {
          const { id } = source as { id: number };
          if (id % 7 === 3) throw new Error(`row ${id}`);
          return id;
        },
      },
    }),
  );
  const prefix = Array.from({ length: depth }, () => 'box');
  expect(values.flatMap(value => value.pending ?? [])).toEqual([
    { id: '0', path: prefix, label: 'R' },
  ]);
  expect(values.flatMap(value => value.incremental ?? [])).toEqual(
    Array.from({ length: count }, (_, id) =>
      id % 7 === 3
        ? {
            id: '0',
            subPath: ['rows', id],
            data: { b: 2, slow: null },
            errors: [
              expect.objectContaining({
                message: `row ${id}`,
                path: [...prefix, 'rows', id, 'slow'],
              }),
            ],
          }
        : { id: '0', subPath: ['rows', id], data: { b: 2, slow: id } },
    ),
  );
});

it('gives resolvers their full path through nested stages', async () => {
  const seen: string[] = [];
  const box = (id: number): object => ({ id, a: 1, b: 2, box: { id, a: 1, b: 2 } });
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        box {
          id
          rows { id }
          ... @defer(label: "F") {
            rows { box { id } ... @defer(label: "N") { rows { a box { slow } } } }
          }
        }
        ... @defer(label: "G") { box { rows { box { id a } rows { a box { slow b } } } } }
      }`),
      root: { box: { id: 0, rows: [1, 2].map(id => ({ ...box(id), rows: [box(3), box(4)] })) } },
      resolvers: {
        'Box.slow': (_source, _args, _context, info) => {
          const path = info.path();
          seen.push(path.join('.'));
          return Promise.resolve(path.length);
        },
      },
    }),
  );
  expect(seen.sort()).toEqual(
    ['0.rows.0', '0.rows.1', '1.rows.0', '1.rows.1'].map(row => `box.rows.${row}.box.slow`),
  );
  expect(values.flatMap(value => value.completed ?? []).filter(({ errors }) => errors)).toEqual([]);
  expect(JSON.stringify(values).match(/"slow":7/g)).toHaveLength(4);
});

it.each(['b', 'b a'])('aborts pending fields with the deadline for %s', async selection => {
  const signals: AbortSignal[] = [];
  const deadline = performance.now() + 60_000;
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { ${selection} }
        ... @defer(label: "G") { a c }
      }`),
      root: { a: 1, c: 3 },
      resolvers: {
        'Query.b': (_source, _args, _context, info) => {
          signals.push(info.signal!);
          return new Promise(() => {});
        },
      },
      ...{ [operationDeadline]: deadline },
    }),
  );
  await result.next();
  await result.next();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(deadline + 1);
  const last = (await result.next().finally(() => clock.mockRestore())).value;
  expect(JSON.stringify(last)).toContain('OPERATION_TIMEOUT');
  await Promise.resolve();
  expect(signals.map(({ reason }) => reason)).toEqual([deadlineExceeded]);
});

it('stops comparing fragment arguments at the overlap limit', async () => {
  const coerce = () => ({ ok: true as const, value: Object.create({}) });
  const count = 500;
  const same = vi.spyOn(InputPlan, 'same');
  try {
    const result = await executeIncrementally({
      schema: profileSchemaFromSDL(
        parseSchema(`scalar Tag ${sdl.replace('id: Int a', 'argued(n: Tag): Int a')}`),
        resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
      ),
      document: parseWithFragmentArguments(`
        { ${'box { ...S(n: "t") } '.repeat(count)} }
        fragment S($n: Tag) on Box { a ... @defer { a b argued(n: $n) } }
      `),
      root: { box: { a: 1, b: 2, argued: 3 } },
      scalars: new Map([['Tag', { coerceInput: coerce, coerceLiteral: coerce }]]),
    });
    expect(result).toEqual({ data: { box: { a: 1, b: 2, argued: 3 } } });
    expect(same.mock.calls.length).toBeLessThan(count * 10);
  } finally {
    same.mockRestore();
  }
});

it('drops only the rows that a late error removes', async () => {
  const gate = deferredPromise<number>();
  const result = executeIncrementally({
    schema,
    document: parse(`{
      box { box { optionalRows: rows { id } } }
      optionalRows { box { id required } ... @defer(label: "F") { box { id a } } }
    }`),
    root: {
      box: { box: { rows: [] } },
      optionalRows: [0, 1, 2].map(id => ({ box: { box: {}, id, a: id * 10 } })),
    },
    resolvers: {
      'Box.required': source => ((source as { id: number }).id === 1 ? gate.promise : 1),
    },
  });
  gate.reject(new Error('late'));
  const [initial, ...rest] = await payloads(await result);
  expect(initial).toMatchObject({
    data: { optionalRows: [{ box: { id: 0 } }, { box: null }, { box: { id: 2 } }] },
  });
  expect(rest.flatMap(value => value.incremental ?? []).map(patch => patch.data)).toEqual([
    { a: 0 },
    { a: 20 },
  ]);
});

it.each(['x', ''])('gives signals first read on abort the deadline, %s', async shared => {
  const reasons: unknown[] = [];
  const deadline = performance.now() + 60_000;
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer { rows { a } ${shared && 'c'} }
        ... @defer { c }
      }`),
      root: { c: 3, rows: [{}, {}] },
      batchResolvers: {
        'Box.a': field => {
          field.signal.addEventListener('abort', () => {
            reasons.push(field.signal.reason, field.signalAt(0).reason);
          });
          return new Promise(() => {});
        },
      },
      ...{ [operationDeadline]: deadline },
    }),
  );
  await result.next();
  await result.next();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(deadline + 1);
  await result.next().finally(() => clock.mockRestore());
  expect(reasons).toEqual([deadlineExceeded, deadlineExceeded]);
});

it.each([
  ['{ a ... @defer(label: "F") { a ... @defer(label: "G") { b } } rows @stream { a } }', 2],
  ['{ box { a } ... @defer(label: "F") { box { a } } rows @stream { a } }', 1],
  ['{ box { a } ... @defer(label: "F") { box { a ... @defer { a } } } rows @stream { a } }', 1],
])('reserves nothing for a fragment without a field of its own: %s', async (source, maxPending) => {
  const values = await payloads(
    await executeIncrementally(
      {
        schema,
        document: parse(source),
        root: {
          a: 1,
          b: 2,
          box: { a: 3 },
          *rows() {
            yield { a: 4 };
          },
        },
      },
      { maxPending },
    ),
  );
  expect(values.flatMap(value => value.errors ?? [])).toEqual([]);
  expect(values.flatMap(value => value.pending ?? [])).toHaveLength(maxPending);
  expect(values.flatMap(value => value.incremental ?? [])).toContainEqual(
    expect.objectContaining({ items: [{ a: 4 }] }),
  );
});

it('collects only the fragments without a reservation inline', async () => {
  const values = await payloads(
    await executeIncrementally(
      {
        schema,
        document: parse(`{
          box { id }
          ... @defer(label: "F") { a box { id a } }
          ... @defer(label: "G") { box { id a b box { id } } }
        }`),
        root: { a: 1, box: { id: 2, a: 3, b: 4, box: { id: 5 } } },
      },
      { maxPending: 1 },
    ),
  );
  expect(values[0]).toMatchObject({
    data: { box: { id: 2, a: 3, b: 4, box: { id: 5 } } },
    pending: [{ label: 'F' }],
  });
  expect(values.flatMap(value => value.incremental ?? [])).toEqual([{ id: '0', data: { a: 1 } }]);
});

it('keeps the reason that first cancelled a stage for signals read later', async () => {
  const required = deferredPromise<null>();
  const deadline = performance.now() + 60_000;
  let read: ((index: number) => AbortSignal) | undefined;
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer { rows { a } required }
        ... @defer { required b }
        ... @defer { c }
      }`),
      root: { b: 2, rows: [{}, {}] },
      resolvers: {
        'Query.required': () => required.promise,
        'Query.c': () => new Promise(() => {}),
      },
      batchResolvers: {
        'Box.a': field => {
          read = field.signalAt;
          void field.signalAt(0);
          return new Promise(() => {});
        },
      },
      ...{ [operationDeadline]: deadline },
    }),
  );
  await result.next();
  const failed = result.next();
  await new Promise(resolve => setImmediate(resolve));
  required.resolve(null);
  await failed;
  const { reason } = read!(0);
  expect(reason).toMatchObject({ name: 'AbortError' });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(deadline + 1);
  await result.next().finally(() => clock.mockRestore());
  expect(read!(1).reason).toMatchObject({ name: 'AbortError' });
});

const once = {
  *[Symbol.iterator]() {
    yield 1;
  },
};

it('returns the reservation of a hidden fragment once others delivered its fields', async () => {
  const row = deferredPromise<object>();
  const result = stream(
    await executeIncrementally(
      {
        schema,
        document: parse(`{
          ... @defer(label: "F") { b ... @defer(label: "N") { c } }
          ... @defer(label: "G") { c }
          rows @stream(label: "H") { x: items @stream y: items @stream }
        }`),
        root: {
          c: 3,
          b: () => new Promise(() => {}),
          async *rows() {
            yield await row.promise;
          },
        },
      },
      { maxPending: 4 },
    ),
  );
  expect((await result.next()).value.pending).toHaveLength(3);
  expect((await result.next()).value).toMatchObject({ incremental: [{ data: { c: 3 } }] });
  row.resolve({ items: once });
  const { value } = await result.next();
  expect(value).toMatchObject({ incremental: [{ items: [{ x: [], y: [] }] }] });
  expect(value.pending).toHaveLength(2);
  await result.return!();
});

it.each(['a', 'box { a }'])('returns the reservation of a nulled record: %s', async shared => {
  const values = await payloads(
    await executeIncrementally(
      {
        schema,
        document: parse(`{
          optionalRows { ${shared} required ... @defer(label: "F") { ${shared} box { b } } }
          box { items @stream(label: "S") }
        }`),
        root: { optionalRows: [{ a: 1, box: { a: 1, b: 2 } }], box: { items: once } },
        resolvers: { 'Box.required': () => null },
      },
      { maxPending: 1 },
    ),
  );
  expect(values[0].data).toEqual({ optionalRows: [null], box: { items: [] } });
  expect(values[0].errors).toHaveLength(1);
  expect(values.flatMap(value => value.pending ?? [])).toMatchObject([{ label: 'S' }]);
  expect(values.flatMap(value => value.incremental ?? [])).toMatchObject([{ items: [1] }]);
});

it('collects an inlined selection once for all rows', async () => {
  const work = async (count: number) => {
    const document = parse(`{
      rows { ... @defer { ... @defer { ${'a '.repeat(count)} } ... @defer { a b } } }
    }`);
    const rows = Array.from({ length: count }, () => ({ a: 1, b: 2 }));
    const get = vi.spyOn(Map.prototype, 'get');
    try {
      const values = await payloads(
        await executeIncrementally({ schema, document, root: { rows } }, { maxPending: count }),
      );
      expect(values.flatMap(value => value.completed ?? [])).toHaveLength(count);
      return get.mock.calls.length;
    } finally {
      get.mockRestore();
    }
  };
  expect(await work(400)).toBeLessThan(6 * (await work(100)));
});

const batched = 'fragment A on Box { box { a } } fragment B on Box { box { b } }';

it.each([
  [
    `{ x: box { ...A } y: box { ...A } ... @defer { x: box { ...B } y: box { ...B } } } ${batched}`,
    2,
  ],
  [
    `{ x: box { ...S } y: box { ...S } } fragment S on Box { box { a } ... @defer { box { b } } }`,
    1,
  ],
  ['{ rows { box { a } ... @defer { box { b } } } }', 1],
  [
    `{
      x: box { ...A ... @defer(label: "X") { ...B } }
      y: box { ...A ... @defer(label: "Y") { __typename } ... @defer(label: "Z") { ...B } }
    } ${batched}`,
    1,
  ],
  [
    `{ x: box { ...A ... @defer { ...A ...B } } y: box { ...A ... @defer { ...B } } } ${batched}`,
    1,
  ],
  ['{ rows { box { a } } ... @defer { rows { box { b } } } }', 2],
])('batches the fields of equal merged selections together: %s', async (source, together) => {
  const calls: Record<string, number[]> = { a: [], b: [] };
  const batch = (field: 'a' | 'b') => (_info: unknown, sources: readonly unknown[]) => {
    calls[field].push(sources.length);
    return sources.map(() => 1);
  };
  const box = { box: { box: {} } };
  const values = await payloads(
    await executeIncrementally({
      schema: withIncrementalDirectives(
        buildTestSchema(`
          type Query { box: Box rows: [Row] }
          interface Row { box: Box }
          type X implements Row { box: Box }
          type Y implements Row { box: Box }
          type Box { box: Box a: Int b: Int }
        `),
      ),
      document: parse(source),
      root: { ...box, rows: ['X', 'Y'].map(__typename => ({ __typename, ...box })) },
      batchResolvers: { 'Box.a': batch('a'), 'Box.b': batch('b') },
    }),
  );
  expect(values.flatMap(value => value.errors ?? [])).toEqual([]);
  expect(calls).toEqual({ a: [2], b: together === 2 ? [2] : [1, 1] });
});

it('uses the ordinary scope when a deferred fragment selects nothing more', async () => {
  const batch = vi.fn((_info: unknown, sources: readonly unknown[]) => sources.map(() => 1));
  const result = await executeIncrementally({
    schema,
    document: parse(`{ x: box { ...A ... @defer { ...A } } y: box { ...A } }
      fragment A on Box { box { a } }`),
    root: { box: { box: {} } },
    batchResolvers: { 'Box.a': batch },
  });
  expect(result).toEqual({ data: { x: { box: { a: 1 } }, y: { box: { a: 1 } } } });
  expect(batch).toHaveBeenCalledOnce();
});

it('puts each error in the patch that holds its field', async () => {
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        x: box { ...A }
        y: box { box { ...A } }
        ... @defer { x: box { ...B } y: box { box { ...B } } }
      }
      fragment A on Box { box { id } }
      fragment B on Box { box { a b } }`),
      root: { box: { box: { id: 1, a: 1, box: { id: 2, a: 2 } } } },
      resolvers: {
        'Box.b': ({ id }: { id: number }) => {
          throw new Error(`b of ${id}`);
        },
      },
    }),
  );
  expect(values.flatMap(value => value.incremental ?? [])).toEqual([
    {
      id: '0',
      subPath: ['x', 'box'],
      data: { a: 1, b: null },
      errors: [expect.objectContaining({ message: 'b of 1', path: ['x', 'box', 'b'] })],
    },
    {
      id: '0',
      subPath: ['y', 'box', 'box'],
      data: { a: 2, b: null },
      errors: [expect.objectContaining({ message: 'b of 2', path: ['y', 'box', 'box', 'b'] })],
    },
  ]);
});

it('keeps the fields of a nested fragment that survives a failed one', async () => {
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{
        ... @defer(label: "F") { a required ...S }
        ... @defer(label: "G") { b ...S }
      }
      fragment S on Query { ... @defer(label: "N") { ...T slow } }
      fragment T on Query { other }`),
      root: { a: 1, b: 2, required: null, slow: 3, other: 4 },
    }),
  );
  const patches = values.flatMap(value => value.incremental ?? []);
  expect(Object.assign({}, ...patches.map(patch => 'data' in patch && patch.data))).toEqual({
    b: 2,
    slow: 3,
    other: 4,
  });
  expect(
    values.flatMap(value => value.completed ?? []).filter(({ errors }) => errors),
  ).toHaveLength(1);
});

it('keeps a fragment apart from itself at a position nested in it', async () => {
  const values = await payloads(
    await executeIncrementally({
      schema,
      document: parse(`{ box { ...A box { ...A box { ...A } } } }
        fragment A on Box { box { a } ... @defer(label: "F") { box { b } } }`),
      root: { box: { box: { a: 1, b: 2, box: { a: 3, b: 4, box: { a: 5, b: 6 } } } } },
    }),
  );
  expect(values[0].data).toEqual({ box: { box: { a: 1, box: { a: 3, box: { a: 5 } } } } });
  expect(values.flatMap(value => value.pending ?? []).map(({ path }) => path)).toEqual([
    ['box'],
    ['box', 'box'],
    ['box', 'box', 'box'],
  ]);
  expect(values.flatMap(value => value.incremental ?? [])).toEqual([
    { id: '0', subPath: ['box'], data: { b: 2 } },
    { id: '1', subPath: ['box'], data: { b: 4 } },
    { id: '2', subPath: ['box'], data: { b: 6 } },
  ]);
  expect(values.flatMap(value => value.completed ?? [])).toEqual([
    { id: '0' },
    { id: '1' },
    { id: '2' },
  ]);
});

it('looks for nulled records without visiting the live ones again', async () => {
  const document = parse(`{
    optionalRows { a ... @defer { a b } }
    nulled: optionalRows { a required ... @defer { a b } }
  }`);
  const work = async (count: number) => {
    let calls = 0;
    const rows = Array.from({ length: count }, () => ({ a: 1, b: 2, required: 1 }));
    const set = vi.spyOn(Map.prototype, 'set');
    try {
      const result = await executeIncrementally(
        {
          schema,
          document,
          root: {
            optionalRows: (_args: unknown, _context: unknown, info: { path(): unknown[] }) =>
              info.path()[0] === 'nulled'
                ? (async function* () {
                    for (let i = 0; i < count; i++) yield { a: 1, b: 2, required: null };
                  })()
                : rows,
          },
        },
        { maxPending: count },
      );
      const { value } = await stream(result).next();
      expect(value.data.nulled).toEqual(Array(count).fill(null));
      expect(value.pending).toHaveLength(count);
      calls = set.mock.calls.length;
      await stream(result).return!();
    } finally {
      set.mockRestore();
    }
    return calls;
  };
  expect(await work(400)).toBeLessThan(5 * (await work(100)));
});

async function collectGarbage(): Promise<void> {
  setFlagsFromString('--expose-gc');
  const collect: () => void = runInNewContext('gc');
  await turn();
  collect();
}

async function kept(rows: readonly WeakRef<object>[]): Promise<number> {
  let count = rows.length;
  for (let i = 0; count && i < 20; i++) {
    await collectGarbage();
    count = rows.filter(row => row.deref()).length;
  }
  return count;
}

it.each([
  ['delivered', '... @defer { a b }', '', false],
  ['failed', '... @defer { a b required }', '', false],
  ['hidden', '... @defer { a b ... @defer { slow } }', '', true],
  ['shared', '... @defer { b }', 'rows { b }', false],
  ['covered', '... @defer { b }', '... @defer { rows { b } }', false],
])('lets go of %s rows while other work continues', async (_name, own, other, closed) => {
  const rows: WeakRef<object>[] = [];
  const result = stream(
    await executeIncrementally(
      {
        schema,
        document: parse(`{ a rows { a ${own} } ... @defer { a slow ${other} } }`),
        root: {
          a: 1,
          slow: () => new Promise(() => {}),
          rows: () =>
            Array.from({ length: 20 }, () => {
              const row = { a: 1, b: 2, required: null, slow: 3 };
              rows.push(new WeakRef(row));
              return row;
            }),
        },
      },
      { maxPending: 64 },
    ),
  );
  let open = 0;
  const read = async () => {
    const { value } = await result.next();
    for (const row of value.data?.rows ?? []) rows.push(new WeakRef(row));
    open += (value.pending?.length ?? 0) - (value.completed?.length ?? 0);
  };
  await read();
  expect(open).toBe(21);
  if (closed) await result.return!();
  else while (open > 1) await read();

  expect(rows).toHaveLength(40);
  expect(await kept(rows)).toBe(0);
  await result.return!();
});

it.each([
  ['reported', 'b'],
  ['reported by failed fragments', 'required'],
])('lets go of errors once %s while a sibling is still pending', async (_name, field) => {
  const errors: WeakRef<object>[] = [];
  const fail = (row: { slow?: boolean }) => {
    if (row.slow) return new Promise(() => {});
    const error = new Error('oops');
    errors.push(new WeakRef(error));
    throw error;
  };
  const count = 20;
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse(`{ rows { a } ... @defer { rows { id ... @defer { ${field} } } } }`),
      root: { rows: Array.from({ length: count }, (_, i) => ({ slow: !i })) },
      resolvers: { 'Box.b': fail, 'Box.required': fail },
    }),
  );
  let completed = 0;
  while (completed < count) completed += (await result.next()).value.completed?.length ?? 0;
  void result.next();

  expect(errors).toHaveLength(count - 1);
  expect(await kept(errors)).toBe(0);
  await result.return!();
});

it('lets go of reported errors while a part of the next fragment is still pending', async () => {
  const errors: WeakRef<object>[] = [];
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse(`{
        a
        ... @defer { a rows { a } box { id ... @defer { id slow } ... @defer { b } } }
      }`),
      root: {
        a: 1,
        rows: Array.from({ length: 20 }, () => ({})),
        box: { id: 1, b: async () => 2, slow: () => new Promise(() => {}) },
      },
      resolvers: {
        'Box.a': () => {
          const error = new Error('oops');
          errors.push(new WeakRef(error));
          throw error;
        },
      },
    }),
  );
  let completed = 0;
  while (completed < 2) completed += (await result.next()).value.completed?.length ?? 0;
  void result.next();

  expect(errors).toHaveLength(20);
  expect(await kept(errors)).toBe(0);
  await result.return!();
});

it.each([
  ['at one position', 'rows { a ... @defer { a b } }', true],
  ['in a nested list', '... @defer { rows { a } ... @defer { rows { b } } }', true],
  ['in a finished fragment', 'rows { a ... @defer { box { a ... @defer { a b } } } }', true],
  ['in a running fragment', 'rows { a ... @defer { box { a ... @defer { a b } } } }', false],
])('lets go of rows while a resolver is still pending %s', async (_name, selection, closed) => {
  const never = new Promise(() => {});
  const rows: WeakRef<object>[] = [];
  const track = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    rows.push(new WeakRef(value));
    for (const item of Object.values(value)) track(item);
  };
  const row = (first: boolean, box?: object) => {
    const value = { a: 1, b: first ? () => never : 2, box };
    rows.push(new WeakRef(value));
    return value;
  };
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse(`{ box { ${selection} } }`),
      root: {
        box: { rows: () => Array.from({ length: 20 }, (_, i) => row(!i, row(!i))) },
      },
    }),
  );
  let open = 0;
  const read = async () => {
    const { value } = await result.next();
    track(value.data?.box);
    for (const patch of value.incremental ?? []) track('data' in patch ? patch.data : undefined);
    open += (value.pending?.length ?? 0) - (value.completed?.length ?? 0);
  };
  do await read();
  while (open > 1);
  void result.next();
  await turn();
  if (closed) await result.return!();

  expect(rows.length).toBeGreaterThan(40);
  expect(await kept(rows)).toBe(closed ? 0 : 3);
  expect(never).toBeInstanceOf(Promise);
  await result.return!();
});

it.each([
  ['batch', 'delivered'],
  ['batch', 'cancelled'],
  ['row', 'delivered'],
  ['row', 'cancelled'],
])('lets go of the request when a %s resolver keeps its path: %s', async (kind, end) => {
  const objects: WeakRef<object>[] = [];
  const paths: (() => unknown)[] = [];
  const run = async () => {
    const context = {};
    const rows = Array.from({ length: 20 }, () => ({ a: 1, box: { a: 1 } }));
    objects.push(new WeakRef(context), ...rows.map(row => new WeakRef(row)));
    const settle = (value: number) => (end === 'cancelled' ? new Promise(() => {}) : value);
    const result = stream(
      await executeIncrementally({
        schema,
        document: parse('{ rows { a ... @defer { box { a ... @defer { a b } } } } }'),
        root: { rows },
        context,
        ...(kind === 'batch'
          ? {
              batchResolvers: {
                'Box.b': (info: { path(): unknown }, sources: readonly unknown[]) => {
                  paths.push(info.path);
                  return sources.map(() => settle(2));
                },
              },
            }
          : {
              resolvers: {
                'Box.b': (_box: unknown, _args: unknown, _context: unknown, info) => {
                  paths.push(() => info.path());
                  return settle(2);
                },
              },
            }),
      }),
    );
    const left = end === 'cancelled' ? rows.length : 0;
    let open = 0;
    let delivered = 0;
    do {
      const { value } = await result.next();
      for (const row of value.data?.rows ?? []) objects.push(new WeakRef(row));
      delivered += value.completed?.length ?? 0;
      open += (value.pending?.length ?? 0) - (value.completed?.length ?? 0);
    } while (open > left || delivered < rows.length);

    if (left) void result.next();
    await turn();
    await result.return!();
  };
  await run();
  expect(objects.length).toBe(41);
  expect(await kept(objects)).toBe(0);
  expect(paths.map(path => path())).toEqual(paths.map((_, i) => ['rows', i, 'box', 'b']));
});

it('shares the path to parts beneath one deep position', async () => {
  const size = 1500;
  const boxes = (field: string) =>
    Array.from({ length: size }, (_, i) => `p${i}: box { ${field} }`).join(' ');
  const chain = Array.from(
    { length: size },
    (_, i) => `fragment F${i} on Box { box { ...F${i + 1} } }`,
  );
  const document = parse(`{ box { ...F0 } } ${chain.join(' ')}
    fragment F${size} on Box { ${boxes('a')} ... @defer { ${boxes('b')} } }`);
  const box = { a: 1, box: () => box };
  const heap = async () => {
    for (let i = 0; i < 3; i++) await collectGarbage();
    return process.memoryUsage().heapUsed;
  };
  const views: { path(): readonly unknown[] }[] = [];
  const resolvers = {
    'Box.b': (_box: unknown, _args: unknown, _context: unknown, info: (typeof views)[0]) => {
      views.push(info);
      return 2;
    },
  };
  await payloads(await executeIncrementally({ schema, document, root: { box }, resolvers }));
  expect(views).toHaveLength(size);
  expect(views[0].path()).toEqual([...Array(size + 1).fill('box'), 'p0', 'b']);
  const all = await heap();
  views.length = 1;
  expect(all - (await heap())).toBeLessThan(size * size * 2);
});

it('aborts signals with the deadline when it nulls a whole fragment', async () => {
  const signals: AbortSignal[] = [];
  const deadline = new ExecutionDeadline(undefined, Infinity);
  const result = stream(
    await executeIncrementally({
      schema,
      document: parse('{ c ... @defer { c a required } }'),
      root: { c: 3 },
      resolvers: {
        'Query.a': (_source, _args, _context, { signal }) => signals.push(signal),
        'Query.required': (_source, _args, _context, { signal }) => {
          signals.push(signal);
          return new Promise(() => {});
        },
      },
      ...{ [operationDeadline]: deadline },
    }),
  );
  const values: IncrementalPayload[] = [];
  const reading = (async () => {
    for await (const value of result) values.push(value);
  })();
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  deadline.expire();
  await reading;
  expect(values.at(-1)).toMatchObject({
    hasNext: false,
    completed: [{ errors: [timeout('required')] }],
  });
  expect(signals.map(signal => signal.reason)).toEqual([deadlineExceeded, deadlineExceeded]);
});
