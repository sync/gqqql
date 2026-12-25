// @ref LLP 0011
import * as graphql from 'graphql';
import { expect, test } from 'vitest';
import * as shim from '../index';

test('gives every row its own arguments, as GraphQL.js does', async () => {
  const run = async (library: typeof graphql) => {
    const seen: string[] = [];
    const objects = new Set<unknown>();
    const schema = library.buildSchema(`
      input Order { by: String }
      type Query { rows: [Row] }
      type Row { take(ids: [Int], order: [Order], n: Int): Int }
    `);
    (schema.getType('Row') as graphql.GraphQLObjectType).getFields().take.resolve = (
      _row,
      args,
    ) => {
      seen.push(JSON.stringify(args));
      objects.add(args).add(args.order).add(args.order[0]);
      args.order.push({ by: 'id' });
      args.n = 0;
      return args.ids.shift();
    };
    const result = await library.execute({
      schema,
      document: library.parse('{ rows { take(ids: [1, 2], order: [{ by: "name" }], n: 1) } }'),
      rootValue: { rows: [{}, {}, {}] },
    });
    return { result: JSON.parse(JSON.stringify(result)), seen, objects: objects.size };
  };
  const actual = await run(shim as unknown as typeof graphql);
  expect(actual).toEqual(await run(graphql));
  expect(actual.result).toEqual({ data: { rows: [{ take: 1 }, { take: 1 }, { take: 1 }] } });
  expect(actual.objects).toBe(9);
});
