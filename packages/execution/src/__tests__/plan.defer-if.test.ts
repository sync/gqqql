import { buildTestSchema } from '../../../../verification/helpers/schema';
import { Kind } from '@gqqql/ast';
import { fragmentArgumentsOption, resolveFeatures } from '@gqqql/ast/internal';
import { responseErrorCause } from '@gqqql/errors';
import { parse } from '@gqqql/query-parser';
import { parseWithFragmentArguments } from '@gqqql/query-parser/internal';
import { profileSchemaFromSDL, withIncrementalDirectives } from '@gqqql/schema/internal';
import { parseSchema } from '@gqqql/schema-parser';
import { validate } from '@gqqql/validation';
import { expect, it, vi } from 'vitest';
import {
  execute,
  executeIncrementally,
  getSelection,
  subscribe,
  type IncrementalExecutionResult,
  type IncrementalPayload,
} from '../index';
import {
  executeValidated,
  operationCost,
  operationDeadline,
  subscribeWithEventSchema,
} from '../internal';
import { collectFields, collectIncrementalFields, FragmentArgumentError, plan } from '../plan';

const sdl = `
  interface Node {
    a: Int
  }
  type Query {
    a: Int
    b: Int
    other: String
    box: Box
    strictBox: Box!
    node: Node
    items: [Int]
  }
  type Box implements Node {
    a: Int
    b: Int
  }
  type Other implements Node {
    a: Int
    c: Int
  }
`;

const ordinarySchema = buildTestSchema(sdl);
const schema = withIncrementalDirectives(ordinarySchema);
const fragmentSchema = profileSchemaFromSDL(
  parseSchema(sdl),
  resolveFeatures({ [fragmentArgumentsOption]: true, incrementalDelivery: true }),
);

const nullIfError = {
  message: 'Expected a non-null input value.',
  extensions: { inputPath: ['if'] },
};

async function collectFrames(
  result: IncrementalExecutionResult,
): Promise<readonly (IncrementalPayload | Awaited<IncrementalExecutionResult>)[]> {
  if (!('next' in result)) return [result];
  const frames: IncrementalPayload[] = [];
  for await (const frame of result) frames.push(frame);
  return frames;
}

it('coerces @defer arguments in collectFields and collectIncrementalFields', () => {
  const document = parse('query($on: Boolean) { a ... @defer(if: $on, label: "D") { b } }');
  const operation = plan(schema, document);

  const omitted = collectIncrementalFields(operation, operation.root, operation.rootType, {});
  expect(omitted.fields.map(field => field.name)).toEqual(['a']);
  expect(omitted.deferred).toHaveLength(1);
  expect(omitted.deferred[0].label).toBe('D');

  const enabled = collectIncrementalFields(operation, operation.root, operation.rootType, {
    on: true,
  });
  expect(enabled.fields.map(field => field.name)).toEqual(['a']);
  expect(enabled.deferred).toHaveLength(1);

  const disabled = collectIncrementalFields(operation, operation.root, operation.rootType, {
    on: false,
  });
  expect(disabled.fields.map(field => field.name)).toEqual(['a', 'b']);
  expect(disabled.deferred).toHaveLength(0);

  for (const run of [
    () => collectFields(operation, operation.root, operation.rootType, { on: null }),
    () => collectIncrementalFields(operation, operation.root, operation.rootType, { on: null }),
  ]) {
    let caught: unknown;
    try {
      run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FragmentArgumentError);
    expect((caught as FragmentArgumentError).error).toEqual(nullIfError);
  }
});

it('coerces literal @defer if and label arguments on unvalidated documents', () => {
  const nullIf = plan(schema, parse('{ a ... @defer(if: null) { b } }'));
  expect(() => collectFields(nullIf, nullIf.root, nullIf.rootType, {})).toThrowError();
  try {
    collectFields(nullIf, nullIf.root, nullIf.rootType, {});
  } catch (error) {
    expect(error).toBeInstanceOf(FragmentArgumentError);
    expect((error as FragmentArgumentError).error).toEqual(nullIfError);
  }

  const wrongIf = plan(schema, parse('{ a ... @defer(if: 123) { b } }'));
  try {
    collectIncrementalFields(wrongIf, wrongIf.root, wrongIf.rootType, {});
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(FragmentArgumentError);
    expect((error as FragmentArgumentError).error).toEqual({
      message: 'Expected an input value of type "Boolean".',
      extensions: { inputPath: ['if'] },
    });
  }

  const wrongLabel = plan(schema, parse('{ a ... @defer(label: 123) { b } }'));
  try {
    collectIncrementalFields(wrongLabel, wrongLabel.root, wrongLabel.rootType, {});
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(FragmentArgumentError);
    expect((error as FragmentArgumentError).error).toEqual({
      message: 'Expected an input value of type "String".',
      extensions: { inputPath: ['label'] },
    });
  }

  const nullLabel = plan(schema, parse('{ a ... @defer(label: null) { b } }'));
  const selected = collectIncrementalFields(nullLabel, nullLabel.root, nullLabel.rootType, {});
  expect(selected.deferred).toHaveLength(1);
  expect(selected.deferred[0].label).toBeUndefined();
});

it('ignores @defer on schemas without incremental delivery when unvalidated', async () => {
  const document = parse('query($on: Boolean) { a ... @defer(if: $on) { b } }');
  expect(
    await execute({
      schema: ordinarySchema,
      document,
      root: { a: 1, b: 2 },
      variables: { on: null },
    }),
  ).toEqual({ data: { a: 1, b: 2 } });
});

