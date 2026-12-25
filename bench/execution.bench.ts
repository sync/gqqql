import * as shim from '@gqqql/graphql-js';
import { createGraphQL } from '@gqqql/runtime';
import { serialize } from '@gqqql/runtime/response';
import { bench, describe, expect } from 'vitest';
import { executionWorkloads, lazySize } from './execution-workloads.js';
import { matrixOptions, preflight, type Run } from './execution-preflight.js';
import { prepareNative, referenceVariants } from './execution-variants.js';

for (const workload of executionWorkloads) {
  const buildNative = prepareNative(workload);
  const expectedJson = JSON.stringify({ data: workload.expected });
  const cases: { name: string; run: () => void | Promise<void> }[] = [];
  for (const asyncMode of [false, true]) {
    const mode = asyncMode ? 'async' : 'sync';
    const variants: { name: string; run: Run }[] = [];
    for (const batch of [false, true]) {
      const name = 'gqqql ' + mode + (batch ? ' batch' : ' per-object');
      const run = buildNative(asyncMode, batch);
      if (workload.lazyField) {
        const calls: (readonly number[])[] = [];
        const trace = buildNative(asyncMode, batch, ids => calls.push(ids));
        expect(serialize(await trace()), workload.name + ' / ' + name).toBe(expectedJson);
        expect(calls, workload.name + ' / ' + name + ' loader keys').toEqual([
          Array.from({ length: lazySize }, (_, id) => id),
        ]);
      } else {
        expect(serialize(await run()), workload.name + ' / ' + name).toBe(expectedJson);
      }
      variants.push({ name, run });
    }
    variants.push(...referenceVariants(workload, asyncMode));
    for (const { name, run } of variants) {
      await preflight(workload.name + ' / ' + name, run, { data: workload.expected }, asyncMode);
      cases.push({ name, run: asyncMode ? async () => { await run(); } : () => { run(); } });
    }
  }
  describe('execute ' + workload.name, () => {
    for (const { name, run } of cases) bench(name, run, matrixOptions);
  });
}

describe('wide root field collection', () => {
  const schema = shim.buildSchema('type Query { value: Int! }');
  const fields = Array.from({ length: 192 }, (_, i) => 'r' + i + ': value');
  const expected = { data: Object.fromEntries(fields.map((_, i) => ['r' + i, 7])) };
  for (const duplicate of [false, true]) {
    const document = shim.parse('{' + fields.join(' ') + (duplicate ? ' r0: value' : '') + '}');
    const request = { schema, document, rootValue: { value: 7 } };
    expect(shim.validate(schema, document)).toEqual([]);
    expect(shim.executeSync(request)).toEqual(expected);
    bench(duplicate ? '192 aliases plus a repeated key' : '192 aliases', () => { shim.executeSync(request); }, matrixOptions);
  }
});

const ordinary = createGraphQL();
for (const size of [8, 512]) {
  const types = Array.from({ length: size }, (_, i) => 'type T' + i + ' implements Node { id: Int! }');
  const schema = ordinary.schemaFromSDL('interface Node { id: Int! } type Query { items: [Node!]! } ' + types.join(' '));
  const document = ordinary.parse('{items{id}}');
  expect(ordinary.validate(schema, document)).toEqual([]);
  for (const mix of ['first', 'mixed', 'last']) {
    const items = Array.from({ length: 4096 }, (_, id) => ({
      id, __typename: 'T' + (mix === 'first' ? 0 : mix === 'last' ? size - 1 : id % size),
    }));
    const request = { schema, document, root: { items } };
    const label = 'abstract list, ' + size + ' possible types, ' + mix;
    const run = () => ordinary.execute(request);
    await preflight(label, run, { data: { items: items.map(({ id }) => ({ id })) } }, false);
    bench(label, () => { run(); }, matrixOptions);
  }
}

const incremental = createGraphQL({ features: { incrementalDelivery: true } });
for (const count of [1, 512]) {
  const schema = incremental.schemaFromSDL('type Query { rows: [Row!]! } type Row { id:Int a:Int b:Int }');
  const document = incremental.parse('{rows{id ... @defer {a ... @defer {b}}}}');
  const rows = Array.from({ length: count }, (_, id) => ({ id, a: id + 1, b: id + 2 }));
  const request = { schema, document, root: { rows }, validate: false };
  expect(incremental.validate(schema, document)).toEqual([]);
  const run = async () => {
    const stream = await incremental.executeIncrementally(request);
    if (!('next' in stream)) throw new Error('Expected deferred rows.');
    const patches = [];
    for await (const payload of stream) if (payload.incremental) patches.push(...payload.incremental);
    return patches;
  };
  const label = 'nested defer across ' + count + ' rows';
  await preflight(label, run, [
    ...rows.map(({ id, a }) => ({ id: String(id), data: { a } })),
    ...rows.map(({ id, b }) => ({ id: String(count + id), data: { b } })),
  ], true);
  bench(label, async () => { await run(); }, matrixOptions);
}

