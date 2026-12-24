// @ref LLP 0009#field-plans
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { withIncrementalDirectives } from '@gqqql/schema/internal';
import { expect, it, vi } from 'vitest';
import {
  execute,
  executeIncrementally,
  getSelection,
  type FieldResolver,
  type IncrementalPayload,
  type ResolverField,
} from '../index';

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

const readers: Record<string, (field: ResolverField) => unknown> = {
  names: field => getSelection(field).names(),
  has: field => getSelection(field).has('y'),
  'nested has': field => getSelection(field).has('box', 'y'),
  'nested at': field => getSelection(field).at('box', 'box').names(),
  iteration: field => [...getSelection(field)].map(([, child]) => child.names()),
  forType: field => getSelection(field).forType('Box').names(),
};

// @ref LLP 0009#resolver-selections
it.each(Object.keys(readers))(
  'keeps a null condition an error after a read with %s',
  async name => {
    for (const [selection, data, path] of [
      ['box { x y @include(if: $c) }', { box: null }, ['box']],
      ['box { x y @skip(if: $c) }', { box: null }, ['box']],
      ['box { x ... @include(if: $c) { y } }', { box: null }, ['box']],
      ['box { x box { x y @skip(if: $c) } }', { box: { x: 1, box: null } }, ['box', 'box']],
      [
        'box { x box { box { y ...F @skip(if: $c) } } } } fragment F on Box { x',
        { box: { x: 1, box: { box: null } } },
        ['box', 'box', 'box'],
      ],
    ] as const) {
      const request = {
        schema,
        document: parse(`query ($c: Boolean = true) { ${selection} }`),
        variables: { c: null },
        root,
      };
      const expected = { data, errors: [failed(...path)] };
      const read = vi.fn(readers[name]);
      const resolve = async (
        parent: unknown,
        _args: object,
        _context: unknown,
        field: ResolverField,
      ) => {
        read(field);
        await null;
        read(field);
        return (parent as typeof box).box;
      };
      const resolvers = { 'Query.box': resolve, 'Box.box': resolve };
      for (let run = 0; run < 4; run++) {
        expect(await execute({ ...request, resolvers })).toEqual(expected);
        expect(await executeIncrementally({ ...request, resolvers })).toEqual(expected);
        expect(await execute({ ...request, variables: {}, resolvers })).not.toHaveProperty(
          'errors',
        );
      }
      expect(read).toHaveBeenCalled();
    }
  },
);

it('fails a deferred selection that a resolver read before', async () => {
  const names: (readonly string[])[] = [];
  const result = await executeIncrementally({
    schema,
    document: parse('query ($c: Boolean = true) { a ... @defer { box { x y @skip(if: $c) } } }'),
    variables: { c: null },
    root,
    resolvers: {
      'Query.box': (_parent, _args, _context, field) => {
        names.push(getSelection(field).names());
        return box;
      },
    },
  });
  if (!('next' in result)) throw new Error('Expected incremental delivery');
  await result.next();
  expect((await result.next()).value).toEqual({
    incremental: [{ id: '0', data: { box: null }, errors: [failed('box')] }],
    completed: [{ id: '0' }],
    hasNext: false,
  });
  expect(names).toEqual([['x']]);
});

it.each([
  '{ a box { x ... @defer(if: $c) { y } } }',
  '{ a box { x box { y ... @defer(if: $c) { x } } } }',
  '{ a box { x ... @defer { y box { x y @include(if: $c) } } } }',
  '{ a rows { x ... @defer { y @skip(if: $c) } } }',
])('delivers the same payloads after a resolver read of %s', async selection => {
  const deliver = async (read: boolean) => {
    const resolve: FieldResolver = (parent, _args, _context, field) => {
      if (read) [...getSelection(field).at('box')].concat([...getSelection(field)]);
      return (parent as Record<string, unknown>)[field.name];
    };
    const result = await executeIncrementally({
      schema,
      document: parse('query ($c: Boolean = true) ' + selection),
      variables: { c: null },
      root,
      resolvers: { 'Query.box': resolve, 'Query.rows': resolve, 'Box.box': resolve },
    });
    const values: unknown[] = [];
    if ('next' in result) for await (const value of result) values.push(value);
    else values.push(result);
    return values;
  };
  const expected = await deliver(false);
  expect(JSON.stringify(expected)).toContain('non-null input value');
  expect(await deliver(true)).toEqual(expected);
});