it('handles root @defer(if: $on) across execute, inline, and streaming delivery', async () => {
  const document = parse('query($on: Boolean) { a ... @defer(if: $on, label: "R") { b } }');
  expect(validate(schema, document)).toEqual([]);

  const root = { a: 1, b: 2 };
  for (const variables of [{}, { on: true }, { on: false }] as const) {
    expect(await execute({ schema, document, root, variables })).toEqual({ data: { a: 1, b: 2 } });
    expect(
      await executeIncrementally({ schema, document, root, variables }, { inline: true }),
    ).toEqual({ data: { a: 1, b: 2 } });

    const frames = await collectFrames(
      await executeIncrementally({ schema, document, root, variables }),
    );
    if (variables.on === false) {
      expect(frames).toEqual([{ data: { a: 1, b: 2 } }]);
    } else {
      expect(frames).toEqual([
        { data: { a: 1 }, pending: [{ id: '0', path: [], label: 'R' }], hasNext: true },
        { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
      ]);
    }
  }

  const resolveA = vi.fn(() => 1);
  const resolveB = vi.fn(() => 2);
  const request = {
    schema,
    document,
    variables: { on: null },
    resolvers: { 'Query.a': resolveA, 'Query.b': resolveB },
  };
  const expected = { data: null, errors: [nullIfError] };

  expect(await execute(request)).toEqual(expected);
  expect(await executeIncrementally(request, { inline: true })).toEqual(expected);
  expect(await collectFrames(await executeIncrementally(request))).toEqual([expected]);
  expect(resolveA).not.toHaveBeenCalled();
  expect(resolveB).not.toHaveBeenCalled();
});

it('handles nested @defer(if: $on) across execute, inline, streaming, and recipe reuse', async () => {
  const document = parse(`
    query($on: Boolean) {
      other
      box {
        a
        ... @defer(if: $on, label: "N") { b }
      }
    }
  `);
  expect(validate(schema, document)).toEqual([]);

  const root = { other: 'ok', box: { a: 1, b: 2 } };
  for (const variables of [{}, { on: true }, { on: false }, {}] as const) {
    expect(await execute({ schema, document, root, variables })).toEqual({
      data: { other: 'ok', box: { a: 1, b: 2 } },
    });
    expect(
      await executeIncrementally({ schema, document, root, variables }, { inline: true }),
    ).toEqual({
      data: { other: 'ok', box: { a: 1, b: 2 } },
    });

    const frames = await collectFrames(
      await executeIncrementally({ schema, document, root, variables }),
    );
    if (variables.on === false) {
      expect(frames).toEqual([{ data: { other: 'ok', box: { a: 1, b: 2 } } }]);
    } else {
      expect(frames).toEqual([
        {
          data: { other: 'ok', box: { a: 1 } },
          pending: [{ id: '0', path: ['box'], label: 'N' }],
          hasNext: true,
        },
        { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
      ]);
    }
  }

  const resolveA = vi.fn(() => 1);
  const resolveB = vi.fn(() => 2);
  const request = {
    schema,
    document,
    variables: { on: null },
    root: { other: 'ok', box: {} },
    resolvers: {
      'Query.box': async () => ({}),
      'Box.a': resolveA,
      'Box.b': resolveB,
    },
  };
  const expected = {
    data: { other: 'ok', box: null },
    errors: [{ ...nullIfError, path: ['box'] }],
  };

  expect(await execute(request)).toEqual(expected);
  expect(await executeIncrementally(request, { inline: true })).toEqual(expected);
  expect(await collectFrames(await executeIncrementally(request))).toEqual([expected]);
  expect(resolveA).not.toHaveBeenCalled();
  expect(resolveB).not.toHaveBeenCalled();
});

it('propagates nested @defer(if: $on) null errors through non-null parents', async () => {
  const document = parse('query($on: Boolean) { strictBox { a ... @defer(if: $on) { b } } }');
  expect(validate(schema, document)).toEqual([]);
  const request = {
    schema,
    document,
    variables: { on: null },
    root: { strictBox: { a: 1, b: 2 } },
  };
  const expected = {
    data: null,
    errors: [{ ...nullIfError, path: ['strictBox'] }],
  };

  expect(await execute(request)).toEqual(expected);
  expect(await executeIncrementally(request, { inline: true })).toEqual(expected);
  expect(await collectFrames(await executeIncrementally(request))).toEqual([expected]);
});

it('enforces @defer(if: $fOn) with fragment arguments across all execution modes', async () => {
  const document = parseWithFragmentArguments(`
    query($opOn: Boolean) {
      other
      box { ...F(fOn: $opOn) }
    }
    fragment F($fOn: Boolean) on Box {
      a
      ... @defer(if: $fOn, label: "FA") { b }
    }
  `);
  expect(validate(fragmentSchema, document)).toEqual([]);

  const root = { other: 'ok', box: { a: 1, b: 2 } };
  for (const variables of [{}, { opOn: true }, { opOn: false }] as const) {
    expect(await execute({ schema: fragmentSchema, document, root, variables })).toEqual({
      data: { other: 'ok', box: { a: 1, b: 2 } },
    });
    expect(
      await executeIncrementally(
        { schema: fragmentSchema, document, root, variables },
        { inline: true },
      ),
    ).toEqual({
      data: { other: 'ok', box: { a: 1, b: 2 } },
    });

    const frames = await collectFrames(
      await executeIncrementally({ schema: fragmentSchema, document, root, variables }),
    );
    if (variables.opOn === false) {
      expect(frames).toEqual([{ data: { other: 'ok', box: { a: 1, b: 2 } } }]);
    } else {
      expect(frames).toEqual([
        {
          data: { other: 'ok', box: { a: 1 } },
          pending: [{ id: '0', path: ['box'], label: 'FA' }],
          hasNext: true,
        },
        { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
      ]);
    }
  }

  const nullRequest = {
    schema: fragmentSchema,
    document,
    root,
    variables: { opOn: null },
  };
  const expectedNull = {
    data: { other: 'ok', box: null },
    errors: [
      {
        message: 'Expected a non-null input value.',
        path: ['box'],
        extensions: { inputPath: ['if'], coordinate: 'Query.box' },
      },
    ],
  };

  expect(await execute(nullRequest)).toEqual(expectedNull);
  expect(await executeIncrementally(nullRequest, { inline: true })).toEqual(expectedNull);
  expect(await collectFrames(await executeIncrementally(nullRequest))).toEqual([expectedNull]);

  const omittedSpreadDoc = parseWithFragmentArguments(`
    query {
      box { ...F }
    }
    fragment F($fOn: Boolean) on Box {
      a
      ... @defer(if: $fOn, label: "Omit") { b }
    }
  `);
  expect(validate(fragmentSchema, omittedSpreadDoc)).toEqual([]);
  const omittedFrames = await collectFrames(
    await executeIncrementally({ schema: fragmentSchema, document: omittedSpreadDoc, root }),
  );
  expect(omittedFrames).toEqual([
    {
      data: { box: { a: 1 } },
      pending: [{ id: '0', path: ['box'], label: 'Omit' }],
      hasNext: true,
    },
    { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
  ]);

  const literalNullSpreadDoc = parseWithFragmentArguments(`
    query {
      box { ...F(fOn: null) }
    }
    fragment F($fOn: Boolean) on Box {
      a
      ... @defer(if: $fOn) { b }
    }
  `);
  expect(validate(fragmentSchema, literalNullSpreadDoc)).toEqual([]);
  const literalNullRequest = { schema: fragmentSchema, document: literalNullSpreadDoc, root };
  const expectedLiteralNull = {
    data: { box: null },
    errors: [
      {
        message: 'Expected a non-null input value.',
        path: ['box'],
        extensions: { inputPath: ['if'], coordinate: 'Query.box' },
      },
    ],
  };
  expect(await execute(literalNullRequest)).toEqual(expectedLiteralNull);
  expect(await executeIncrementally(literalNullRequest, { inline: true })).toEqual(
    expectedLiteralNull,
  );
  expect(await collectFrames(await executeIncrementally(literalNullRequest))).toEqual([
    expectedLiteralNull,
  ]);
});

it('leaves failing @defer(if: $on) to live completion during resolver selection inspection', async () => {
  const document = parse(
    'query($on: Boolean) { a: box { a ... @defer(if: $on) { b } } b: box { a ... @defer(if: $on) { b } } }',
  );
  expect(validate(schema, document)).toEqual([]);
  const result = await execute({
    schema,
    document,
    variables: { on: null },
    resolvers: {
      'Query.box': (_parent, _args, _context, field) => {
        expect(getSelection(field).names()).toEqual(['a', 'b']);
        return field.responseKey === 'a' ? null : { a: 1, b: 2 };
      },
    },
  });
  expect(result).toEqual({
    data: { a: null, b: null },
    errors: [{ ...nullIfError, path: ['b'] }],
  });
});

it('does not evaluate @defer(if: $on) on skipped or non-matching fragments', async () => {
  const document = parse(`
    query($on: Boolean) {
      node {
        a
        ... @skip(if: true) @defer(if: $on) { ... on Box { b } }
        ... on Other @defer(if: $on) { c }
      }
    }
  `);
  expect(validate(schema, document)).toEqual([]);
  const root = { node: { __typename: 'Box', a: 1, b: 2 } };
  expect(await execute({ schema, document, root, variables: { on: null } })).toEqual({
    data: { node: { a: 1 } },
  });
  expect(
    await executeIncrementally(
      { schema, document, root, variables: { on: null } },
      { inline: true },
    ),
  ).toEqual({
    data: { node: { a: 1 } },
  });
  expect(
    await collectFrames(
      await executeIncrementally({ schema, document, root, variables: { on: null } }),
    ),
  ).toEqual([{ data: { node: { a: 1 } } }]);
});

it('defers inner @defer(if: $on) coercion until the outer deferred stage executes', async () => {
  const document = parse('query($on: Boolean) { a ... @defer { ... @defer(if: $on) { b } } }');
  expect(validate(schema, document)).toEqual([]);
  const frames = await collectFrames(
    await executeIncrementally({
      schema,
      document,
      root: { a: 1, b: 2 },
      variables: { on: null },
    }),
  );
  expect(frames).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [nullIfError] }], hasNext: false },
  ]);
});

