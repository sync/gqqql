// @ref LLP 0010#execution-and-validation-decisions
import assert from 'node:assert/strict';
import * as shim from '@gqqql/graphql-js';
import type { IncrementalPath, IncrementalPayload } from '@gqqql/execution';
import { createGraphQL } from '@gqqql/runtime';
import * as stock from 'graphql';
import { test } from 'vitest';

import { differentialSeeds } from '../seeds';

const runtime = createGraphQL({ features: { incrementalDelivery: true } });
const sdl = `
  type Query { view: View retained: Int! }
  type View { head: Int! box: Box optional: Int required: Int! loose: [Row]! strict: [Row!]! }
  type Box { value: Int! extra: Int }
  type Row { token: Int! }
`;
const nativeSchema = runtime.schemaFromSDL(sdl);
const shimSchema = shim.wrapSchema(nativeSchema);
const reference = stock.buildSchema(sdl);
const stockSchema = new stock.GraphQLSchema({
  ...reference.toConfig(),
  directives: [...reference.getDirectives(), stock.GraphQLDeferDirective, stock.GraphQLStreamDirective],
});
const implementations = ['native', 'shim', 'stock'] as const;
type Implementation = typeof implementations[number];
const cases = [
  'nested', 'defer-contained', 'defer-terminal', 'defer-sibling',
  'stream-contained', 'stream-terminal', 'stream-source',
] as const;
type DeliveryCase = typeof cases[number];

interface StageError {
  message: string;
  path?: IncrementalPath;
}
interface Pending {
  id: string;
  label?: string;
  path: IncrementalPath;
}
interface Patch {
  id: string;
  subPath?: IncrementalPath;
  data?: unknown;
  items?: readonly unknown[];
  errors?: readonly StageError[];
}
interface Payload {
  hasNext: boolean;
  data?: unknown;
  errors?: readonly StageError[];
  pending?: readonly Pending[];
  incremental?: readonly Patch[];
  completed?: readonly { id: string; errors?: readonly StageError[] }[];
}
interface Parts {
  first: Payload;
  remaining: AsyncIterator<Payload>;
}

