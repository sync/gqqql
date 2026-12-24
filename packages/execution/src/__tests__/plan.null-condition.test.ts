// @ref LLP 0009#field-plans
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { expect, it, vi } from 'vitest';
import { execute, executeIncrementally, type IncrementalPayload } from '../index';

const schema = withIncrementalDirectives(
  buildTestSchema(`
    type Query { a: Int box: Box required: Box! rows: [Box!] }
    type Box { x: Int y: Int box: Box }
    type Mutation { write: Int }
  `),
);
const box: Record<string, unknown> = { x: 1, y: 2 };
box.box = box;
const root = { a: 1, box, required: box, rows: [box, box] };
const failed = (...path: (string | number)[]) => ({
  message: 'Expected a non-null input value.',
  extensions: { inputPath: ['if'] },
  ...(path.length ? { path } : {}),
});

it.each(['@skip(if: $c)', '@include(if: $c)'])(
  'runs no field of a selection set in which a null reaches %s',
  async directive => {
    const write = vi.fn(() => 1);
    const result = await execute({
      schema,
      document: parse(`mutation ($c: Boolean = true) { a: write b: write ${directive} }`),
      variables: { c: null },
      resolvers: { 'Mutation.write': write },
    });
    expect(result).toEqual({ data: null, errors: [failed()] });
    expect(write).not.toHaveBeenCalled();
  },
);

it.each([
  ['{ a box { x y @skip(if: $c) } }', { a: 1, box: null }, ['box']],
  ['{ a box { x ... @include(if: $c) { y } } }', { a: 1, box: null }, ['box']],
  ['{ a box { x ...F @skip(if: $c) } } fragment F on Box { y }', { a: 1, box: null }, ['box']],
  ['{ a required { x y @include(if: $c) } }', null, ['required']],
  ['{ a rows { x y @include(if: $c) } }', { a: 1, rows: null }, ['rows', 0]],
])('nulls the parent of a null condition in %s', async (selection, data, path) => {
  const request = {
    schema,
    document: parse('query ($c: Boolean = true) ' + selection),
    variables: { c: null },
    root,
  };
  expect(await execute(request)).toEqual({ data, errors: [failed(...path)] });
  expect(await execute({ ...request, variables: {} })).not.toHaveProperty('errors');
});

it.each(['@skip(if: true) @include(if: $c)', '@include(if: $c) @skip(if: true)'])(
  'does not read the condition of @include for a selection excluded by %s',
  async directives => {
    expect(
      await execute({
        schema,
        document: parse(`query ($c: Boolean = true) { a box { x y ${directives} } }`),
        variables: { c: null },
        root,
      }),
    ).toEqual({ data: { a: 1, box: { x: 1 } } });
  },
);

async function payloads(selection: string): Promise<IncrementalPayload[]> {
  const result = await executeIncrementally({
    schema,
    document: parse('query ($c: Boolean = true) ' + selection),
    variables: { c: null },
    root,
  });
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  const values: IncrementalPayload[] = [];
  for await (const value of result) values.push(value);
  return values;
}

it('fails only the deferred fragment that holds a null condition', async () => {
  expect(await payloads('{ a ... @defer { box { x } rows { x } a @skip(if: $c) } }')).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [failed()] }], hasNext: false },
  ]);
  expect(await payloads('{ a ... @defer { box { x y @skip(if: $c) } } }')).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    {
      incremental: [{ id: '0', data: { box: null }, errors: [failed('box')] }],
      completed: [{ id: '0' }],
      hasNext: false,
    },
  ]);
});