it('does not coerce authored @defer on schemas without incrementalDelivery enabled', async () => {
  const authoredOrdinary = buildTestSchema(`
    directive @defer(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
    type Query { a: Int b: Int box: Box }
    type Box { a: Int b: Int }
  `);
  const rootDoc = parse('query($on: Boolean) { a ... @defer(if: $on) { b } }');
  const nestedDoc = parse('query($on: Boolean) { box { a ... @defer(if: $on) { b } } }');
  expect(
    await execute({
      schema: authoredOrdinary,
      document: rootDoc,
      root: { a: 1, b: 2 },
      variables: { on: null },
    }),
  ).toEqual({ data: { a: 1, b: 2 } });
  expect(
    await execute({
      schema: authoredOrdinary,
      document: nestedDoc,
      root: { box: { a: 1, b: 2 } },
      variables: { on: null },
    }),
  ).toEqual({ data: { box: { a: 1, b: 2 } } });
});

it('keeps root @defer(if: $on) null error as an execution error even with operationCost enabled', async () => {
  const document = parse('query($on: Boolean) { a ... @defer(if: $on) { b } }');
  const request = {
    schema,
    document,
    root: { a: 1, b: 2 },
    variables: { on: null },
    [operationCost]: 100,
  };
  const expected = { data: null, errors: [nullIfError] };
  expect(await execute(request)).toEqual(expected);
  expect(await executeIncrementally(request, { inline: true })).toEqual(expected);
  expect(await collectFrames(await executeIncrementally(request))).toEqual([expected]);
});

it('coerces @defer(if: $on) even when the same fragment was already visited earlier', async () => {
  const document = parse(`
    query($on: Boolean) { a ...F ...F @defer(if: $on) }
    fragment F on Query { b }
  `);
  expect(validate(schema, document)).toEqual([]);
  const request = { schema, document, root: { a: 1, b: 2 }, variables: { on: null } };
  const expected = { data: null, errors: [nullIfError] };
  expect(await execute(request)).toEqual(expected);
  expect(await executeIncrementally(request, { inline: true })).toEqual(expected);
  expect(await collectFrames(await executeIncrementally(request))).toEqual([expected]);
});

it('honors authored @defer directive definitions on native/runtime subscribe and bare @defer defaults', async () => {
  const nullableDefer = profileSchemaFromSDL(
    parseSchema(`
      directive @defer(if: Boolean = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int }
      type Subscription { ev: Box }
      type Box { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const stripped = buildTestSchema(`
    type Query { a: Int }
    type Subscription { ev: Box }
    type Box { a: Int b: Int }
  `);
  const subDoc = parse('subscription($on: Boolean) { ev { a ... @defer(if: $on) { b } } }');
  const subscribeResolvers = {
    'Subscription.ev': async function* () {
      yield { ev: { a: 1, b: 2 } };
    },
  };
  const nativeSub = (await subscribe({
    schema: nullableDefer,
    document: subDoc,
    variables: { on: null },
    subscribeResolvers,
  })) as AsyncIterableIterator<unknown>;
  const runtimeSub = (await subscribeWithEventSchema(
    {
      schema: stripped,
      document: subDoc,
      variables: { on: null },
      subscribeResolvers,
    },
    nullableDefer,
  )) as AsyncIterableIterator<unknown>;
  try {
    expect((await nativeSub.next()).value).toEqual({ data: { ev: { a: 1, b: 2 } } });
    expect((await runtimeSub.next()).value).toEqual({ data: { ev: { a: 1, b: 2 } } });
  } finally {
    await nativeSub.return?.();
    await runtimeSub.return?.();
  }

  const falseDefaultDefer = profileSchemaFromSDL(
    parseSchema(`
      directive @defer(if: Boolean! = false, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const bareDoc = parse('{ a ... @defer { b } }');
  const labeledDoc = parse('{ a ... @defer(label: "x") { b } }');
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: falseDefaultDefer,
        document: bareDoc,
        root: { a: 1, b: 2 },
      }),
    ),
  ).toEqual([{ data: { a: 1, b: 2 } }]);
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: falseDefaultDefer,
        document: labeledDoc,
        root: { a: 1, b: 2 },
      }),
    ),
  ).toEqual([{ data: { a: 1, b: 2 } }]);
});