function json(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function errors(values: readonly StageError[] | undefined): StageError[] {
  return (values ?? []).map(({ message, path }) => ({ message, path }));
}

async function open(
  implementation: Implementation,
  source: string,
  variables: Record<string, unknown>,
  root: unknown,
): Promise<Parts> {
  if (implementation === 'native') {
    const document = runtime.parse(source);
    assert.deepEqual(runtime.validate(nativeSchema, document), []);
    const delivery = await runtime.executeIncrementally({ schema: nativeSchema, document, variables, root });
    assert.ok('next' in delivery, 'expected a native incremental iterator');
    const step: IteratorResult<IncrementalPayload> = await delivery.next();
    assert.equal(step.done, false, 'expected an initial payload');
    return { first: step.value, remaining: delivery };
  }
  const args = { variableValues: variables, rootValue: root };
  if (implementation === 'shim') {
    const document = shim.parse(source);
    assert.deepEqual(shim.validate(shimSchema, document), []);
    const result = await shim.experimentalExecuteIncrementally({ ...args, schema: shimSchema, document });
    assert.ok('subsequentResults' in result, 'expected shim initial and subsequent results');
    return { first: result.initialResult, remaining: result.subsequentResults };
  }
  const document = stock.parse(source);
  assert.deepEqual(stock.validate(stockSchema, document), []);
  const result = await stock.experimentalExecuteIncrementally({ ...args, schema: stockSchema, document });
  assert.ok('subsequentResults' in result, 'expected reference initial and subsequent results');
  return { first: result.initialResult, remaining: result.subsequentResults };
}

function group(label: string, path: IncrementalPath, offset?: number) {
  return {
    label, path, offset,
    deferred: [] as { data: unknown; errors: StageError[] }[],
    items: [] as { index: number; value: unknown; errors: StageError[] }[],
    terminal: [] as StageError[],
  };
}
type Group = ReturnType<typeof group>;

async function observe(
  implementation: Implementation,
  { first, remaining }: Parts,
  expectedData: unknown,
  initiallyPending: readonly string[],
  expectedGroups: readonly Group[],
) {
  const initial = json(first.data);
  assert.deepEqual(initial, expectedData);
  assert.equal(first.hasNext, true);
  assert.equal(first.errors, undefined);
  assert.equal(first.incremental, undefined);
  assert.equal(first.completed, undefined);

  const byLabel = new Map(expectedGroups.map(value => [value.label, value]));
  const announced = new Map<string, Group>();
  const active = new Map<string, Group>();
  const labels = new Set<string>();
  const published = new Set<string>();
  function publish(value: unknown, path: IncrementalPath) {
    if (value === null || typeof value !== 'object') return;
    published.add(JSON.stringify(path));
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) publish(item, [...path, index]);
    } else {
      for (const [key, field] of Object.entries(value)) publish(field, [...path, key]);
    }
  }
  function checkParents(pending: readonly Pending[]) {
    for (const { path } of pending) {
      assert.ok(published.has(JSON.stringify(path)), 'notice before its parent was published');
    }
  }
  function announce(pending: readonly Pending[]) {
    for (const { id, label, path } of pending) {
      assert.equal(typeof id, 'string');
      assert.ok(id.length > 0);
      assert.ok(!announced.has(id), `duplicate id ${id}`);
      if (implementation !== 'stock') assert.equal(id, String(announced.size));
      assert.ok(label && !labels.has(label), 'duplicate or missing label');
      const expected = byLabel.get(label);
      assert.ok(expected, `unexpected pending label ${label}`);
      assert.deepEqual(path, expected.path, `pending path for ${label}`);
      const observed = group(label, path, expected.offset);
      labels.add(label);
      announced.set(id, observed);
      active.set(id, observed);
    }
  }

  assert.deepEqual(first.pending?.map(({ label }) => label).sort(), [...initiallyPending].sort());
  publish(first.data, []);
  announce(first.pending ?? []);
  checkParents(first.pending ?? []);
  const frames = [];
  let terminal = false;
  while (true) {
    const step = await remaining.next();
    if (step.done) break;
    assert.ok(!terminal, 'payload after terminal frame');
    assert.ok(frames.length < 32, 'unexpected number of stages');
    const part = step.value;
    frames.push({
      pending: part.pending,
      patches: part.incremental?.map(({ id, subPath }) => ({ id, subPath })),
      completed: part.completed?.map(({ id }) => id),
      hasNext: part.hasNext,
    });
    assert.equal(Object.hasOwn(part, 'data'), false);
    assert.equal(Object.hasOwn(part, 'errors'), false);
    assert.ok(part.pending?.length || part.incremental?.length || part.completed?.length, 'empty stage');
    announce(part.pending ?? []);
    for (const patch of part.incremental ?? []) {
      if (implementation !== 'stock') assert.ok(!part.pending?.some(({ id }) => id === patch.id));
      const observed = active.get(patch.id);
      assert.ok(observed, 'patch for inactive id');
      const patchErrors = errors(patch.errors);
      if (observed.offset === undefined) {
        assert.equal(Object.hasOwn(patch, 'items'), false);
        assert.ok(Object.hasOwn(patch, 'data'));
        assert.equal(patch.subPath, undefined);
        observed.deferred.push({ data: json(patch.data), errors: patchErrors });
        publish(patch.data, observed.path);
      } else {
        assert.equal(Object.hasOwn(patch, 'data'), false);
        assert.ok(patch.items?.length, 'empty or missing stream items');
        const start = observed.offset + observed.items.length;
        assert.deepEqual(patch.subPath, implementation === 'stock' ? undefined : [start]);
        for (const [offset, value] of patch.items.entries()) {
          const index = start + offset;
          const itemErrors = patchErrors.filter(error => error.path?.[observed.path.length] === index);
          observed.items.push({ index, value: json(value), errors: itemErrors });
          publish(value, [...observed.path, index]);
        }
        assert.ok(patchErrors.every(error => {
          const index = error.path?.[observed.path.length];
          return typeof index === 'number' && index >= start && index < start + patch.items!.length
            && observed.path.every((key, offset) => error.path?.[offset] === key);
        }), 'stream error lies outside its items');
      }
    }
    checkParents(part.pending ?? []);
    for (const completed of part.completed ?? []) {
      if (implementation !== 'stock') assert.ok(!part.pending?.some(({ id }) => id === completed.id));
      const observed = active.get(completed.id);
      assert.ok(observed, 'completion for inactive id');
      observed.terminal = errors(completed.errors);
      active.delete(completed.id);
    }
    assert.equal(part.hasNext, active.size > 0);
    terminal = !part.hasNext;
  }
  assert.equal(terminal, true, 'missing terminal payload');
  assert.deepEqual(json(first.data), initial, 'published data was retracted');
  assert.deepEqual([...announced.values()].sort((a, b) => a.label.localeCompare(b.label)),
    [...expectedGroups].sort((a, b) => a.label.localeCompare(b.label)));
  assert.equal((await remaining.next()).done, true, 'iterator reopened after completion');
  return { initialPending: first.pending, frames };
}

