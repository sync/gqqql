// @ref LLP 0009#field-plans
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { expect, it } from 'vitest';
import { execute, subscribe, type ExecutionRequest } from '../index';
import { ownedArguments } from '../internal';

const schema = buildTestSchema(`
  scalar Data
  input Filter { ids: [Int] data: Data inner: Filter fallback: [Int] = [7] }
  type Query { rows: [Row!] one: Int }
  type Row {
    take(ids: [Int], grid: [[Int]], filter: Filter, data: Data, n: Int, fallback: [Int] = [1]): Int
    none: Int
    child(ids: [Int]): Row
    all(ids: [Int]): [Int]
  }
  type Subscription { take(ids: [Int]): Int }
`);
type Args = Record<string, any>;

async function received(
  selection: string,
  mode: 'plainResolvers' | 'resolvers' | 'method',
  options: Partial<ExecutionRequest<unknown>> = {},
  owned = true,
): Promise<Args[]> {
  const calls: Args[] = [];
  const take = (_source: unknown, args: Args) => {
    calls.push(args);
    return 1;
  };
  const row = mode === 'method' ? { take: (args: Args) => take(row, args) } : {};
  const result = await execute({
    schema,
    document: parse(selection),
    root: { rows: [row, row] },
    scalars: new Map([
      ['Data', { coerceLiteral: () => ({ list: [1] }), coerceInput: (value: unknown) => value }],
    ]) as never,
    ...(mode === 'method' ? {} : { [mode]: { 'Row.take': take, 'Row.none': take } }),
    ...(owned ? { [ownedArguments]: true } : {}),
    ...options,
  } as ExecutionRequest<unknown>);
  expect(result).not.toHaveProperty('errors');
  return calls;
}

it.each(['plainResolvers', 'resolvers', 'method'] as const)(
  'gives each call its own literals through %s',
  async mode => {
    const [first, second] = await received(
      `{ rows { take(
        ids: [1, 2] grid: [[1], [2]] n: 1 data: { a: 1 }
        filter: { ids: 3, data: { a: 1 }, inner: { ids: [4] } }
      ) } }`,
      mode,
    );
    expect(first).toEqual(second);
    expect(first.filter).toEqual({
      ids: [3],
      data: { list: [1] },
      inner: { ids: [4], fallback: [7] },
      fallback: [7],
    });
    for (const read of [
      (args: Args) => args,
      (args: Args) => args.ids,
      (args: Args) => args.grid,
      (args: Args) => args.grid[1],
      (args: Args) => args.data,
      (args: Args) => args.filter,
      (args: Args) => args.filter.ids,
      (args: Args) => args.filter.data,
      (args: Args) => args.filter.inner,
      (args: Args) => args.filter.inner.ids,
    ]) {
      expect(read(first)).not.toBe(read(second));
    }
  },
);

it('shares the values of variables and defaults, as GraphQL.js does', async () => {
  const [first, second] = await received(
    'query ($ids: [Int]) { rows { take(ids: $ids, filter: { ids: $ids }) } }',
    'plainResolvers',
    { variables: { ids: [1, 2] } },
  );
  expect(first).not.toBe(second);
  expect(first.ids).toBe(second.ids);
  expect(first.filter).not.toBe(second.filter);
  expect(first.filter.ids).toBe(second.filter.ids);
  expect(first.fallback).toBe(second.fallback);
});

it('gives a field without arguments its own empty record', async () => {
  const [first, second] = await received('{ rows { none } }', 'plainResolvers');
  expect(first).toEqual({});
  expect(first).not.toBe(second);
  const roots = ['1', '2'].map(async () => {
    let given: unknown;
    await execute({
      schema,
      document: parse('{ one }'),
      plainResolvers: { 'Query.one': (_root, args) => ((given = args), 1) },
      [ownedArguments]: true,
    } as ExecutionRequest<unknown>);
    return given;
  });
  const [one, two] = await Promise.all(roots);
  expect(one).not.toBe(two);
});

it.each(['plainResolvers', 'resolvers', 'method'] as const)(
  'keeps the arguments of alternating fields apart through %s',
  async mode => {
    const calls = await received(
      '{ rows { a: take(n: 1, ids: [1]) none b: take(n: 2) c: take(n: 3, ids: [3]) } }',
      mode,
    );
    const given = calls.filter(args => 'n' in args).map(({ n, ids }) => [n, ids]);
    const row = [
      [1, [1]],
      [2, undefined],
      [3, [3]],
    ];
    expect(given).toHaveLength(6);
    expect(given).toEqual(expect.arrayContaining(row));
    expect(new Set(calls).size).toBe(calls.length);
    for (const args of calls) expect(Object.getPrototypeOf(args)).toBe(null);
  },
);

it('keeps a later row and wave clear of a change to a list', async () => {
  const seen: unknown[] = [];
  const shift = (_source: unknown, args: Args) => {
    seen.push([...args.ids]);
    args.ids.shift();
    args.extra = true;
    return {};
  };
  const row = {};
  await execute({
    schema,
    document: parse('{ rows { child(ids: [1, 2]) { child(ids: [1, 2]) { none } } } }'),
    root: { rows: [row, row] },
    plainResolvers: { 'Row.child': shift },
    [ownedArguments]: true,
  } as ExecutionRequest<unknown>);
  expect(seen).toEqual(Array.from({ length: 4 }, () => [1, 2]));
});

it('hands a batch and a subscription source their own arguments', async () => {
  const seen: Args[] = [];
  for (let i = 0; i < 2; i++) {
    await execute({
      schema,
      document: parse('{ rows { all(ids: [1]) } }'),
      root: { rows: [{}] },
      batchResolvers: { 'Row.all': field => (seen.push(field.args), [[1]]) },
      [ownedArguments]: true,
    } as ExecutionRequest<unknown>);
    await subscribe({
      schema,
      document: parse('subscription { take(ids: [1]) }'),
      subscribeResolvers: {
        'Subscription.take': (_root, args) => {
          seen.push(args);
          return (async function* () {})();
        },
      },
      [ownedArguments]: true,
    } as ExecutionRequest<unknown>);
  }
  expect(seen.every(args => !Object.isFrozen(args))).toBe(true);
  expect(new Set(seen).size).toBe(seen.length);
});

it('shares read-only arguments between rows unless the host asks', async () => {
  const [first, second] = await received(
    '{ rows { take(ids: [1]) } }',
    'plainResolvers',
    {},
    false,
  );
  expect(first).toBe(second);
});