it('detects variables nested inside authored @defer argument literals across cached recipe runs', async () => {
  const authoredSchema = profileSchemaFromSDL(
    parseSchema(`
      input Config { n: Int! }
      directive @defer(if: Boolean! = true, label: String, extra: Config) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const document = parse('query($n: Int!) { a ... @defer(extra: { n: $n }) { b } }');
  expect(validate(authoredSchema, document)).toEqual([]);

  for (let run = 0; run < 3; run++) {
    expect(
      await collectFrames(
        await executeIncrementally({
          schema: authoredSchema,
          document,
          root: { a: 1, b: 2 },
          variables: { n: run + 1 },
        }),
      ),
    ).toEqual([
      { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
      { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
    ]);
    expect(
      await executeValidated(
        {
          schema: authoredSchema,
          document,
          root: { a: 1, b: 2 },
          variables: { n: run + 1 },
        },
        true,
      ),
    ).toEqual({ data: { a: 1, b: 2 } });
  }
});

it('preserves outer deferred stages when an inner @defer with skipped fields still needs live coercion', async () => {
  const document = parse(`
    query($on: Boolean) {
      a
      ... @defer {
        ... @defer(if: $on) {
          b @skip(if: true)
        }
      }
    }
  `);
  expect(validate(schema, document)).toEqual([]);
  const request = { schema, document, root: { a: 1, b: 2 }, variables: { on: null } };

  expect(await executeIncrementally(request, { inline: true })).toEqual({
    data: null,
    errors: [nullIfError],
  });
  expect(await collectFrames(await executeIncrementally(request))).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [nullIfError] }], hasNext: false },
  ]);
});

it('keeps deferred fragment-argument coercion inside the owning deferred stage', async () => {
  const fragSchema = profileSchemaFromSDL(
    parseSchema(`
      type Query { a(n: Int): Int b(n: Int): Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const nonOverlapping = parseWithFragmentArguments(
    `
      query($x: Int) {
        a
        ... @defer {
          ...F(x: $x)
        }
      }
      fragment F($x: Int! = 1) on Query { b(n: $x) }
    `,
  );
  expect(validate(fragSchema, nonOverlapping)).toEqual([]);
  const frames = await collectFrames(
    await executeIncrementally({
      schema: fragSchema,
      document: nonOverlapping,
      root: { a: 1, b: 2 },
      variables: { x: null },
    }),
  );
  expect(frames).toHaveLength(2);
  expect(frames[0]).toEqual({
    data: { a: 1 },
    pending: [{ id: '0', path: [] }],
    hasNext: true,
  });
  const nullXError = {
    message: 'Expected a non-null input value.',
    extensions: { inputPath: ['x'] },
  };
  expect(frames[1]).toEqual({
    completed: [{ id: '0', errors: [nullXError] }],
    hasNext: false,
  });

  const overlapping = parseWithFragmentArguments(
    `
      query($x: Int) {
        a
        ... @defer {
          ...F(x: $x)
        }
      }
      fragment F($x: Int! = 1) on Query { a b(n: $x) }
    `,
  );
  expect(validate(fragSchema, overlapping)).toEqual([]);
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: fragSchema,
        document: overlapping,
        root: { a: 1, b: 2 },
        variables: { x: null },
      }),
    ),
  ).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [nullXError] }], hasNext: false },
  ]);
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: fragSchema,
        document: overlapping,
        root: { a: 1, b: 2 },
        variables: { x: 2 },
      }),
    ),
  ).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
  ]);
});