function fail(message: string, async: boolean) {
  return () => {
    const error = new Error(message);
    if (async) return Promise.reject(error);
    throw error;
  };
}

async function delivery(seed: number, kind: DeliveryCase) {
  const start = seed % 3;
  const value = (seed >>> 8) % 1000;
  const delayed = (seed & 4) !== 0;
  const alias = seed & 8 ? 'display' : 'card';
  const label = `later_${seed}`;
  const withStream = kind.startsWith('stream') || kind === 'defer-sibling';
  const stream = `rows: ${kind === 'stream-terminal' ? 'strict' : 'loose'}
    @stream(if: $run, initialCount: $start, label: "${kind === 'defer-sibling' ? 'sibling' : label}") { entry: token }`;
  const request = kind === 'nested'
    ? `query($run: Boolean!) { ${alias}: view { head ... @defer(if: $run, label: "${label}") {
        nested: box { value ... @defer(label: "inner") { extra } }
      } } retained }`
    : kind.startsWith('defer')
      ? `query($run: Boolean!${withStream ? ', $start: Int!' : ''}) {
          ${alias}: view { head ... @defer(if: $run, label: "${label}") {
            late: ${kind === 'defer-contained' ? 'box { value }' : 'required'}
          } ${withStream ? stream : ''} } retained
        }`
      : `query($run: Boolean!, $start: Int!) {
          ${alias}: view { head ${stream} } retained
        }`;
  const message = `${kind} failed (${seed})`;
  const path = [alias];
  const error = fail(message, delayed);
  const expected = group(label, path);
  const expectedGroups = [expected];
  const data: { head: number; rows?: { entry: number }[] } = { head: value };
  const variables = withStream ? { run: true, start } : { run: true };
  const view: Record<string, unknown> = { head: value };
  let sourceActivity: { pulls: number; returns: number } | undefined;
  const initial = [label];
  if (kind === 'nested') {
    view.box = { value: value + 1, extra: value + 2 };
    expected.deferred.push({ data: { nested: { value: value + 1 } }, errors: [] });
    const nested = group('inner', [alias, 'nested']);
    nested.deferred.push({ data: { extra: value + 2 }, errors: [] });
    expectedGroups.push(nested);
  } else if (kind === 'defer-contained') {
    view.box = { value: error };
    expected.deferred.push({
      data: { late: null }, errors: [{ message, path: [alias, 'late', 'value'] }],
    });
  } else if (kind === 'defer-terminal' || kind === 'defer-sibling') {
    view.required = error;
    expected.terminal.push({ message, path: [alias, 'late'] });
    if (kind === 'defer-sibling') {
      const sibling = group('sibling', [alias, 'rows'], start);
      const length = start + 2;
      const rows = Array.from({ length }, (_, index) => ({ token: value + index + 1 }));
      const activity = sourceActivity = { pulls: 0, returns: 0 };
      view.loose = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              const index = activity.pulls++;
              if (index >= start) await new Promise<void>(resolve => { setImmediate(resolve); });
              return index < length ? { done: false, value: rows[index] } : { done: true };
            },
            async return() {
              activity.returns++;
              return { done: true };
            },
          };
        },
      };
      data.rows = rows.slice(0, start).map(({ token }) => ({ entry: token }));
      for (let index = start; index < length; index++) {
        sibling.items.push({ index, value: { entry: rows[index].token }, errors: [] });
      }
      expectedGroups.push(sibling);
      initial.push('sibling');
    }
  } else if (kind === 'stream-source') {
    const streamed = group(label, [alias, 'rows'], start);
    const length = start + 1;
    const rows = Array.from({ length }, (_, index) => ({ token: value + index + 1 }));
    const activity = sourceActivity = { pulls: 0, returns: 0 };
    view.loose = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const index = activity.pulls++;
            if (index === length) throw new Error(message);
            return { done: false, value: rows[index] };
          },
          async return() {
            activity.returns++;
            return { done: true };
          },
        };
      },
    };
    data.rows = rows.slice(0, start).map(({ token }) => ({ entry: token }));
    streamed.items.push({ index: start, value: { entry: rows[start].token }, errors: [] });
    streamed.terminal.push({ message, path: [alias, 'rows'] });
    expectedGroups[0] = streamed;
  } else {
    const length = 3 + ((seed >>> 18) % 4);
    const failure = start + ((seed >>> 20) % (length - start));
    const rows = Array.from({ length }, (_, index) => ({
      token: index === failure ? error : value + index + 1,
    }));
    view.loose = view.strict = rows;
    data.rows = rows.slice(0, start).map((_, index) => ({ entry: value + index + 1 }));
    const stream = group(label, [alias, 'rows'], start);
    expectedGroups[0] = stream;
    for (let index = start; index < rows.length; index++) {
      if (index === failure) {
        const failure = { message, path: [alias, 'rows', index, 'entry'] };
        if (kind === 'stream-terminal') {
          stream.terminal.push(failure);
          break;
        }
        stream.items.push({ index, value: null, errors: [failure] });
      } else {
        stream.items.push({ index, value: { entry: value + index + 1 }, errors: [] });
      }
    }
  }

  let nativeFrames: Awaited<ReturnType<typeof observe>> | undefined;
  for (const implementation of implementations) {
    try {
      if (sourceActivity) sourceActivity.pulls = sourceActivity.returns = 0;
      const parts = await open(implementation, request, variables, { view, retained: value + 10 });
      try {
        const frames = await observe(implementation, parts, { [alias]: data, retained: value + 10 }, initial,
          expectedGroups);
        if (implementation === 'native') nativeFrames = frames;
        if (implementation === 'shim') assert.deepEqual(frames, nativeFrames);
        if (kind === 'defer-sibling') {
          const fatalId = frames.initialPending?.find(pending => pending.label === label)?.id;
          const siblingId = frames.initialPending?.find(pending => pending.label === 'sibling')?.id;
          const fatalFrame = frames.frames.findIndex(frame => frame.completed?.includes(fatalId ?? ''));
          assert.ok(fatalFrame >= 0 && frames.frames.slice(fatalFrame)
            .some(frame => frame.patches?.some(patch => patch.id === siblingId)));
          assert.deepEqual(sourceActivity, { pulls: start + 3, returns: 0 });
        }
        if (kind === 'stream-source') assert.deepEqual(sourceActivity, { pulls: start + 2, returns: 1 });
      } finally {
        await parts.remaining.return?.();
      }
    } catch (cause) {
      throw new Error(`${implementation} ${kind}, seed ${seed}`, { cause });
    }
  }
}

