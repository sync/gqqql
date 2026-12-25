// @ref LLP 0010#overlapping-fragments
import assert from 'node:assert/strict';
import * as shim from '@gqqql/graphql-js';
import type { IncrementalPath } from '@gqqql/execution';
import { createGraphQL } from '@gqqql/runtime';
import * as stock from 'graphql';
import { test } from 'vitest';

import { overlapCases, overlapRoot, overlapSchema, type OverlapGate } from '../overlap-cases';
import { generateOverlap } from '../overlap-generator';
import { observeOverlap, type OverlapDelivery, type OverlapObservation } from '../overlap-observer';
import { differentialSeeds } from '../seeds';

const runtime = createGraphQL({ features: { incrementalDelivery: true } });
const nativeSchema = runtime.schemaFromSDL(overlapSchema);
const shimSchema = shim.wrapSchema(nativeSchema);
const reference = stock.buildSchema(overlapSchema);
const stockSchema = new stock.GraphQLSchema({
  ...reference.toConfig(),
  directives: [...reference.getDirectives(), stock.GraphQLDeferDirective],
});

type Execute = (root: Record<string, unknown>) => Promise<OverlapDelivery>;

function executors(source: string): Record<'native' | 'shim' | 'stock', Execute> {
  const nativeDocument = runtime.parse(source);
  const shimDocument = shim.parse(source);
  const stockDocument = stock.parse(source);
  assert.deepEqual(runtime.validate(nativeSchema, nativeDocument), []);
  assert.deepEqual(shim.validate(shimSchema, shimDocument), []);
  assert.deepEqual(stock.validate(stockSchema, stockDocument), []);
  return {
    native: async root => {
      const result = await runtime.executeIncrementally({
        schema: nativeSchema,
        document: nativeDocument,
        root,
      });
      if (!('next' in result)) return { initialResult: result };
      return { initialResult: (await result.next()).value, subsequentResults: result };
    },
    shim: async rootValue => {
      const result = await shim.experimentalExecuteIncrementally({
        schema: shimSchema,
        document: shimDocument,
        rootValue,
      });
      return 'initialResult' in result ? result : { initialResult: result };
    },
    stock: async rootValue => {
      const result = await stock.experimentalExecuteIncrementally({
        schema: stockSchema,
        document: stockDocument,
        rootValue,
      });
      return 'initialResult' in result ? result : { initialResult: result };
    },
  };
}

function nulledPositions(data: unknown, paths: readonly IncrementalPath[]): string[] {
  const positions = paths.map(path => {
    let value: any = data;
    const position = [];
    for (const key of path) {
      if (value === null || value === undefined) break;
      value = value[key];
      position.push(key);
    }
    return position.join('.');
  });
  return [...new Set(positions)].sort();
}

function comparable({ initial, stages }: OverlapObservation) {
  return [initial, ...stages].map(({ release, data, completed = {}, pending = {}, errors = [] }) => ({
    release,
    data,
    nulled: nulledPositions(data, errors),
    outcomes: Object.fromEntries(
      Object.entries(completed).map(([name, outcome]) => [
        name,
        outcome === 'delivered' ? outcome : 'failed',
      ]),
    ),
    pending: { ...pending } as Record<string, IncrementalPath>,
  }));
}

interface OverlapFailure {
  readonly fields: ReadonlySet<string>;
  readonly rejected: ReadonlySet<string>;
}

function selectedFields(source: string): Map<string, ReadonlySet<string>> {
  const found = new Map<string, Set<string>>();
  const { definitions } = stock.parse(source);
  const visit = (
    { selections }: stock.SelectionSetNode,
    keys: readonly string[],
    fields: Set<string>,
  ): void => {
    for (const selection of selections) {
      if (selection.kind === stock.Kind.FIELD) {
        const path = [...keys, selection.name.value];
        fields.add(path.join('.'));
        if (selection.selectionSet) visit(selection.selectionSet, path, fields);
        continue;
      }
      const label = selection.directives?.[0]?.arguments?.[0].value;
      let own = fields;
      if (label?.kind === stock.Kind.STRING) {
        own = found.get(label.value) ?? new Set();
        found.set(label.value, own);
      }
      visit(selection.kind === stock.Kind.INLINE_FRAGMENT ? selection.selectionSet : named(selection), keys, own);
    }
  };
  const named = ({ name }: stock.FragmentSpreadNode): stock.SelectionSetNode => {
    const fragment = definitions.find(
      definition =>
        definition.kind === stock.Kind.FRAGMENT_DEFINITION && definition.name.value === name.value,
    );
    assert.ok(fragment?.kind === stock.Kind.FRAGMENT_DEFINITION);
    return fragment.selectionSet;
  };
  for (const definition of definitions) {
    if (definition.kind === stock.Kind.OPERATION_DEFINITION) {
      visit(definition.selectionSet, [], new Set());
    }
  }
  return found;
}