it('switches to operation variables for unparameterized spreads inside deferred fragment scopes', async () => {
  const fragSchema = profileSchemaFromSDL(
    parseSchema(`
      type Query { a: Int b: Int c: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const document = parseWithFragmentArguments(`
    query($on: Boolean = true) {
      a
      ...Outer
    }
    fragment Outer($on: Boolean = false) on Query {
      c @include(if: $on)
      ... @defer {
        ...Inner
      }
    }
    fragment Inner on Query {
      b @include(if: $on)
    }
  `);
  expect(validate(fragSchema, document)).toEqual([]);
  const request = { schema: fragSchema, document, root: { a: 1, b: 2, c: 3 } };

  expect(await executeIncrementally(request, { inline: true })).toEqual({
    data: { a: 1, b: 2 },
  });
  expect(await collectFrames(await executeIncrementally(request))).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
  ]);
});

it('excludes disabled fragment-guarded fields from overlap detection so sibling deferred errors stay in their own stage', async () => {
  const fragSchema = profileSchemaFromSDL(
    parseSchema(`
      type Query { a: Int b: Int c: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const document = parseWithFragmentArguments(`
    query($on: Boolean) {
      a
      ... @defer {
        ...F
      }
      ... @defer {
        ... @defer(if: $on) {
          c
        }
      }
    }
    fragment F($show: Boolean! = false) on Query {
      a @include(if: $show)
      b
    }
  `);
  expect(validate(fragSchema, document)).toEqual([]);
  const frames = await collectFrames(
    await executeIncrementally({
      schema: fragSchema,
      document,
      root: { a: 1, b: 2, c: 3 },
      variables: { on: null },
    }),
  );
  expect(frames[0]).toEqual({
    data: { a: 1 },
    pending: [
      { id: '0', path: [] },
      { id: '1', path: [] },
    ],
    hasNext: true,
  });
  expect(frames.slice(1)).toContainEqual(
    expect.objectContaining({
      completed: expect.arrayContaining([{ id: '1', errors: [nullIfError] }]),
    }),
  );
});

it('drops provably valid disabled nested defers that contribute no fields', async () => {
  const document = parse(`
    query {
      a
      ... @defer {
        ... @defer(if: false) {
          b @skip(if: true)
        }
      }
    }
  `);
  expect(validate(schema, document)).toEqual([]);
  expect(
    await collectFrames(
      await executeIncrementally({
        schema,
        document,
        root: { a: 1, b: 2 },
      }),
    ),
  ).toEqual([{ data: { a: 1 } }]);
});

it('uses request scalar hooks for authored @defer arguments and skips static recipe baking', async () => {
  const customSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(if: Boolean! = true, label: String, extra: Tag) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const document = parse('{ a ... @defer(extra: "ok") { b } }');
  const coerceLiteral = vi.fn((node: unknown) => node);
  const scalars = new Map([['Tag', { coerceLiteral }]]);

  for (let run = 0; run < 3; run++) {
    expect(
      await collectFrames(
        await executeIncrementally({
          schema: customSchema,
          document,
          root: { a: 1, b: 2 },
          scalars,
        }),
      ),
    ).toEqual([
      { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
      { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
    ]);
    expect(
      await executeValidated(
        {
          schema: customSchema,
          document,
          root: { a: 1, b: 2 },
          scalars,
        },
        true,
      ),
    ).toEqual({ data: { a: 1, b: 2 } });
  }
  expect(coerceLiteral).toHaveBeenCalled();
});

it('preserves lexical false guards and omitted-variable defaults in partial fragment probing', async () => {
  const fragSchema = profileSchemaFromSDL(
    parseSchema(`
      type Query { a: Int b(n: Int): Int c: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const lexicalDoc = parseWithFragmentArguments(`
    query($x: Int, $on: Boolean) {
      a
      ...Outer(x: $x)
    }
    fragment Outer($x: Int, $flag: Boolean = false) on Query {
      ... @defer {
        ...Inner(x: $x, show: $flag)
      }
      ... @defer {
        ... @defer(if: $on) {
          c
        }
      }
    }
    fragment Inner($x: Int! = 1, $show: Boolean = true) on Query {
      a @include(if: $show)
      b(n: $x)
    }
  `);
  expect(validate(fragSchema, lexicalDoc)).toEqual([]);
  const lexicalFrames = await collectFrames(
    await executeIncrementally({
      schema: fragSchema,
      document: lexicalDoc,
      root: { a: 1, b: 2, c: 3 },
      variables: { x: null, on: null },
    }),
  );
  expect(lexicalFrames[0]).toEqual({
    data: { a: 1 },
    pending: [
      { id: '0', path: [] },
      { id: '1', path: [] },
    ],
    hasNext: true,
  });

  const omittedDoc = parseWithFragmentArguments(`
    query($x: Int, $opt: Boolean, $on: Boolean) {
      a
      ... @defer {
        ...Inner(x: $x, show: $opt)
      }
      ... @defer {
        ... @defer(if: $on) {
          c
        }
      }
    }
    fragment Inner($x: Int! = 1, $show: Boolean = false) on Query {
      a @include(if: $show)
      b(n: $x)
    }
  `);
  expect(validate(fragSchema, omittedDoc)).toEqual([]);
  const omittedFrames = await collectFrames(
    await executeIncrementally({
      schema: fragSchema,
      document: omittedDoc,
      root: { a: 1, b: 2, c: 3 },
      variables: { x: null, on: null },
    }),
  );
  expect(omittedFrames[0]).toEqual({
    data: { a: 1 },
    pending: [
      { id: '0', path: [] },
      { id: '1', path: [] },
    ],
    hasNext: true,
  });
});

it('does not invoke custom-scalar hooks inside deferred spreads before the deferred stage starts', async () => {
  const customFragSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      input Wrap { tag: Tag, other: Tag }
      type Query { a: Int b(w: Wrap): Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const document = parseWithFragmentArguments(`
    query($t: Tag) {
      a
      ... @defer {
        ...F(w: { tag: "lit", other: $t })
      }
    }
    fragment F($w: Wrap, $show: Boolean = false) on Query {
      a @include(if: $show)
      b(w: $w)
    }
  `);
  const coerceLiteral = vi.fn((node: unknown) => node);
  const coerceInput = vi.fn((value: unknown) => value);
  const scalars = new Map([['Tag', { coerceLiteral, coerceInput }]]);
  expect(validate(customFragSchema, document, { scalars })).toEqual([]);
  coerceLiteral.mockClear();

  const abandoned = await executeIncrementally({
    schema: customFragSchema,
    document,
    root: { a: 1, b: 2 },
    variables: { t: 'v1' },
    scalars,
    validate: false,
  });
  expect('next' in abandoned).toBe(true);
  if (!('next' in abandoned)) return;
  expect((await abandoned.next()).value).toEqual({
    data: { a: 1 },
    pending: [{ id: '0', path: [] }],
    hasNext: true,
  });
  expect(coerceLiteral).not.toHaveBeenCalled();
  await abandoned.return?.();
  expect(coerceLiteral).not.toHaveBeenCalled();

  const consumed = await executeIncrementally({
    schema: customFragSchema,
    document,
    root: { a: 1, b: 2 },
    variables: { t: 'v2' },
    scalars,
    validate: false,
  });
  expect('next' in consumed).toBe(true);
  if (!('next' in consumed)) return;
  expect((await consumed.next()).value).toEqual({
    data: { a: 1 },
    pending: [{ id: '0', path: [] }],
    hasNext: true,
  });
  expect(coerceLiteral).toHaveBeenCalledTimes(0);
  expect((await consumed.next()).value).toEqual({
    incremental: [{ id: '0', data: { b: 2 } }],
    completed: [{ id: '0' }],
    hasNext: false,
  });
  expect(coerceLiteral).toHaveBeenCalledTimes(1);
});

it('isolates maxPending overflow defer coercion failures from rows that already own a pending stage', async () => {
  const listSchema = profileSchemaFromSDL(
    parseSchema(`
      type Query { boxes: [Box] }
      type Box { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const document = parse(`
    query($on: Boolean) {
      boxes {
        a
        ... @defer {
          ... @defer(if: $on) { b }
        }
      }
    }
  `);
  expect(validate(listSchema, document)).toEqual([]);
  const frames = await collectFrames(
    await executeIncrementally(
      {
        schema: listSchema,
        document,
        root: {
          boxes: [
            { a: 1, b: 10 },
            { a: 2, b: 20 },
          ],
        },
        variables: { on: null },
      },
      { maxPending: 1 },
    ),
  );
  expect(frames).toEqual([
    {
      data: { boxes: [{ a: 1 }, null] },
      errors: [
        {
          message: 'Expected a non-null input value.',
          path: ['boxes', 1],
          extensions: { inputPath: ['if'] },
        },
      ],
      pending: [{ id: '0', path: ['boxes', 0] }],
      hasNext: true,
    },
    {
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'Expected a non-null input value.',
              path: ['boxes', 0],
              extensions: { inputPath: ['if'] },
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);
});

it('skips custom-scalar @defer hooks during selection inspection and coerces once on overlap', async () => {
  const customSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(if: Boolean! = true, label: String, extra: Tag) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b: Int box: Box }
      type Box { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const inspectDoc = parse('{ box { a ... @defer(extra: "tag") { b } } }');
  const coerceLiteral = vi.fn((node: unknown) => node);
  const scalars = new Map([['Tag', { coerceLiteral }]]);

  expect(
    await executeIncrementally({
      schema: customSchema,
      document: inspectDoc,
      scalars,
      validate: false,
      resolvers: {
        'Query.box': (_parent, _args, _context, field) => {
          expect(getSelection(field).names()).toContain('a');
          return null;
        },
      },
    }),
  ).toEqual({ data: { box: null } });
  expect(coerceLiteral).toHaveBeenCalledTimes(0);

  expect(
    await collectFrames(
      await executeIncrementally({
        schema: customSchema,
        document: inspectDoc,
        scalars,
        validate: false,
        resolvers: {
          'Query.box': (_parent, _args, _context, field) => {
            expect(getSelection(field).names()).toContain('a');
            return { a: 1, b: 2 };
          },
        },
      }),
    ),
  ).toEqual([
    { data: { box: { a: 1 } }, pending: [{ id: '0', path: ['box'] }], hasNext: true },
    { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(coerceLiteral).toHaveBeenCalledTimes(1);

  coerceLiteral.mockClear();
  const overlapDoc = parse('{ a ... @defer(extra: "tag") { a b } }');
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: customSchema,
        document: overlapDoc,
        root: { a: 1, b: 2 },
        scalars,
        validate: false,
      }),
    ),
  ).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(coerceLiteral).toHaveBeenCalledTimes(1);

  const fragCustomSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(if: Boolean! = true, label: String, extra: Tag) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b(n: Int): Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  coerceLiteral.mockClear();
  const paramOverlapDoc = parseWithFragmentArguments(`
    query {
      a
      ...F(n: 1)
    }
    fragment F($n: Int) on Query {
      ... @defer(extra: "tag") {
        a
        b(n: $n)
      }
    }
  `);
  expect(validate(fragCustomSchema, paramOverlapDoc, { scalars })).toEqual([]);
  coerceLiteral.mockClear();
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: fragCustomSchema,
        document: paramOverlapDoc,
        root: { a: 1, b: 2 },
        scalars,
        validate: false,
      }),
    ),
  ).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { incremental: [{ id: '0', data: { b: 2 } }], completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(coerceLiteral).toHaveBeenCalledTimes(1);
});

it('stops coercing subsequent @defer custom scalar arguments after abort or deadline expiry', async () => {
  const customSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(if: Boolean! = true, label: String, extra: Tag) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true }),
  );
  const doc = parse(`
    {
      ... @defer(extra: "first") { a }
      ... @defer(extra: "second") { b }
    }
  `);

  const controller = new AbortController();
  const seenAbort: unknown[] = [];
  const abortScalars = new Map([
    [
      'Tag',
      {
        coerceLiteral(node: unknown) {
          const value = (node as { readonly value?: unknown }).value;
          seenAbort.push(value);
          controller.abort('stop');
          return value;
        },
      },
    ],
  ]);
  const abortFrames = await collectFrames(
    await executeIncrementally({
      schema: customSchema,
      document: doc,
      root: { a: 1, b: 2 },
      scalars: abortScalars,
      signal: controller.signal,
      validate: false,
    }),
  );
  expect(seenAbort).toEqual(['first']);
  expect(abortFrames).toEqual([{ data: null, errors: [{ message: 'Execution was aborted.' }] }]);

  const execController = new AbortController();
  const seenExecAbort: unknown[] = [];
  const execAbortScalars = new Map([
    [
      'Tag',
      {
        coerceLiteral(node: unknown) {
          const value = (node as { readonly value?: unknown }).value;
          seenExecAbort.push(value);
          execController.abort('stop');
          return value;
        },
      },
    ],
  ]);
  expect(
    await execute({
      schema: customSchema,
      document: doc,
      root: { a: 1, b: 2 },
      scalars: execAbortScalars,
      signal: execController.signal,
      validate: false,
    }),
  ).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect(seenExecAbort).toEqual(['first']);

  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const seenTimeout: unknown[] = [];
    const timeoutScalars = new Map([
      [
        'Tag',
        {
          coerceLiteral(node: unknown) {
            const value = (node as { readonly value?: unknown }).value;
            seenTimeout.push(value);
            clock.mockReturnValue(20);
            return value;
          },
        },
      ],
    ]);
    const timeoutFrames = await collectFrames(
      await executeIncrementally({
        schema: customSchema,
        document: doc,
        root: { a: 1, b: 2 },
        scalars: timeoutScalars,
        validate: false,
        ...{ [operationDeadline]: 10 },
      }),
    );
    expect(seenTimeout).toEqual(['first']);
    expect(timeoutFrames).toMatchObject([
      {
        data: { a: null, b: null },
        errors: [
          { path: ['a'], extensions: { code: 'OPERATION_TIMEOUT' } },
          { path: ['b'], extensions: { code: 'OPERATION_TIMEOUT' } },
        ],
      },
    ]);

    clock.mockReturnValue(0);
    seenTimeout.length = 0;
    expect(
      await execute({
        schema: customSchema,
        document: doc,
        root: { a: 1, b: 2 },
        scalars: timeoutScalars,
        validate: false,
        ...{ [operationDeadline]: 10 },
      }),
    ).toMatchObject({
      data: { a: null, b: null },
      errors: [
        { path: ['a'], extensions: { code: 'OPERATION_TIMEOUT' } },
        { path: ['b'], extensions: { code: 'OPERATION_TIMEOUT' } },
      ],
    });
    expect(seenTimeout).toEqual(['first']);
  } finally {
    clock.mockRestore();
  }
});

it('stops multi-argument @defer, throwing deadline hooks, parameterized spread hooks and dead overflow rows', async () => {
  const multiSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(
        if: Boolean! = true
        label: String
        first: Tag
        second: Tag
        tags: [Tag]
      ) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b: Int box: Box }
      type Box { req: Int! b: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );

  for (const query of [
    '{ ... @defer(first: "one", second: "two") { a } }',
    '{ ... @defer(tags: ["one", "two"]) { a } }',
  ]) {
    const controller = new AbortController();
    const seen: unknown[] = [];
    const frames = await collectFrames(
      await executeIncrementally({
        schema: multiSchema,
        document: parse(query),
        root: { a: 1 },
        signal: controller.signal,
        validate: false,
        scalars: new Map([
          [
            'Tag',
            {
              coerceLiteral(node: unknown) {
                const value = (node as { readonly value?: unknown }).value;
                seen.push(value);
                controller.abort('stop');
                return value;
              },
            },
          ],
        ]),
      }),
    );
    expect(seen).toEqual(['one']);
    expect(frames).toEqual([{ data: null, errors: [{ message: 'Execution was aborted.' }] }]);
  }

  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const seenThrow: unknown[] = [];
    const throwingFrames = await collectFrames(
      await executeIncrementally({
        schema: multiSchema,
        document: parse('{ ... @defer(first: "boom", second: "skipped") { a } }'),
        root: { a: 1 },
        validate: false,
        scalars: new Map([
          [
            'Tag',
            {
              coerceLiteral(node: unknown) {
                const value = (node as { readonly value?: unknown }).value;
                seenThrow.push(value);
                clock.mockReturnValue(20);
                throw new Error('late-scalar-throw');
              },
            },
          ],
        ]),
        ...{ [operationDeadline]: 10 },
      }),
    );
    expect(seenThrow).toEqual(['boom']);
    expect(throwingFrames).toMatchObject([
      {
        data: { a: null },
        errors: [{ path: ['a'], extensions: { code: 'OPERATION_TIMEOUT' } }],
      },
    ]);

    clock.mockReturnValue(0);
    const seenSpreads: unknown[] = [];
    const spreadDoc = parseWithFragmentArguments(`
      query {
        ...F(t: "first") @defer
        ...G(t: "second") @defer
      }
      fragment F($t: Tag) on Query { a }
      fragment G($t: Tag) on Query { b }
    `);
    const spreadFrames = await collectFrames(
      await executeIncrementally({
        schema: multiSchema,
        document: spreadDoc,
        root: { a: 1, b: 2 },
        validate: false,
        scalars: new Map([
          [
            'Tag',
            {
              coerceLiteral(node: unknown) {
                const value = (node as { readonly value?: unknown }).value;
                seenSpreads.push(value);
                clock.mockReturnValue(20);
                return value;
              },
            },
          ],
        ]),
        ...{ [operationDeadline]: 10 },
      }),
    );
    expect(seenSpreads).toEqual(['first']);
    expect(spreadFrames).toMatchObject([
      {
        data: { a: null, b: null },
        errors: [
          { path: ['a'], extensions: { code: 'OPERATION_TIMEOUT' } },
          { path: ['b'], extensions: { code: 'OPERATION_TIMEOUT' } },
        ],
      },
    ]);
  } finally {
    clock.mockRestore();
  }

  const deadOverflowHook = vi.fn((node: unknown) => node);
  const deadOverflowFrames = await collectFrames(
    await executeIncrementally(
      {
        schema: multiSchema,
        document: parse('{ box { req ... @defer { ... @defer(first: "dead") { b } } } }'),
        root: { box: { req: null, b: 2 } },
        validate: false,
        scalars: new Map([['Tag', { coerceLiteral: deadOverflowHook }]]),
      },
      { maxPending: 0 },
    ),
  );
  expect(deadOverflowFrames).toMatchObject([
    {
      data: { box: null },
      errors: [{ path: ['box', 'req'] }],
    },
  ]);
  expect(deadOverflowHook).not.toHaveBeenCalled();
});