// @ref LLP 0013#workloads
describe('prepared response width', async () => {
  const schema = ordinary.schemaFromSDL(
    'type Query { rows: [Row!]! } type Row { value: Int! child: Row! }',
  );
  const rows = Array.from({ length: 20 }, (_, value) => ({ value, child: { value } }));
  const root = { rows };
  const plainResolvers = {
    'Query.rows': async () => rows,
    'Row.value': (row: { value: number }) => row.value,
  };
  for (const width of [8, 19, 20, 24, 32]) {
    const keys = Array.from({ length: width }, (_, i) => 'k' + i);
    const selection = keys.map(k => k + ': value').join(' ');
    const records = rows.map(({ value }) => Object.fromEntries(keys.map(k => [k, value])));
    for (const mode of ['plain', 'nested', 'projected']) {
      const nested = mode === 'nested';
      const projected = mode === 'projected';
      const fields = nested ? 'child { ' + selection + ' }' : selection;
      const document = ordinary.parse('{ rows { ' + fields + ' } }');
      expect(ordinary.validate(schema, document)).toEqual([]);
      const request = {
        schema, document, root, plainResolvers: projected ? undefined : plainResolvers, validate: false,
      };
      const expected = { data: { rows: nested ? records.map(child => ({ child })) : records } };
      const name = mode + ', 20 rows, ' + width + ' response keys';
      const run = () => ordinary.execute(request);
      await preflight(name, run, expected, !projected);
      bench(name, projected ? () => { run(); } : async () => { await run(); }, matrixOptions);
    }
  }
});

// @ref LLP 0013#workloads
describe('prepared fields after a pending root', async () => {
  const schema = ordinary.schemaFromSDL('type Query { rows: [Row!]! } type Row { id: Int! a: Int b: Int value(n: Int!): Int! }');
  const document = ordinary.parse('query($n: Int!) { rows { id a value(n: $n) b id } }');
  expect(ordinary.validate(schema, document)).toEqual([]);
  for (const count of [1, 20]) {
    const rows = Array.from({ length: count }, (_, id) => ({ id, a: id + 1, b: id + 2 }));
    const expected = { data: { rows: rows.map(({ id, a, b }) => ({ id, a, value: id + 3, b })) } };
    const request = {
      schema, document, variables: { n: 3 }, validate: false,
      plainResolvers: {
        'Query.rows': async () => rows,
        'Row.value': (row: { id: number }, args: { n: number }) => row.id + args.n,
      },
    };
    const name = count + (count === 1 ? ' record' : ' records') + ', merged and argument-bearing fields';
    const run = () => ordinary.execute(request);
    await preflight(name, run, expected, true);
    bench(name, async () => { await run(); }, matrixOptions);
  }
});

// @ref LLP 0013#workloads
describe('pending field columns', async () => {
  const schema = ordinary.schemaFromSDL('type Query { rows: [Row] } type Row { a: Int b: Int c: Int d: Int }');
  const document = ordinary.parse('{ rows { a b c d } }');
  expect(ordinary.validate(schema, document)).toEqual([]);
  for (const count of [4, 8, 20, 63, 64, 80, 256]) {
    const rows = Array.from({ length: count }, (_, i) => i);
    const expected = { data: { rows: rows.map(i => ({ a: i, b: i, c: i, d: i })) } };
    for (const sparse of [false, true]) {
      const read = (i: unknown) => sparse && i !== 0 ? i : Promise.resolve(i);
      const request = {
        schema, document, root: { rows }, validate: false,
        plainResolvers: { 'Row.a': read, 'Row.b': read, 'Row.c': read, 'Row.d': read },
      };
      const name = count + ' rows, ' + (sparse ? 'first row pending' : 'all pending');
      const run = () => ordinary.execute(request);
      await preflight(name, run, expected, true);
      bench(name, async () => { await run(); }, matrixOptions);
    }
  }
});

// @ref LLP 0013#workloads
describe('scalar columns', async () => {
  const schema = ordinary.schemaFromSDL('scalar Box type Query { rows: [Row] } type Row { value: Box }');
  const document = ordinary.parse('{ rows { a: value b: value c: value d: value } }');
  expect(ordinary.validate(schema, document)).toEqual([]);
  const rows = Array.from({ length: 64 }, (_, i) => ({ value: { i } }));
  const expected = { data: { rows: rows.map(({ value: { i } }) => ({ a: i, b: i, c: i, d: i })) } };
  const scalars = new Map([['Box', { coerceResult: (box: unknown) => (box as { i: number }).i }]]);
  const request = { schema, document, root: { rows }, scalars, validate: false };
  const name = '64 rows, object-valued custom scalar';
  const run = () => ordinary.execute(request);
  await preflight(name, run, expected, false);
  bench(name, () => { run(); }, matrixOptions);
});