function failures({ initial, stages }: OverlapObservation): Map<string, OverlapFailure> {
  const found = new Map<string, OverlapFailure>();
  const rejected = new Set<OverlapGate>();
  for (const { release, completed = {} } of [initial, ...stages]) {
    if (release && release !== 'slow' && release !== 'late') rejected.add(release);
    for (const [name, outcome] of Object.entries(completed)) {
      if (outcome === 'delivered') continue;
      found.set(name, {
        fields: new Set(
          outcome.map(path => path.filter(key => typeof key === 'string').join('.')),
        ),
        rejected: new Set(rejected),
      });
    }
  }
  return found;
}

// @ref LLP 0010#overlapping-fragments
function assertSame(
  actual: OverlapObservation,
  expected: OverlapObservation,
  source: string,
  message: string,
): void {
  const left = comparable(actual);
  const right = comparable(expected);
  for (const [index, stage] of left.entries()) {
    const other = right[index];
    for (const [one, two] of [
      [stage, other],
      [other, stage],
    ]) {
      for (const name of Object.keys(one?.pending ?? {})) {
        if (two && !(name in two.pending) && one.outcomes[name] === 'delivered') {
          delete one.pending[name];
          delete one.outcomes[name];
        }
      }
    }
  }
  assert.deepEqual(left, right, message);
  const causes = failures(expected);
  const selected = selectedFields(source);
  for (const [name, { fields, rejected }] of failures(actual)) {
    const own = selected.get(name.split('@')[0])!;
    for (const reported of [fields, causes.get(name)!.fields]) {
      assert(
        reported.size &&
          [...reported].every(field => own.has(field) && rejected.has(field.split('.').at(-1)!)),
        `${name} reports its cause, ${message}`,
      );
    }
  }
}

test.each(overlapCases)('overlap: $name', async ({ source, initial, stages }) => {
  const gates = stages.flatMap(({ release }) => (release ? [release] : []));
  const selected = selectedFields(source);
  for (const [name, execute] of Object.entries(executors(source))) {
    const observed = await observeOverlap(
      execute,
      overlapRoot(),
      gates,
      selected,
      initial.release,
    );
    assert.deepEqual({ initial: observed.initial, stages: observed.stages }, { initial, stages }, name);
    for (const [path, count] of observed.calls) assert.equal(count, 1, `${name} resolves ${path} once`);
  }
});

test('overlap: refuses a patch from a fragment that does not select its field', async () => {
  const { source } = overlapCases.find(({ name }) => name === 'siblings, the first finishing first')!;
  const { native } = executors(source);
  let returned = 0;
  const swapped: Execute = async root => {
    const { initialResult, subsequentResults } = await native(root);
    const [f, g] = initialResult.pending!.map(({ id }) => id);
    const next = async () => {
      const step = await subsequentResults!.next();
      if (step.done) return step;
      const incremental = step.value.incremental?.map(patch => ({
        ...patch,
        id: patch.id === f && JSON.stringify(patch.data).includes('slow') ? g : patch.id,
      }));
      return { done: false as const, value: { ...step.value, incremental } };
    };
    const close = () => {
      returned++;
      return subsequentResults!.return!();
    };
    return { initialResult, subsequentResults: { next, return: close } };
  };
  await assert.rejects(
    observeOverlap(swapped, overlapRoot(), ['slow', 'late'], selectedFields(source)),
    /G selects item\.slow/,
  );
  assert.equal(returned, 1);
});

test('overlap: refuses an incremental delivery that starts without more payloads', async () => {
  const { source } = overlapCases.find(({ name }) => name === 'siblings, the first finishing first')!;
  const { native } = executors(source);
  const ending: Execute = async root => {
    const delivery = await native(root);
    return { ...delivery, initialResult: { ...delivery.initialResult, hasNext: false } };
  };
  await assert.rejects(
    observeOverlap(ending, overlapRoot(), ['slow', 'late'], selectedFields(source)),
    /no payload follows the last one/,
  );
});

test.each(differentialSeeds(200))('overlap: generated operation with seed %i', async seed => {
  const { source, gates } = generateOverlap(seed);
  const { native, shim: compatible, stock: reference } = executors(source);
  const [actual, wrapped, expected] = await Promise.all(
    [native, compatible, reference].map(execute =>
      observeOverlap(execute, overlapRoot(), gates, selectedFields(source)),
    ),
  );
  const context = `seed ${seed}, gates ${gates.join(' ')}: ${source}`;
  assertSame(actual, expected, source, context);
  assertSame(wrapped, actual, source, context);
  for (const [path, count] of actual.calls) assert.equal(count, 1, `${path} runs once, ${context}`);
});