it('skips dead queued rows, reuses fragment coercion on built-in defer overlap, keeps deadline over spread errors and guards request preparation', async () => {
  const fullSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(
        if: Boolean! = true
        label: String
        first: Tag
        second: Tag
      ) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b(tag: Tag): Tag box: Box }
      type Box { child: Child req: Int! }
      type Child { a: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );

  for (const run of [
    (req: Parameters<typeof execute>[0]) => execute(req),
    async (req: Parameters<typeof executeIncrementally>[0]) =>
      (await collectFrames(await executeIncrementally(req)))[0],
  ]) {
    const controller = new AbortController();
    const deadHook = vi.fn((node: unknown) => {
      controller.abort('dead-row');
      return node;
    });
    const res = await run({
      schema: fullSchema,
      document: parse('{ box { child { ... @defer(first: "dead") { a } } req } }'),
      root: { box: { child: { a: 1 }, req: null } },
      signal: controller.signal,
      validate: false,
      scalars: new Map([['Tag', { coerceLiteral: deadHook }]]),
    });
    expect(res).toMatchObject({
      data: { box: null },
      errors: [{ path: ['box', 'req'] }],
    });
    expect(deadHook).not.toHaveBeenCalled();
  }

  const builtinDeferSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      type Query { a: Int b(tag: Tag): String }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  let calls = 0;
  const onceTag = vi.fn((node: unknown) => {
    if (++calls > 1) throw new Error('repeated-coercion');
    return (node as { readonly value?: unknown }).value;
  });
  const overlapDoc = parseWithFragmentArguments(`
    query { a ...F(t: "x") @defer }
    fragment F($t: Tag) on Query { a b(tag: $t) }
  `);
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: builtinDeferSchema,
        document: overlapDoc,
        root: { a: 1 },
        resolvers: { 'Query.b': (_p, args) => args.tag },
        validate: false,
        scalars: new Map([['Tag', { coerceLiteral: onceTag }]]),
      }),
    ),
  ).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { incremental: [{ id: '0', data: { b: 'x' } }], completed: [{ id: '0' }], hasNext: false },
  ]);
  expect(onceTag).toHaveBeenCalledTimes(1);

  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const spreadErrorDoc = parseWithFragmentArguments(`
      query($n: Int) {
        ... @defer(first: "slow") { a }
        ...Bad(n: $n)
      }
      fragment Bad($n: Int! = 1) on Query { b }
    `);
    const frames = await collectFrames(
      await executeIncrementally({
        schema: fullSchema,
        document: spreadErrorDoc,
        root: { a: 1, b: 'ok' },
        variables: { n: null },
        validate: false,
        scalars: new Map([
          [
            'Tag',
            {
              coerceLiteral(node: unknown) {
                clock.mockReturnValue(20);
                return (node as { readonly value?: unknown }).value;
              },
            },
          ],
        ]),
        ...{ [operationDeadline]: 10 },
      }),
    );
    expect(frames).toMatchObject([
      {
        data: { a: null, b: null },
        errors: [
          { path: ['a'], extensions: { code: 'OPERATION_TIMEOUT' } },
          { path: ['b'], extensions: { code: 'OPERATION_TIMEOUT' } },
        ],
      },
    ]);
  } finally {
    clock.mockRestore();
  }

  const valController = new AbortController();
  const seenVal: unknown[] = [];
  const valResult = await executeIncrementally({
    schema: fullSchema,
    document: parse('{ ... @defer(first: "a", second: "b") { a } }'),
    root: { a: 1 },
    signal: valController.signal,
    scalars: new Map([
      [
        'Tag',
        {
          coerceLiteral(node: unknown) {
            const value = (node as { readonly value?: unknown }).value;
            seenVal.push(value);
            valController.abort('stop');
            return value;
          },
        },
      ],
    ]),
  });
  expect(valResult).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect(seenVal).toEqual(['a']);

  const costController = new AbortController();
  const seenCost: unknown[] = [];
  const costDoc = parseWithFragmentArguments(`
    query {
      ...F(t: "a")
      ...G(t: "b")
    }
    fragment F($t: Tag) on Query { a }
    fragment G($t: Tag) on Query { b(tag: $t) }
  `);
  const costResult = await execute({
    schema: fullSchema,
    document: costDoc,
    root: { a: 1 },
    signal: costController.signal,
    validate: false,
    scalars: new Map([
      [
        'Tag',
        {
          coerceLiteral(node: unknown) {
            const value = (node as { readonly value?: unknown }).value;
            seenCost.push(value);
            costController.abort('stop');
            return value;
          },
        },
      ],
    ]),
    ...{ [operationCost]: 100 },
  });
  expect(costResult).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect(seenCost).toEqual(['a']);

  const clock2 = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const builtinTimed = await execute({
      schema,
      document: parse('query($on: Boolean) { box { a ... @defer(if: $on) { b } } }'),
      variables: { on: null },
      resolvers: {
        'Query.box': () => {
          clock2.mockReturnValue(20);
          return { a: 1, b: 2 };
        },
      },
      ...{ [operationDeadline]: 10 },
    });
    expect(builtinTimed).toMatchObject({
      data: { box: { a: null, b: null } },
      errors: [
        { path: ['box', 'a'], extensions: { code: 'OPERATION_TIMEOUT' } },
        { path: ['box', 'b'], extensions: { code: 'OPERATION_TIMEOUT' } },
      ],
    });
  } finally {
    clock2.mockRestore();
  }

  const failingInnerFrames = await collectFrames(
    await executeIncrementally({
      schema,
      document: parse('query($on: Boolean) { a ... @defer { b ... @defer(if: $on) { a } } }'),
      root: { a: 1, b: 2 },
      variables: { on: null },
    }),
  );
  expect(failingInnerFrames).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [nullIfError] }], hasNext: false },
  ]);

  const failingSpreadSchema = profileSchemaFromSDL(
    parseSchema('type Query { a: Int b: Int c(n: Int): Int }'),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const failingSpreadDoc = parseWithFragmentArguments(`
    query($n: Int) {
      a
      ... @defer {
        b
        ...Bad(n: $n)
      }
    }
    fragment Bad($n: Int! = 1) on Query { a c(n: $n) }
  `);
  const failingSpreadFrames = await collectFrames(
    await executeIncrementally({
      schema: failingSpreadSchema,
      document: failingSpreadDoc,
      root: { a: 1, b: 2, c: 3 },
      variables: { n: null },
    }),
  );
  expect(failingSpreadFrames).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    {
      completed: [
        {
          id: '0',
          errors: [
            {
              message: 'Expected a non-null input value.',
              extensions: { inputPath: ['n'] },
            },
          ],
        },
      ],
      hasNext: false,
    },
  ]);

  const optController = new AbortController();
  const seenOpt: unknown[] = [];
  const optResult = await executeIncrementally({
    schema: fullSchema,
    document: parse('{ ... @defer(first: "a", second: "b") { a } }'),
    root: { a: 1 },
    signal: optController.signal,
    validate: {
      scalars: new Map([
        [
          'Tag',
          {
            coerceLiteral(node: unknown) {
              const value = (node as { readonly value?: unknown }).value;
              seenOpt.push(value);
              optController.abort('stop');
              return value;
            },
          },
        ],
      ]),
    },
  });
  expect(optResult).toEqual({ data: null, errors: [{ message: 'Execution was aborted.' }] });
  expect('errors' in optResult && optResult.errors && responseErrorCause(optResult.errors[0])).toBe(
    'stop',
  );
  expect(seenOpt).toEqual(['a']);

  const partialGuardSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Token
      type Query { a: Int b(input: Token): Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const tokenHook = vi.fn((node: unknown) => (node as { readonly value?: unknown }).value);
  const partialGuardDoc = parseWithFragmentArguments(`
    query {
      a
      ... @defer {
        ...F(token: "x")
      }
    }
    fragment F($token: Token, $on: Boolean = null) on Query {
      b(input: $token)
      ... @defer(if: $on) { a }
    }
  `);
  const partialGuardFrames = await collectFrames(
    await executeIncrementally({
      schema: partialGuardSchema,
      document: partialGuardDoc,
      root: { a: 1, b: 2 },
      scalars: new Map([['Token', { coerceLiteral: tokenHook }]]),
    }),
  );
  expect(partialGuardFrames).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [nullIfError] }], hasNext: false },
  ]);

  const localGuardSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(if: Boolean! = true, label: String, extra: Tag) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int c: Int d: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const clock3 = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const localGuardDoc = parseWithFragmentArguments(`
      query {
        ... @defer(extra: "slow") { a }
        ...F
      }
      fragment F($show: Boolean! = true) on Query {
        c @include(if: $show)
        d @skip(if: $show)
      }
    `);
    const localGuardFrames = await collectFrames(
      await executeIncrementally({
        schema: localGuardSchema,
        document: localGuardDoc,
        root: { a: 1, c: 2, d: 3 },
        validate: false,
        scalars: new Map([
          [
            'Tag',
            {
              coerceLiteral(node: unknown) {
                clock3.mockReturnValue(20);
                return (node as { readonly value?: unknown }).value;
              },
            },
          ],
        ]),
        ...{ [operationDeadline]: 10 },
      }),
    );
    expect(localGuardFrames).toMatchObject([
      {
        data: { a: null, c: null },
        errors: [
          { path: ['a'], extensions: { code: 'OPERATION_TIMEOUT' } },
          { path: ['c'], extensions: { code: 'OPERATION_TIMEOUT' } },
        ],
      },
    ]);
  } finally {
    clock3.mockRestore();
  }

  const receiverController = new AbortController();
  const receiverHook = {
    prefix: 'ok:',
    coerceLiteral(node: unknown) {
      return (node as { readonly value?: unknown }).value;
    },
    coerceConstant(this: { prefix: string }, node: unknown) {
      return this.prefix + String((node as { readonly value?: unknown }).value);
    },
  };
  expect(
    await execute({
      schema: fullSchema,
      document: parse('{ a ... @defer(first: "tag") { a } }'),
      root: { a: 1 },
      signal: receiverController.signal,
      validate: true,
      scalars: new Map([['Tag', receiverHook]]),
    }),
  ).toEqual({ data: { a: 1 } });

  const throwingResultHook = {
    coerceLiteral(node: unknown) {
      return (node as { readonly value?: unknown }).value;
    },
    get coerceResult(): never {
      throw new Error('unrelated-coerceResult-getter');
    },
  };
  expect(
    await execute({
      schema: fullSchema,
      document: parse('{ a ... @defer(first: "tag") { a } }'),
      root: { a: 1 },
      signal: new AbortController().signal,
      validate: true,
      scalars: new Map([['Tag', throwingResultHook]]),
    }),
  ).toEqual({ data: { a: 1 } });

  const extraIntDeferSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      directive @defer(if: Boolean! = true, label: String, extra: Int) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      type Query { a: Int b(tag: Tag): Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const partialExtraDoc = parseWithFragmentArguments(`
    query {
      a
      ... @defer {
        ...F(t: "x", n: 1)
      }
    }
    fragment F($t: Tag, $n: Int, $on: Boolean = null) on Query {
      b(tag: $t)
      ... @defer(if: $on, extra: $n) { a }
    }
  `);
  expect(
    await collectFrames(
      await executeIncrementally({
        schema: extraIntDeferSchema,
        document: partialExtraDoc,
        root: { a: 1, b: 2 },
        scalars: new Map([
          [
            'Tag',
            { coerceLiteral: (node: unknown) => (node as { readonly value?: unknown }).value },
          ],
        ]),
      }),
    ),
  ).toEqual([
    { data: { a: 1 }, pending: [{ id: '0', path: [] }], hasNext: true },
    { completed: [{ id: '0', errors: [nullIfError] }], hasNext: false },
  ]);

  const throwingTimeoutSpreadSchema = profileSchemaFromSDL(
    parseSchema(`
      scalar Tag
      type Query { yes: Int no: Int }
    `),
    resolveFeatures({ incrementalDelivery: true, [fragmentArgumentsOption]: true }),
  );
  const clock4 = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const spreadTimeoutDoc = parseWithFragmentArguments(`
      query($show: Boolean!) {
        ...F(show: false, t: "slow")
      }
      fragment F($show: Boolean!, $t: Tag) on Query {
        yes @include(if: $show)
        no @skip(if: $show)
      }
    `);
    const frames = await collectFrames(
      await executeIncrementally({
        schema: throwingTimeoutSpreadSchema,
        document: spreadTimeoutDoc,
        root: { yes: 1, no: 2 },
        variables: { show: true },
        validate: false,
        scalars: new Map([
          [
            'Tag',
            {
              coerceLiteral() {
                clock4.mockReturnValue(20);
                throw new Error('slow-tag-throw');
              },
            },
          ],
        ]),
        ...{ [operationDeadline]: 10 },
      }),
    );
    expect(frames).toMatchObject([
      {
        data: { no: null },
        errors: [{ path: ['no'], extensions: { code: 'OPERATION_TIMEOUT' } }],
      },
    ]);
  } finally {
    clock4.mockRestore();
  }
});