test.each(cases)('fixed staged %s', kind => delivery(0x6556c, kind));
test.each(differentialSeeds(48))('staged delivery with seed %i', seed => {
  return delivery(seed, cases[(seed >>> 10) % cases.length]);
});

async function cancel(seed: number, pendingRead: boolean) {
  const start = seed % 3;
  const query = `query($start: Int!) {
    view { rows: loose @stream(initialCount: $start, label: "cancel") { token } }
  }`;
  for (const implementation of implementations) {
    try {
      let release!: (result: IteratorResult<{ token: number }>) => void;
      const blocked = new Promise<IteratorResult<{ token: number }>>(resolve => { release = resolve; });
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      let opens = 0;
      let pulls = 0;
      let returns = 0;
      const root = { view: { loose: {
        [Symbol.asyncIterator]() {
          opens++;
          return {
            next() {
              const index = pulls++;
              if (index < start) return Promise.resolve({ done: false, value: { token: seed % 1000 + index } } as const);
              markStarted();
              return blocked;
            },
            return() {
              returns++;
              const end = { done: true, value: undefined } as const;
              release(end);
              return Promise.resolve(end);
            },
          };
        },
      } } };
      const opening = open(implementation, query, { start }, root);
      if (implementation !== 'stock' && await Promise.race([
        opening.then(() => false),
        started.then(() => true),
      ])) {
        release({ done: true, value: undefined });
        await opening.then(parts => parts.remaining.return?.(), () => undefined);
        assert.fail('blocked stream pull before initial delivery');
      }
      const { first, remaining } = await opening;
      try {
        const initial = { view: { rows: Array.from({ length: start }, (_, index) => ({ token: seed % 1000 + index })) } };
        assert.deepEqual(json(first.data), initial);
        assert.equal(first.hasNext, true);
        assert.deepEqual(first.pending?.map(({ label, path }) => ({ label, path })),
          [{ label: 'cancel', path: ['view', 'rows'] }]);
        assert.equal(opens, 1);
        const eagerPulls = implementation === 'stock' && pulls === start + 1;
        assert.equal(pulls, start + Number(eagerPulls));
        const reading = pendingRead ? remaining.next() : undefined;
        if (reading) await started;
        const beforeReturn = pulls;
        assert.equal((await remaining.return?.())?.done, true);
        assert.equal(returns, 1, 'return must close the source once');
        if (reading) assert.equal((await reading).done, true, 'a blocked read must stop');
        assert.equal((await remaining.next()).done, true, 'no payload after return');
        assert.equal(pulls, beforeReturn, 'no additional source pull after return');
        assert.deepEqual(json(first.data), initial, 'cancellation changed published data');
      } finally {
        release({ done: true, value: undefined });
        await remaining.return?.();
      }
      assert.equal(returns, 1, 'repeat return must not close again');
    } catch (cause) {
      throw new Error(`${implementation} cancellation (pending read ${pendingRead}), seed ${seed}`, { cause });
    }
  }
}