it('rejects lone UTF-16 surrogates in standard @defer(label:) literals and variables', async () => {
  const schema = withIncrementalDirectives(buildTestSchema('type Query { a: Int b: Int }'));
  const doc = parse('{ a ... @defer(label: "ok") { b } }');
  const op = doc.definitions[0];
  if (op.kind !== Kind.Operation) throw new Error('expected operation');
  const inline = op.selectionSet.selections[1];
  if (inline.kind !== Kind.InlineFragment) throw new Error('expected inline fragment');
  const labelArg = inline.directives[0].arguments[0];
  (labelArg.value as { value: string }).value = '\ud800';

  const literalResult = await executeIncrementally({
    schema,
    document: doc,
    root: { a: 1, b: 2 },
  });
  expect('next' in literalResult).toBe(false);
  expect(literalResult).toMatchObject({
    errors: [{ extensions: { inputPath: ['label'] } }],
  });

  const varResult = await executeIncrementally({
    schema,
    document: parse('query($l: String) { a ... @defer(label: $l) { b } }'),
    variables: { l: '\ud800' },
    root: { a: 1, b: 2 },
    validate: false,
  });
  expect('next' in varResult).toBe(false);
  expect(varResult).toMatchObject({
    errors: [{ extensions: { inputPath: ['l'] } }],
  });
});