test.each(differentialSeeds(8))('staged cancellation with seed %i', async seed => {
  await cancel(seed, false);
  await cancel(seed, true);
});

test('coalesced sibling @defer and multi-item @stream agree across native, shim, and stock', async () => {
  const query = `
    {
      view {
        head
        ... @defer(label: "box") { box { value } }
        ... @defer(label: "opt") { optional }
        rows: loose @stream(initialCount: 1, label: "rows") { token }
      }
      retained
    }
  `;
  const root = {
    view: {
      head: 1,
      box: { value: 2 },
      optional: 3,
      loose: [{ token: 10 }, { token: 20 }, { token: 30 }, { token: 40 }],
    },
    retained: 9,
  };
  const boxGroup = group('box', ['view']);
  boxGroup.deferred.push({ data: { box: { value: 2 } }, errors: [] });
  const optGroup = group('opt', ['view']);
  optGroup.deferred.push({ data: { optional: 3 }, errors: [] });
  const rowsGroup = group('rows', ['view', 'rows'], 1);
  rowsGroup.items.push(
    { index: 1, value: { token: 20 }, errors: [] },
    { index: 2, value: { token: 30 }, errors: [] },
    { index: 3, value: { token: 40 }, errors: [] },
  );
  let nativeFrames: Awaited<ReturnType<typeof observe>> | undefined;
  for (const implementation of implementations) {
    const parts = await open(implementation, query, {}, root);
    try {
      const frames = await observe(
        implementation,
        parts,
        { view: { head: 1, rows: [{ token: 10 }] }, retained: 9 },
        ['box', 'opt', 'rows'],
        [boxGroup, optGroup, rowsGroup],
      );
      if (implementation === 'native') {
        nativeFrames = frames;
        assert.equal(frames.frames.length, 1);
        assert.equal(frames.frames[0].patches?.length, 3);
        assert.equal(frames.frames[0].completed?.length, 3);
        assert.equal(frames.frames[0].hasNext, false);
      }
      if (implementation === 'shim') assert.deepEqual(frames, nativeFrames);
    } finally {
      await parts.remaining.return?.();
    }
  }
});
