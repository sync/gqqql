// @ref LLP 0010#execution-and-validation-decisions
import assert from 'node:assert/strict';
import * as shim from '@gqqql/graphql-js';
import type { GraphQLResult, IncrementalPath, IncrementalPayload } from '@gqqql/execution';
import { createGraphQL } from '@gqqql/runtime';
import * as stock from 'graphql';
import { describe, test } from 'vitest';

import { differentialSeeds } from '../seeds';

class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 0x6d2b79f5;
  }

  nextUint32(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  int(min: number, maxInclusive: number): number {
    return min + (this.nextUint32() % (maxInclusive - min + 1));
  }

  bool(trueNumerator = 1, denominator = 2): boolean {
    return this.nextUint32() % denominator < trueNumerator;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.nextUint32() % items.length];
  }
}

type Implementation = 'native' | 'shim' | 'stock';

interface ErrorSummary {
  readonly message: string;
  readonly path?: IncrementalPath;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

interface PendingEntry {
  readonly id: string;
  readonly label?: string;
  readonly path: IncrementalPath;
}

interface PatchEntry {
  readonly id: string;
  readonly subPath?: IncrementalPath;
  readonly data?: unknown;
  readonly items?: readonly unknown[];
  readonly errors?: readonly ErrorSummary[];
}

interface CompletedEntry {
  readonly id: string;
  readonly errors?: readonly ErrorSummary[];
}

interface RawPayload {
  readonly hasNext?: boolean;
  readonly data?: unknown;
  readonly errors?: readonly ErrorSummary[];
  readonly pending?: readonly PendingEntry[];
  readonly incremental?: readonly PatchEntry[];
  readonly completed?: readonly CompletedEntry[];
}

interface ReconstructedDelivery {
  readonly incremental: boolean;
  readonly initialData: unknown;
  readonly data: unknown;
  readonly initialErrors: readonly ErrorSummary[];
  readonly patchErrors: readonly ErrorSummary[];
  readonly completedErrors: readonly ErrorSummary[];
  readonly allErrors: readonly ErrorSummary[];
  readonly pendingAnnounced: readonly { readonly path: IncrementalPath; readonly label?: string }[];
  readonly frameCount: number;
  readonly frameSignature: unknown;
}

function cloneJson(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeErrors(errors: readonly ErrorSummary[] | undefined): ErrorSummary[] {
  return (errors ?? []).map(error => ({
    message: error.message,
    ...(error.path !== undefined ? { path: [...error.path] } : {}),
    ...(error.extensions !== undefined ? { extensions: error.extensions } : {}),
  }));
}

function sortErrors(errors: readonly ErrorSummary[], customMessages: ReadonlySet<string>): string[] {
  return errors
    .map(({ message, path }) => JSON.stringify([path ?? null, customMessages.has(message) ? message : '<engine>']))
    .sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    const existing = target[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      deepMerge(existing, value);
    } else {
      target[key] = cloneJson(value);
    }
  }
}

function navigate(root: unknown, path: IncrementalPath): unknown {
  let cursor = root;
  for (const segment of path) {
    assert.ok(cursor !== null && typeof cursor === 'object', `cannot navigate past ${JSON.stringify(path)}`);
    cursor = (cursor as Record<string | number, unknown>)[segment];
  }
  return cursor;
}

function recordPublished(published: Set<string>, value: unknown, path: IncrementalPath): void {
  if (value === null || typeof value !== 'object') return;
  published.add(JSON.stringify(path));
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      recordPublished(published, item, [...path, index]);
    }
  } else {
    for (const [key, field] of Object.entries(value)) {
      recordPublished(published, field, [...path, key]);
    }
  }
}

async function consumeAndReconstruct(
  implementation: Implementation,
  rawResult: unknown,
): Promise<ReconstructedDelivery> {
  const isNativeIterator =
    rawResult !== null && typeof rawResult === 'object' && 'next' in rawResult && typeof rawResult.next === 'function';
  const isShimOrStockIncremental =
    rawResult !== null && typeof rawResult === 'object' && 'subsequentResults' in rawResult;

  if (!isNativeIterator && !isShimOrStockIncremental) {
    const single = rawResult as RawPayload;
    assert.equal(single.hasNext, undefined, `${implementation}: non-incremental result must not have hasNext`);
    assert.equal(single.pending, undefined, `${implementation}: non-incremental result must not have pending`);
    assert.equal(single.incremental, undefined, `${implementation}: non-incremental result must not have incremental`);
    assert.equal(single.completed, undefined, `${implementation}: non-incremental result must not have completed`);
    const data = cloneJson(single.data);
    const initialErrors = normalizeErrors(single.errors);
    return {
      incremental: false,
      initialData: data,
      data,
      initialErrors,
      patchErrors: [],
      completedErrors: [],
      allErrors: initialErrors,
      pendingAnnounced: [],
      frameCount: 1,
      frameSignature: { incremental: false, data, errors: initialErrors.map(e => e.path ?? null) },
    };
  }

  let first: RawPayload;
  let remaining: AsyncIterator<RawPayload>;
  if (isNativeIterator) {
    remaining = rawResult as AsyncIterator<IncrementalPayload>;
    const step = await remaining.next();
    assert.equal(step.done, false, 'native: expected initial payload');
    first = step.value;
  } else {
    const pair = rawResult as { initialResult: RawPayload; subsequentResults: AsyncIterator<RawPayload> };
    first = pair.initialResult;
    remaining = pair.subsequentResults;
  }

  try {
    assert.equal(first.hasNext, true, `${implementation}: initial incremental payload must have hasNext=true`);
    assert.ok(first.pending && first.pending.length > 0, `${implementation}: initial payload must announce pending`);
    assert.equal(first.incremental, undefined, `${implementation}: initial payload must not have incremental`);
    assert.equal(first.completed, undefined, `${implementation}: initial payload must not have completed`);

    const initialSnapshot = cloneJson(first.data);
    const mergedData = cloneJson(first.data);
    const initialErrors = normalizeErrors(first.errors);
    const patchErrors: ErrorSummary[] = [];
    const completedErrors: ErrorSummary[] = [];

    const published = new Set<string>();
    recordPublished(published, mergedData, []);

    interface ActiveRecord {
      readonly id: string;
      readonly path: IncrementalPath;
      readonly label?: string;
      kind?: 'defer' | 'stream';
      nextIndex: number;
    }

    const announced = new Map<string, ActiveRecord>();
    const active = new Map<string, ActiveRecord>();
    const pendingAnnounced: { path: IncrementalPath; label?: string }[] = [];

    function registerPending(entries: readonly PendingEntry[] | undefined): void {
      for (const entry of entries ?? []) {
        assert.equal(typeof entry.id, 'string', `${implementation}: pending id must be string`);
        assert.ok(entry.id.length > 0, `${implementation}: pending id must be non-empty`);
        assert.ok(!announced.has(entry.id), `${implementation}: duplicate pending id ${entry.id}`);
        if (implementation !== 'stock') {
          assert.equal(entry.id, String(announced.size), `${implementation}: sequential pending id`);
        }
        const record: ActiveRecord = {
          id: entry.id,
          path: [...entry.path],
          label: entry.label,
          nextIndex: 0,
        };
        announced.set(entry.id, record);
        active.set(entry.id, record);
        pendingAnnounced.push(
          entry.label !== undefined ? { path: [...entry.path], label: entry.label } : { path: [...entry.path] },
        );
      }
    }

    function bindRecordKind(record: ActiveRecord): void {
      if (record.kind !== undefined) return;
      const key = JSON.stringify(record.path);
      assert.ok(published.has(key), `${implementation}: pending notice for unpublished path ${key}`);
      const target = navigate(mergedData, record.path);
      if (Array.isArray(target)) {
        record.kind = 'stream';
        record.nextIndex = target.length;
      } else {
        assert.ok(isPlainObject(target), `${implementation}: pending target at ${key} is not object or array`);
        record.kind = 'defer';
      }
    }

    function verifyPendingParents(entries: readonly PendingEntry[] | undefined): void {
      for (const entry of entries ?? []) {
        bindRecordKind(announced.get(entry.id)!);
      }
    }

    registerPending(first.pending);
    verifyPendingParents(first.pending);

    const frames: unknown[] = [];
    let terminal = false;

    while (true) {
      const step = await remaining.next();
      if (step.done) break;
      assert.equal(terminal, false, `${implementation}: payload emitted after hasNext=false`);
      assert.ok(frames.length < 256, `${implementation}: runaway frame count`);
      const part = step.value;
      assert.equal(Object.hasOwn(part, 'data'), false, `${implementation}: subsequent payload must not carry data`);
      assert.equal(
        Object.hasOwn(part, 'errors'),
        false,
        `${implementation}: subsequent payload must not carry top-level errors`,
      );
      assert.ok(
        Boolean(part.pending?.length || part.incremental?.length || part.completed?.length),
        `${implementation}: empty subsequent payload`,
      );

      registerPending(part.pending);

      for (const patch of part.incremental ?? []) {
        if (implementation !== 'stock') {
          assert.ok(
            !part.pending?.some(p => p.id === patch.id),
            `${implementation}: patch emitted in same frame as pending announcement ${patch.id}`,
          );
        }
        const record = active.get(patch.id);
        assert.ok(record, `${implementation}: patch for inactive id ${patch.id}`);
        bindRecordKind(record);

        const currentErrors = normalizeErrors(patch.errors);
        patchErrors.push(...currentErrors);

        if (Object.hasOwn(patch, 'items') && patch.items !== undefined) {
          assert.equal(record.kind, 'stream', `${implementation}: items patch for non-stream id ${patch.id}`);
          assert.equal(Object.hasOwn(patch, 'data'), false, `${implementation}: items patch must not also carry data`);
          assert.ok(patch.items.length > 0, `${implementation}: stream patch must have non-empty items`);
          if (implementation !== 'stock') {
            assert.deepEqual(
              patch.subPath,
              [record.nextIndex],
              `${implementation}: stream subPath must be [${record.nextIndex}]`,
            );
          } else if (patch.subPath !== undefined) {
            assert.deepEqual(patch.subPath, [record.nextIndex]);
          }
          const targetList = navigate(mergedData, record.path);
          assert.ok(Array.isArray(targetList), `${implementation}: stream target is not an array`);
          const start = record.nextIndex;
          for (const [offset, item] of patch.items.entries()) {
            const index = start + offset;
            const cloned = cloneJson(item);
            targetList[index] = cloned;
            recordPublished(published, cloned, [...record.path, index]);
          }
          record.nextIndex += patch.items.length;
        } else {
          assert.equal(record.kind, 'defer', `${implementation}: data patch for non-defer id ${patch.id}`);
          assert.ok(Object.hasOwn(patch, 'data'), `${implementation}: defer patch missing data`);
          assert.equal(Object.hasOwn(patch, 'items'), false, `${implementation}: defer patch must not carry items`);
          const targetPath = patch.subPath ? [...record.path, ...patch.subPath] : record.path;
          const targetObj = navigate(mergedData, targetPath);
          assert.ok(
            isPlainObject(targetObj),
            `${implementation}: defer target at ${JSON.stringify(targetPath)} not object`,
          );
          assert.ok(isPlainObject(patch.data), `${implementation}: defer patch data is not object`);
          deepMerge(targetObj, patch.data);
          recordPublished(published, targetObj, targetPath);
        }
      }

      verifyPendingParents(part.pending);

      for (const comp of part.completed ?? []) {
        if (implementation !== 'stock') {
          assert.ok(
            !part.pending?.some(p => p.id === comp.id),
            `${implementation}: completion in same frame as pending announcement ${comp.id}`,
          );
        }
        assert.ok(active.has(comp.id), `${implementation}: completion for inactive id ${comp.id}`);
        completedErrors.push(...normalizeErrors(comp.errors));
        active.delete(comp.id);
      }

      assert.equal(
        part.hasNext,
        active.size > 0,
        `${implementation}: hasNext=${String(part.hasNext)} disagrees with active.size=${active.size}`,
      );
      terminal = !part.hasNext;
      frames.push({
        pending: part.pending?.map(({ id, path, label }) => ({ id, path, label })),
        incremental: part.incremental?.map(({ id, subPath, data, items, errors }) => ({
          id,
          subPath,
          data: cloneJson(data),
          items: cloneJson(items),
          errors: normalizeErrors(errors).map(e => e.path ?? null),
        })),
        completed: part.completed?.map(({ id, errors }) => ({
          id,
          errors: normalizeErrors(errors).map(e => e.path ?? null),
        })),
        hasNext: part.hasNext,
      });
    }

    assert.equal(terminal, true, `${implementation}: stream ended without hasNext=false`);
    assert.equal(active.size, 0, `${implementation}: stream ended with active pending entries`);
    assert.deepEqual(
      cloneJson(first.data),
      initialSnapshot,
      `${implementation}: published initial data was mutated`,
    );
    assert.equal((await remaining.next()).done, true, `${implementation}: iterator reopened after completion`);

    return {
      incremental: true,
      initialData: initialSnapshot,
      data: mergedData,
      initialErrors,
      patchErrors,
      completedErrors,
      allErrors: [...initialErrors, ...patchErrors, ...completedErrors],
      pendingAnnounced,
      frameCount: frames.length + 1,
      frameSignature: {
        incremental: true,
        initialData: initialSnapshot,
        initialPending: first.pending,
        frames,
      },
    };
  } finally {
    await remaining.return?.();
  }
}

const incrementalRuntime = createGraphQL({ features: { incrementalDelivery: true } });
const fragIncrementalRuntime = createGraphQL({
  features: { fragmentArguments: true, incrementalDelivery: true },
});

function buildStockIncrementalSchema(sdl: string, explicitDirectives = false): stock.GraphQLSchema {
  const base = stock.buildSchema(sdl);
  if (explicitDirectives) return base;
  return new stock.GraphQLSchema({
    ...base.toConfig(),
    directives: [...base.getDirectives(), stock.GraphQLDeferDirective, stock.GraphQLStreamDirective],
  });
}

function attachStockResolvers(
  schema: stock.GraphQLSchema,
  resolvers: Readonly<Record<string, (parent: unknown, args: Record<string, unknown>) => unknown>>,
): void {
  for (const [coord, resolve] of Object.entries(resolvers)) {
    const [typeName, fieldName] = coord.split('.');
    const type = schema.getType(typeName);
    assert.ok(stock.isObjectType(type));
    type.getFields()[fieldName].resolve = resolve;
  }
}

function attachShimResolvers(
  schema: shim.GraphQLSchema,
  resolvers: Readonly<Record<string, (parent: unknown, args: Record<string, unknown>) => unknown>>,
): void {
  for (const [coord, resolve] of Object.entries(resolvers)) {
    const [typeName, fieldName] = coord.split('.');
    const type = schema.getType(typeName);
    assert.ok(shim.isObjectType(type));
    type.getFields()[fieldName].resolve = resolve;
  }
}

function delayedValue<T>(value: T, asyncMode: 0 | 1 | 2): T | Promise<T> {
  if (asyncMode === 0) return value;
  if (asyncMode === 1) return Promise.resolve(value);
  return new Promise(resolve => {
    setImmediate(() => resolve(value));
  });
}

function failingResolver(message: string, asyncMode: 0 | 1 | 2): () => never | Promise<never> {
  return () => {
    const error = new Error(message);
    if (asyncMode === 0) throw error;
    if (asyncMode === 1) return Promise.reject(error);
    return new Promise((_, reject) => {
      setImmediate(() => reject(error));
    });
  };
}

describe('seeded differential fuzz: @defer/@stream variables & directives', () => {
  const sdl = `
    interface Entity {
      id: ID!
      head: Int!
    }
    type Item implements Entity {
      id: ID!
      head: Int!
      extra: Int
      required: Int!
      nested: Box
      strictNested: Box!
      loose: [Row]
      strict: [Row!]!
    }
    type Alt implements Entity {
      id: ID!
      head: Int!
      altOnly: Int!
    }
    type Box {
      a: Int!
      b: Int
      req: Int!
    }
    type Row {
      token: Int!
      note: String
    }
    type Query {
      item: Item
      strictItem: Item!
      entity: Entity
      head: Int!
      tail: Int
      nums: [Int]
    }
  `;

  const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
  const shimSchema = shim.wrapSchema(nativeSchema);
  const stockSchema = buildStockIncrementalSchema(sdl);
  const customMessages = new Set(['resolver-boom']);
  const varSeeds = differentialSeeds(40);

  test.each(varSeeds)('variable coercion, defaults, null, wrong types, and @skip/@include (seed %i)', async seed => {
    const rng = new Rng(seed);
    const kind = rng.pick([
      'defer-var-matrix',
      'defer-null-positions',
      'stream-var-matrix',
      'mixed-skip-include-defer-stream',
      'non-matching-type-and-skipped-defer',
    ] as const);

    const entityIsItem = rng.bool();
    const makeRoot = () => ({
      head: seed % 100,
      tail: (seed >>> 4) % 100,
      nums: [1, 2, 3, 4],
      item: {
        __typename: 'Item',
        id: `i-${seed}`,
        head: 10,
        extra: 20,
        required: 30,
        nested: { a: 1, b: 2, req: 3 },
        strictNested: { a: 4, b: 5, req: 6 },
        loose: [{ token: 1, note: 'a' }, { token: 2, note: 'b' }, { token: 3, note: 'c' }],
        strict: [{ token: 10, note: 'x' }, { token: 20, note: 'y' }, { token: 30, note: 'z' }],
      },
      strictItem: {
        __typename: 'Item',
        id: `si-${seed}`,
        head: 11,
        extra: 21,
        required: 31,
        nested: { a: 7, b: 8, req: 9 },
        strictNested: { a: 10, b: 11, req: 12 },
        loose: [{ token: 4, note: 'd' }, { token: 5, note: 'e' }],
        strict: [{ token: 40, note: 'p' }, { token: 50, note: 'q' }],
      },
      entity: entityIsItem
        ? {
            __typename: 'Item',
            id: `e-${seed}`,
            head: 12,
            extra: 22,
            required: 32,
            nested: { a: 1, b: 2, req: 3 },
            strictNested: { a: 4, b: 5, req: 6 },
            loose: [{ token: 1, note: 'n' }],
            strict: [{ token: 2, note: 'm' }],
          }
        : { __typename: 'Alt', id: `a-${seed}`, head: 99, altOnly: 77 },
    });

    let source: string;
    const variableSets: Record<string, unknown>[] = [];
    let pos: 'root' | 'nullable-child' | 'non-null-child' | 'nested-defer' | 'revisited-frag' | undefined;

    if (kind === 'defer-var-matrix') {
      const hasDefault = rng.bool();
      const defaultVal = rng.bool() ? 'true' : 'false';
      const namedFrag = rng.bool();
      const varDecl = hasDefault ? `$on: Boolean = ${defaultVal}` : '$on: Boolean';
      source = namedFrag
        ? `query(${varDecl}) {
            head
            item {
              id
              ...Extra @defer(if: $on, label: "d1")
            }
          }
          fragment Extra on Item { extra nested { a b } }`
        : `query(${varDecl}) {
            head
            item {
              id
              ... @defer(if: $on, label: "d1") { extra nested { a b } }
            }
          }`;
      variableSets.push(
        {},
        { on: true },
        { on: false },
        { on: true },
        { on: null },
        { on: 'not-a-bool' },
        { on: 123 },
      );
    } else if (kind === 'defer-null-positions') {
      pos = rng.pick(['root', 'nullable-child', 'non-null-child', 'nested-defer', 'revisited-frag'] as const);
      if (pos === 'root') {
        source = 'query($on: Boolean) { head ... @defer(if: $on, label: "rootD") { tail } }';
      } else if (pos === 'nullable-child') {
        source = 'query($on: Boolean) { head item { id ... @defer(if: $on, label: "childD") { extra } } }';
      } else if (pos === 'non-null-child') {
        source = 'query($on: Boolean) { head strictItem { id ... @defer(if: $on, label: "strictD") { extra } } }';
      } else if (pos === 'nested-defer') {
        source =
          'query($outer: Boolean, $inner: Boolean) { head ... @defer(if: $outer, label: "out") { ... @defer(if: $inner, label: "in") { tail } } }';
      } else {
        source =
          'query($on: Boolean) { head ...F ...F @defer(if: $on, label: "revisit") } fragment F on Query { tail }';
      }
      if (pos === 'nested-defer') {
        variableSets.push(
          { outer: true, inner: true },
          { outer: true, inner: false },
          { outer: false, inner: true },
          { outer: false, inner: false },
          { outer: true, inner: null },
          { outer: false, inner: null },
          { outer: null, inner: true },
        );
      } else {
        variableSets.push({}, { on: true }, { on: false }, { on: null });
      }
    } else if (kind === 'stream-var-matrix') {
      const nullableList = rng.bool();
      const field = nullableList ? 'loose' : 'strict';
      const defaultCount = rng.bool();
      source = `query($on: Boolean, $count: Int${defaultCount ? ' = 1' : ''}) {
        head
        item {
          id
          rows: ${field} @stream(if: $on, initialCount: $count, label: "s1") { token note }
        }
      }`;
      variableSets.push(
        {},
        { on: true, count: 0 },
        { on: true, count: 1 },
        { on: true, count: 2 },
        { on: true, count: 5 },
        { on: false, count: 0 },
        { on: false, count: -1 },
        { on: true, count: -1 },
        { on: true, count: null },
        { on: null, count: 1 },
        { on: true, count: 'bad' },
        { on: 'bad', count: 1 },
      );
    } else if (kind === 'mixed-skip-include-defer-stream') {
      source = `query($skip: Boolean!, $inc: Boolean!, $d: Boolean, $s: Boolean, $c: Int) {
        head
        item {
          id
          ... @skip(if: $skip) @defer(if: $d, label: "mixD") {
            extra @include(if: $inc)
          }
          rows: loose @include(if: $inc) @stream(if: $s, initialCount: $c, label: "mixS") {
            token
          }
        }
      }`;
      variableSets.push(
        { skip: false, inc: true, d: true, s: true, c: 1 },
        { skip: true, inc: false, d: null, s: null, c: -5 },
        { skip: false, inc: false, d: true, s: true, c: 0 },
        { skip: true, inc: true, d: null, s: false, c: 2 },
        { skip: false, inc: true, d: false, s: true, c: 0 },
        { skip: false, inc: true, d: null, s: true, c: 1 },
        { skip: false, inc: true, d: true, s: null, c: 1 },
      );
    } else {
      source = `query($on: Boolean, $s: Boolean) {
        entity {
          __typename
          id
          head
          ... on Item @defer(if: $on, label: "onItem") {
            extra
            rows: loose @stream(if: $s, initialCount: 1, label: "itemStream") { token }
          }
          ... on Alt @defer(if: $on, label: "onAlt") {
            altOnly
          }
        }
      }`;
      variableSets.push(
        { on: true, s: true },
        { on: false, s: true },
        { on: true, s: false },
        { on: null, s: true },
        { on: true, s: null },
      );
    }

    const nativeDoc = incrementalRuntime.parse(source);
    const shimDoc = shim.parse(source);
    const stockDoc = stock.parse(source);

    assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
    assert.deepEqual(shim.validate(shimSchema, shimDoc), []);
    assert.deepEqual(stock.validate(stockSchema, stockDoc), []);

    for (const variables of variableSets) {
      const root = makeRoot();
      const [nativeInc, nativeExec, nativeInline, shimInc, stockInc] = await Promise.all([
        incrementalRuntime.executeIncrementally({ schema: nativeSchema, document: nativeDoc, variables, root }),
        incrementalRuntime.execute({ schema: nativeSchema, document: nativeDoc, variables, root }),
        incrementalRuntime.executeIncrementally(
          { schema: nativeSchema, document: nativeDoc, variables, root },
          { inline: true },
        ),
        shim.experimentalExecuteIncrementally({
          schema: shimSchema,
          document: shimDoc,
          variableValues: variables,
          rootValue: root,
        }),
        stock.experimentalExecuteIncrementally({
          schema: stockSchema,
          document: stockDoc,
          variableValues: variables,
          rootValue: root,
        }),
      ]);

      const nativeObs = await consumeAndReconstruct('native', nativeInc);
      const shimObs = await consumeAndReconstruct('shim', shimInc);
      const stockObs = await consumeAndReconstruct('stock', stockInc);

      const ctx = `seed=${seed} kind=${kind} vars=${JSON.stringify(variables)}\n${source}`;

      assert.deepEqual(shimObs.data, nativeObs.data, `shim vs native data: ${ctx}`);
      assert.deepEqual(
        sortErrors(shimObs.allErrors, customMessages),
        sortErrors(nativeObs.allErrors, customMessages),
        `shim vs native errors: ${ctx}`,
      );
      assert.deepEqual(shimObs.frameSignature, nativeObs.frameSignature, `shim vs native frames: ${ctx}`);

      assert.deepEqual(cloneJson(nativeInline.data), cloneJson(nativeExec.data), `inline vs execute data: ${ctx}`);
      assert.deepEqual(
        sortErrors(normalizeErrors(nativeInline.errors), customMessages),
        sortErrors(normalizeErrors(nativeExec.errors), customMessages),
        `inline vs execute errors: ${ctx}`,
      );

      if (nativeObs.completedErrors.length === 0) {
        assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `incremental vs execute data: ${ctx}`);
        assert.deepEqual(
          sortErrors(nativeObs.allErrors, customMessages),
          sortErrors(normalizeErrors(nativeExec.errors), customMessages),
          `incremental vs execute errors: ${ctx}`,
        );
      }

      // @ref LLP 0010#execution-and-validation-decisions
      const deferredInnerCoercion =
        pos === 'nested-defer' && variables.outer === true && variables.inner === null;
      if (deferredInnerCoercion) {
        assert.equal(nativeObs.incremental, true, `expected deferred stage to own inner coercion error: ${ctx}`);
        assert.equal(nativeObs.completedErrors.length, 1, `expected completed error on outer stage: ${ctx}`);
      } else {
        assert.deepEqual(
          nativeObs.data,
          stockObs.data,
          `native vs stock data: ${ctx}\nnative=${JSON.stringify(nativeObs)}\nstock=${JSON.stringify(stockObs)}`,
        );
        assert.deepEqual(
          sortErrors(nativeObs.allErrors, customMessages),
          sortErrors(stockObs.allErrors, customMessages),
          `native vs stock errors: ${ctx}\nnative=${JSON.stringify(nativeObs.allErrors)}\nstock=${JSON.stringify(stockObs.allErrors)}`,
        );
      }
    }
  });
});

describe('seeded differential fuzz: topologies, overlaps & labels', () => {
  const sdl = `
    type Query {
      head: Int!
      tail: Int
      view: View
      groups: [Group!]!
    }
    type View {
      a: Int!
      b: Int
      c: Int
      box: Box
      loose: [Row]
      strict: [Row!]!
    }
    type Box {
      x: Int!
      y: Int
      z: Int
      deep: Leaf
    }
    type Leaf {
      v: Int!
      w: Int
    }
    type Row {
      id: Int!
      detail: String
      extra: Int
      tags: [String]
    }
    type Group {
      name: String!
      rows: [Row!]!
    }
  `;

  const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
  const shimSchema = shim.wrapSchema(nativeSchema);
  const stockSchema = buildStockIncrementalSchema(sdl);

  const topoSeeds = differentialSeeds(48);

  test.each(topoSeeds)('nested defer/stream topologies and overlapping field merges (seed %i)', async seed => {
    const rng = new Rng(seed);
    const topology = rng.pick([
      'nested-defer-3-levels',
      'stream-inside-defer',
      'defer-inside-stream-items',
      'stream-inside-stream-items',
      'sibling-defers-with-overlaps',
      'nested-object-overlap-merge',
      'dynamic-conditional-overlap',
      'stream-overlap-suppression',
      'shared-fragment-multi-spread-defer',
      'shared-fragment-in-list-items',
    ] as const);

    const asyncA = rng.pick([0, 1, 2] as const);
    const asyncB = rng.pick([0, 1, 2] as const);
    const initialCount = rng.int(0, 3);
    const listLen = rng.int(0, 5);
    const groupCount = rng.int(0, 3);
    const useAsyncIterable = rng.bool();
    const useLabels = rng.bool();

    const lbl = (name: string) => (useLabels ? `, label: "${name}_${seed}"` : '');
    const lblOnly = (name: string) => (useLabels ? `(label: "${name}_${seed}")` : '');

    let source: string;
    let variables: Record<string, unknown> = {};
    // @ref LLP 0010#execution-and-validation-decisions
    let stockRejectsValidation = false;

    if (topology === 'nested-defer-3-levels') {
      const d1 = rng.bool();
      const d2 = rng.bool();
      const d3 = rng.bool();
      variables = { d1, d2, d3 };
      source = `query($d1: Boolean!, $d2: Boolean!, $d3: Boolean!) {
        head
        view {
          a
          ... @defer(if: $d1${lbl('l1')}) {
            b
            box {
              x
              ... @defer(if: $d2${lbl('l2')}) {
                y
                deep {
                  v
                  ... @defer(if: $d3${lbl('l3')}) { w }
                }
              }
            }
          }
        }
      }`;
    } else if (topology === 'stream-inside-defer') {
      const d = rng.bool();
      const s = rng.bool();
      variables = { d, s, c: initialCount };
      source = `query($d: Boolean!, $s: Boolean!, $c: Int!) {
        head
        view {
          a
          ... @defer(if: $d${lbl('outerD')}) {
            b
            rows: loose @stream(if: $s, initialCount: $c${lbl('innerS')}) { id detail }
          }
        }
      }`;
    } else if (topology === 'defer-inside-stream-items') {
      const d = rng.bool();
      const s = rng.bool();
      variables = { d, s, c: initialCount };
      source = `query($d: Boolean!, $s: Boolean!, $c: Int!) {
        head
        view {
          rows: strict @stream(if: $s, initialCount: $c${lbl('outerS')}) {
            id
            ... @defer(if: $d${lbl('itemD')}) { detail extra }
          }
        }
      }`;
    } else if (topology === 'stream-inside-stream-items') {
      const c1 = rng.int(0, 2);
      const c2 = rng.int(0, 2);
      variables = { c1, c2 };
      source = `query($c1: Int!, $c2: Int!) {
        head
        groups @stream(initialCount: $c1${lbl('gS')}) {
          name
          rows @stream(initialCount: $c2${lbl('rS')}) { id detail }
        }
      }`;
    } else if (topology === 'sibling-defers-with-overlaps') {
      const overlapInitial = rng.bool();
      const overlapSiblings = rng.bool();
      const d1 = rng.bool();
      const d2 = rng.bool();
      const d3 = rng.bool();
      variables = { d1, d2, d3 };
      source = `query($d1: Boolean!, $d2: Boolean!, $d3: Boolean!) {
        head
        view {
          a
          ... @defer(if: $d1${lbl('s1')}) {
            ${overlapInitial ? 'a' : ''}
            b
          }
          ... @defer(if: $d2${lbl('s2')}) {
            ${overlapSiblings ? 'b' : ''}
            c
          }
          ... @defer(if: $d3${lbl('s3')}) {
            box { x y }
          }
        }
      }`;
    } else if (topology === 'nested-object-overlap-merge') {
      const d1 = rng.bool();
      const d2 = rng.bool();
      variables = { d1, d2 };
      source = `query($d1: Boolean!, $d2: Boolean!) {
        view {
          a
          box { x deep { v } }
          ... @defer(if: $d1${lbl('m1')}) {
            box { y deep { w } }
          }
          ... @defer(if: $d2${lbl('m2')}) {
            box { z }
          }
        }
      }`;
    } else if (topology === 'dynamic-conditional-overlap') {
      const merge = rng.bool();
      variables = { merge };
      source = `query($merge: Boolean!) {
        view {
          a
          ... @defer${lblOnly('dyn')} {
            a @include(if: $merge)
            b
          }
        }
      }`;
    } else if (topology === 'stream-overlap-suppression') {
      const streamFirst = rng.bool();
      variables = { c: initialCount };
      stockRejectsValidation = true;
      source = streamFirst
        ? `query($c: Int!) {
            view {
              rows: loose @stream(initialCount: $c${lbl('st')}) { id }
              ... @defer${lblOnly('ov')} {
                rows: loose { detail }
              }
            }
          }`
        : `query($c: Int!) {
            view {
              rows: loose { id }
              ... @defer${lblOnly('ov')} {
                rows: loose @stream(initialCount: $c${lbl('st')}) { detail }
              }
            }
          }`;
    } else if (topology === 'shared-fragment-multi-spread-defer') {
      source = `query {
        head
        first: view { a ...Shared }
        second: view { a ...Shared }
      }
      fragment Shared on View {
        ... @defer${lblOnly('sharedLbl')} { b c }
      }`;
    } else {
      source = `query {
        head
        groups {
          name
          ...GroupLater
        }
      }
      fragment GroupLater on Group {
        ... @defer${lblOnly('grpD')} {
          rows { id detail }
        }
      }`;
    }

    const makeRows = (prefix: number) => {
      const arr = Array.from({ length: listLen }, (_, i) => ({
        id: prefix * 100 + i,
        detail: () => delayedValue(`d-${prefix}-${i}`, asyncB),
        extra: i * 10,
        tags: [`t${i}`, `u${i}`],
      }));
      if (!useAsyncIterable) return arr;
      return {
        async *[Symbol.asyncIterator]() {
          for (const item of arr) {
            if (asyncA === 2) await new Promise<void>(r => setImmediate(r));
            yield item;
          }
        },
      };
    };

    const makeRoot = () => ({
      head: seed % 1000,
      tail: (seed >>> 5) % 1000,
      view: () =>
        delayedValue(
          {
            a: 1,
            b: () => delayedValue(2, asyncA),
            c: () => delayedValue(3, asyncB),
            box: () =>
              delayedValue(
                {
                  x: 10,
                  y: () => delayedValue(20, asyncA),
                  z: () => delayedValue(30, asyncB),
                  deep: () => delayedValue({ v: 100, w: () => delayedValue(200, asyncB) }, asyncA),
                },
                asyncB,
              ),
            loose: () => makeRows(1),
            strict: () => makeRows(2),
          },
          asyncA,
        ),
      groups: () =>
        Array.from({ length: groupCount }, (_, gi) => ({
          name: `g${gi}`,
          rows: () => makeRows(gi + 3),
        })),
    });

    const nativeDoc = incrementalRuntime.parse(source);
    const shimDoc = shim.parse(source);
    const stockDoc = stock.parse(source);
    assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
    assert.deepEqual(shim.validate(shimSchema, shimDoc), []);
    if (stockRejectsValidation) {
      assert.ok(stock.validate(stockSchema, stockDoc).length > 0, 'expected stock to reject overlapping stream');
    } else {
      assert.deepEqual(stock.validate(stockSchema, stockDoc), []);
    }

    const maxPending = rng.pick([0, 1, 2, Number.POSITIVE_INFINITY] as const);
    const flushWindowMs = rng.pick([undefined, 0, 2] as const);

    const [nativeInc, nativeMaxP, nativeFlush, nativeExec, nativeInline, shimInc, stockInc] = await Promise.all([
      incrementalRuntime.executeIncrementally({
        schema: nativeSchema,
        document: nativeDoc,
        variables,
        root: makeRoot(),
      }),
      incrementalRuntime.executeIncrementally(
        { schema: nativeSchema, document: nativeDoc, variables, root: makeRoot() },
        { maxPending },
      ),
      incrementalRuntime.executeIncrementally(
        { schema: nativeSchema, document: nativeDoc, variables, root: makeRoot() },
        flushWindowMs !== undefined ? { flushWindowMs } : undefined,
      ),
      incrementalRuntime.execute({ schema: nativeSchema, document: nativeDoc, variables, root: makeRoot() }),
      incrementalRuntime.executeIncrementally(
        { schema: nativeSchema, document: nativeDoc, variables, root: makeRoot() },
        { inline: true },
      ),
      shim.experimentalExecuteIncrementally({
        schema: shimSchema,
        document: shimDoc,
        variableValues: variables,
        rootValue: makeRoot(),
      }),
      stockRejectsValidation
        ? Promise.resolve(undefined)
        : stock.experimentalExecuteIncrementally({
            schema: stockSchema,
            document: stockDoc,
            variableValues: variables,
            rootValue: makeRoot(),
          }),
    ]);

    const nativeObs = await consumeAndReconstruct('native', nativeInc);
    const nativeMaxPObs = await consumeAndReconstruct('native', nativeMaxP);
    const nativeFlushObs = await consumeAndReconstruct('native', nativeFlush);
    const shimObs = await consumeAndReconstruct('shim', shimInc);

    const ctx = `seed=${seed} topo=${topology} vars=${JSON.stringify(variables)}\n${source}`;

    assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `native inc vs execute: ${ctx}`);
    assert.deepEqual(nativeObs.data, cloneJson(nativeInline.data), `native inc vs inline: ${ctx}`);
    assert.deepEqual(nativeFlushObs.data, nativeObs.data, `flushWindowMs=${String(flushWindowMs)}: ${ctx}`);
    assert.deepEqual(shimObs.data, nativeObs.data, `shim vs native data: ${ctx}`);
    assert.deepEqual(nativeObs.allErrors, [], `unexpected native errors: ${ctx}`);
    assert.deepEqual(shimObs.allErrors, [], `unexpected shim errors: ${ctx}`);
    assert.deepEqual(nativeFlushObs.allErrors, [], `unexpected flushWindowMs errors: ${ctx}`);

    if (stockInc !== undefined) {
      const stockObs = await consumeAndReconstruct('stock', stockInc);
      assert.deepEqual(nativeObs.data, stockObs.data, `native vs stock data: ${ctx}`);
      assert.deepEqual(stockObs.allErrors, [], `unexpected stock errors: ${ctx}`);
    }

    const hitLimit = nativeMaxPObs.allErrors.some(e => e.extensions?.code === 'OPERATION_LIMIT_EXCEEDED');
    if (!hitLimit) {
      assert.deepEqual(nativeMaxPObs.data, nativeObs.data, `maxPending=${maxPending} data mismatch: ${ctx}`);
    }
  });

  test('validation parity for duplicate, variable, null, and distinct labels', () => {
    const labelCases: readonly [string, boolean][] = [
      ['{ head ... @defer(label: "a") { tail } ... @defer(label: "b") { view { a } } }', true],
      ['{ head ... @defer(label: null) { tail } ... @defer(label: null) { view { a } } }', true],
      ['{ head ... @defer { tail } ... @defer { view { a } } }', true],
      ['{ view { loose @stream(label: "s1") { id } strict @stream(label: "s2") { id } } }', true],
      ['{ view { loose @stream(label: null) { id } strict @stream(label: null) { id } } }', true],
      ['{ head ... @defer(label: "dup") { tail } ... @defer(label: "dup") { view { a } } }', false],
      ['{ view { loose @stream(label: "dup") { id } strict @stream(label: "dup") { id } } }', false],
      ['{ view { loose @stream(label: "dup") { id } ... @defer(label: "dup") { a } } }', false],
      ['query($l: String) { head ... @defer(label: $l) { tail } }', false],
      ['query($l: String) { view { loose @stream(label: $l) { id } } }', false],
      ['{ head ... @defer(label: 123) { tail } }', false],
      ['{ view { loose @stream(label: 123) { id } } }', false],
    ];
    for (const [source, expectedValid] of labelCases) {
      const nativeValid = incrementalRuntime.validate(nativeSchema, incrementalRuntime.parse(source)).length === 0;
      const shimValid = shim.validate(shimSchema, shim.parse(source)).length === 0;
      const stockValid = stock.validate(stockSchema, stock.parse(source)).length === 0;
      assert.equal(nativeValid, expectedValid, `native validation for ${source}`);
      assert.equal(shimValid, expectedValid, `shim validation for ${source}`);
      assert.equal(stockValid, expectedValid, `stock validation for ${source}`);
    }
  });
});

describe('seeded differential fuzz: @stream boundaries, iterables & error bubbling', () => {
  const sdl = `
    type Query {
      view: View
      retained: Int!
    }
    type View {
      head: Int!
      req: Int!
      nullableList: [Row]
      nonNullItems: [Row!]
      nonNullList: [Row]!
      strictList: [Row!]!
      nullableInts: [Int]
      strictInts: [Int!]!
    }
    type Row {
      token: Int!
      opt: Int
      lateReq: Int!
    }
  `;

  const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
  const shimSchema = shim.wrapSchema(nativeSchema);
  const stockSchema = buildStockIncrementalSchema(sdl);

  const customMessages = new Set(['item-boom', 'source-boom', 'parent-boom', 'defer-boom', 'item-defer-boom']);
  const streamSeeds = differentialSeeds(56);

  test.each(streamSeeds)('stream boundaries, iterable kinds, item/source failures & pruning (seed %i)', async seed => {
    const rng = new Rng(seed);
    const listField = rng.pick([
      'nullableList',
      'nonNullItems',
      'nonNullList',
      'strictList',
      'nullableInts',
      'strictInts',
    ] as const);
    const isScalarList = listField === 'nullableInts' || listField === 'strictInts';
    const itemsNonNull = listField === 'nonNullItems' || listField === 'strictList' || listField === 'strictInts';
    const listNullable = listField === 'nullableList' || listField === 'nonNullItems' || listField === 'nullableInts';

    const sourceKind = rng.pick([
      'array',
      'sync-iterable',
      'async-iterable',
      'async-no-return',
      'dual-iterable',
      'null-list',
    ] as const);
    const length = sourceKind === 'null-list' && listNullable ? 0 : rng.int(0, 5);
    const initialCountChoice = rng.pick(['omitted', 'zero', 'one', 'two', 'eq-len', 'gt-len', 'negative'] as const);
    const initialCount =
      initialCountChoice === 'omitted'
        ? undefined
        : initialCountChoice === 'zero'
          ? 0
          : initialCountChoice === 'one'
            ? 1
            : initialCountChoice === 'two'
              ? 2
              : initialCountChoice === 'eq-len'
                ? length
                : initialCountChoice === 'gt-len'
                  ? length + 2
                  : -1;

    const faultKind = rng.pick([
      'none',
      'none',
      'item-throw',
      'item-null',
      'source-throw',
      'initial-parent-fail',
      'deferred-parent-fail',
      'item-defer-fail',
      'stream-inside-defer-fail',
    ] as const);
    const asyncFault = rng.pick([0, 1, 2] as const);
    const failIndex = length > 0 ? rng.int(0, length - 1) : 0;
    const sourceFailAt = rng.int(0, length);
    const itemNullWholeRow = rng.bool();

    const streamDirective =
      initialCount === undefined
        ? `@stream(label: "st_${seed}")`
        : `@stream(initialCount: $c, label: "st_${seed}")`;
    const itemDefer =
      !isScalarList && faultKind === 'item-defer-fail'
        ? ` ... @defer(label: "id_${seed}") { lateReq }`
        : '';
    const selection = isScalarList ? '' : ` { token opt${itemDefer} }`;
    const withParentDefer = faultKind === 'deferred-parent-fail';
    const withInitialFail = faultKind === 'initial-parent-fail';
    const wrapInDefer = faultKind === 'stream-inside-defer-fail';

    const streamFieldText = `rows: ${listField} ${streamDirective}${selection}`;
    const source = `query${initialCount !== undefined ? '($c: Int)' : ''} {
      retained
      view {
        head
        ${withInitialFail ? 'req' : ''}
        ${withParentDefer ? `... @defer(label: "boom_${seed}") { req }` : ''}
        ${wrapInDefer ? `... @defer(label: "wrap_${seed}") { ${streamFieldText} }` : streamFieldText}
      }
    }`;

    const variables = initialCount !== undefined ? { c: initialCount } : {};

    function makeItem(index: number): unknown {
      if ((faultKind === 'item-throw' || faultKind === 'stream-inside-defer-fail') && index === failIndex) {
        if (isScalarList) {
          return asyncFault === 0
            ? Promise.reject(new Error('item-boom'))
            : failingResolver('item-boom', asyncFault)();
        }
        return { token: failingResolver('item-boom', asyncFault), opt: index, lateReq: index + 100 };
      }
      if (faultKind === 'item-null' && index === failIndex) {
        return isScalarList
          ? null
          : itemNullWholeRow
            ? null
            : { token: null, opt: index, lateReq: index + 100 };
      }
      const val = (seed % 50) + index;
      const lateReq =
        faultKind === 'item-defer-fail' && index === failIndex
          ? failingResolver('item-defer-boom', asyncFault)
          : val + 100;
      return isScalarList
        ? delayedValue(val, asyncFault)
        : { token: () => delayedValue(val, asyncFault), opt: index, lateReq };
    }

    function makeSourceList(tracker: { pulls: number; returns: number }): unknown {
      if (sourceKind === 'null-list' && listNullable) return null;
      if (sourceKind === 'array' && faultKind !== 'source-throw') {
        return Array.from({ length }, (_, i) => makeItem(i));
      }
      if (sourceKind === 'sync-iterable') {
        return {
          [Symbol.iterator]() {
            let i = 0;
            return {
              next() {
                tracker.pulls++;
                if (faultKind === 'source-throw' && i === sourceFailAt) {
                  throw new Error('source-boom');
                }
                if (i >= length) return { done: true as const, value: undefined };
                return { done: false as const, value: makeItem(i++) };
              },
              return() {
                tracker.returns++;
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      }
      if (sourceKind === 'dual-iterable') {
        // @ref LLP 0010#execution-and-validation-decisions
        return {
          [Symbol.iterator]() {
            throw new Error('sync iterator must not be used when async iterator is present');
          },
          [Symbol.asyncIterator]() {
            let i = 0;
            return {
              async next() {
                tracker.pulls++;
                if (faultKind === 'source-throw' && i === sourceFailAt) {
                  throw new Error('source-boom');
                }
                if (i >= length) return { done: true as const, value: undefined };
                if (asyncFault === 2) await new Promise<void>(r => setImmediate(r));
                return { done: false as const, value: makeItem(i++) };
              },
              async return() {
                tracker.returns++;
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      }
      const includeReturn = sourceKind !== 'async-no-return';
      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          const iter: AsyncIterator<unknown> = {
            async next() {
              tracker.pulls++;
              if (faultKind === 'source-throw' && i === sourceFailAt) {
                throw new Error('source-boom');
              }
              if (i >= length) return { done: true as const, value: undefined };
              if (withParentDefer || asyncFault === 2) {
                await new Promise<void>(r => setImmediate(r));
              }
              return { done: false as const, value: makeItem(i++) };
            },
          };
          if (includeReturn) {
            iter.return = async () => {
              tracker.returns++;
              return { done: true as const, value: undefined };
            };
          }
          return iter;
        },
      };
    }

    const makeRoot = (tracker: { pulls: number; returns: number }) => ({
      retained: seed % 1000,
      view: {
        head: 1,
        req: withInitialFail
          ? failingResolver('parent-boom', asyncFault)
          : withParentDefer
            ? failingResolver('defer-boom', asyncFault)
            : 42,
        [listField]: () => makeSourceList(tracker),
      },
    });

    const nativeDoc = incrementalRuntime.parse(source);
    const shimDoc = shim.parse(source);
    const stockDoc = stock.parse(source);
    assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
    assert.deepEqual(shim.validate(shimSchema, shimDoc), []);
    assert.deepEqual(stock.validate(stockSchema, stockDoc), []);

    const nativeTrack = { pulls: 0, returns: 0 };
    const shimTrack = { pulls: 0, returns: 0 };
    const stockTrack = { pulls: 0, returns: 0 };
    const execTrack = { pulls: 0, returns: 0 };
    const inlineTrack = { pulls: 0, returns: 0 };

    const nativeObs = await consumeAndReconstruct(
      'native',
      await incrementalRuntime.executeIncrementally({
        schema: nativeSchema,
        document: nativeDoc,
        variables,
        root: makeRoot(nativeTrack),
      }),
    );
    const nativeExec = await incrementalRuntime.execute({
      schema: nativeSchema,
      document: nativeDoc,
      variables,
      root: makeRoot(execTrack),
    });
    const nativeInline = await incrementalRuntime.executeIncrementally(
      { schema: nativeSchema, document: nativeDoc, variables, root: makeRoot(inlineTrack) },
      { inline: true },
    );
    const shimObs = await consumeAndReconstruct(
      'shim',
      await shim.experimentalExecuteIncrementally({
        schema: shimSchema,
        document: shimDoc,
        variableValues: variables,
        rootValue: makeRoot(shimTrack),
      }),
    );
    const stockObs = await consumeAndReconstruct(
      'stock',
      await stock.experimentalExecuteIncrementally({
        schema: stockSchema,
        document: stockDoc,
        variableValues: variables,
        rootValue: makeRoot(stockTrack),
      }),
    );

    const ctx =
      `seed=${seed} field=${listField} src=${sourceKind} len=${length} init=${String(initialCount)} fault=${faultKind} failIdx=${failIndex} srcFail=${sourceFailAt}\n${source}`;

    assert.deepEqual(shimObs.data, nativeObs.data, `shim vs native data: ${ctx}`);
    assert.deepEqual(
      sortErrors(shimObs.allErrors, customMessages),
      sortErrors(nativeObs.allErrors, customMessages),
      `shim vs native errors: ${ctx}`,
    );

    assert.deepEqual(cloneJson(nativeInline.data), cloneJson(nativeExec.data), `inline vs execute data: ${ctx}`);
    assert.deepEqual(
      sortErrors(normalizeErrors(nativeInline.errors), customMessages),
      sortErrors(normalizeErrors(nativeExec.errors), customMessages),
      `inline vs execute errors: ${ctx}`,
    );

    const initialAndDeferredSiblingRace =
      withParentDefer && initialCount !== undefined && initialCount < 0 && !listNullable;
    if (nativeObs.completedErrors.length === 0) {
      assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `inc vs execute data: ${ctx}`);
      if (!initialAndDeferredSiblingRace) {
        assert.deepEqual(
          sortErrors(nativeObs.allErrors, customMessages),
          sortErrors(normalizeErrors(nativeExec.errors), customMessages),
          `inc vs execute errors: ${ctx}`,
        );
      }
    }

    const concurrentInitialSiblingFail =
      withInitialFail && initialCount !== undefined && initialCount < 0 && !listNullable;
    if (sourceKind !== 'dual-iterable') {
      assert.deepEqual(
        nativeObs.data,
        stockObs.data,
        `native vs stock data: ${ctx}\nnative=${JSON.stringify(nativeObs)}\nstock=${JSON.stringify(stockObs)}`,
      );
      if (concurrentInitialSiblingFail) {
        assert.equal(nativeObs.allErrors.length, 1, `expected single bubbled error in native: ${ctx}`);
        assert.equal(stockObs.allErrors.length, 1, `expected single bubbled error in stock: ${ctx}`);
      } else {
        assert.deepEqual(
          sortErrors(nativeObs.allErrors, customMessages),
          sortErrors(stockObs.allErrors, customMessages),
          `native vs stock errors: ${ctx}\nnative=${JSON.stringify(nativeObs.allErrors)}\nstock=${JSON.stringify(stockObs.allErrors)}`,
        );
      }
    }

    if (
      itemsNonNull &&
      (faultKind === 'item-throw' || faultKind === 'item-null') &&
      initialCount !== undefined &&
      initialCount >= 0 &&
      failIndex >= initialCount &&
      sourceKind === 'async-iterable'
    ) {
      assert.ok(nativeTrack.returns <= 1, `cursor closed at most once: ${ctx}`);
    }
  });

  test.each(differentialSeeds(8))('cancellation mid-stream with nested @defer closes source cleanly (seed %i)', async seed => {
    const start = seed % 2;
    const source = `query($c: Int!) {
      view {
        rows: nullableList @stream(initialCount: $c, label: "cS") {
          token
          ... @defer(label: "cD") { opt }
        }
      }
    }`;
    const nativeDoc = incrementalRuntime.parse(source);
    const shimDoc = shim.parse(source);
    for (const impl of ['native', 'shim'] as const) {
      let returns = 0;
      const root = {
        view: {
          nullableList: {
            [Symbol.asyncIterator]() {
              let i = 0;
              return {
                async next() {
                  if (i >= 5) return { done: true as const, value: undefined };
                  if (i >= start) await new Promise<void>(r => setImmediate(r));
                  return { done: false as const, value: { token: i, opt: i++ * 10 } };
                },
                async return() {
                  returns++;
                  return { done: true as const, value: undefined };
                },
              };
            },
          },
        },
      };
      if (impl === 'native') {
        const res = await incrementalRuntime.executeIncrementally({
          schema: nativeSchema,
          document: nativeDoc,
          variables: { c: start },
          root,
        });
        assert.ok('next' in res);
        const first = await res.next();
        assert.equal(first.done, false);
        assert.equal(first.value.hasNext, true);
        await res.next();
        const closed = await res.return?.();
        assert.equal(closed?.done, true);
        assert.equal(returns, 1);
      } else {
        const res = await shim.experimentalExecuteIncrementally({
          schema: shimSchema,
          document: shimDoc,
          variableValues: { c: start },
          rootValue: root,
        });
        assert.ok('subsequentResults' in res);
        await res.subsequentResults.next();
        const closed = await res.subsequentResults.return?.();
        assert.equal(closed?.done, true);
        assert.equal(returns, 1);
      }
    }
  });
});

describe('seeded differential fuzz: fragment arguments with @defer/@stream', () => {
  const sdl = `
    type Query {
      head: Int!
      box: Box
      rows: [Row!]!
    }
    type Box {
      a(n: Int = 10): Int
      b(n: Int = 20): Int
      c(n: Int = 30): Int
      nested: Box
      items: [Row!]!
    }
    type Row {
      id: Int!
      val(n: Int = 5): Int
    }
  `;

  const resolvers = {
    'Box.a': (_parent: unknown, args: Readonly<Record<string, unknown>>) => args.n,
    'Box.b': (_parent: unknown, args: Readonly<Record<string, unknown>>) => args.n,
    'Box.c': (_parent: unknown, args: Readonly<Record<string, unknown>>) => args.n,
    'Row.val': (parent: unknown, args: Readonly<Record<string, unknown>>) =>
      ((parent as { id: number }).id ?? 0) + (typeof args.n === 'number' ? args.n : -1),
  };

  const nativeSchema = fragIncrementalRuntime.schemaFromSDL(sdl);
  const shimSchema = shim.wrapSchema(nativeSchema);
  attachShimResolvers(shimSchema, resolvers);
  const stockSchema = buildStockIncrementalSchema(sdl);
  attachStockResolvers(stockSchema, resolvers);

  const fragSeeds = differentialSeeds(40);
  const customMessages = new Set<string>();

  test.each(fragSeeds)('fragment arguments with @defer/@stream scoping, defaults, null & merges (seed %i)', async seed => {
    const rng = new Rng(seed);
    const scenario = rng.pick([
      'defer-outside-param-spread',
      'defer-inside-param-fragment',
      'stream-inside-param-fragment',
      'lexical-shadowing-and-unparam-spread',
      'null-arg-in-deferred-fragment',
      'overlapping-deferred-param-merges',
      'conditional-fragment-overlap-defer',
      'defer-inside-stream-param-fragment',
    ] as const);

    const nVal = seed % 50;
    const mVal = (seed >>> 6) % 50;
    let source: string;
    let variables: Record<string, unknown> = {};
    let expectedValid = true;
    // @ref LLP 0017#fragment-argument-semantics
    let stockValidationDiverges = false;

    if (scenario === 'defer-outside-param-spread') {
      const d = rng.bool();
      const passArg = rng.pick(['var', 'literal', 'omitted', 'null'] as const);
      variables = passArg === 'var' ? { d, x: nVal } : { d };
      const varHeader = passArg === 'var' ? 'query($d: Boolean!, $x: Int)' : 'query($d: Boolean!)';
      const spreadArg =
        passArg === 'var'
          ? '(x: $x)'
          : passArg === 'literal'
            ? `(x: ${mVal})`
            : passArg === 'null'
              ? '(x: null)'
              : '';
      source = `
        ${varHeader} {
          head
          box {
            a
            ...F${spreadArg} @defer(if: $d, label: "fp_${seed}")
          }
        }
        fragment F($x: Int = 77) on Box {
          b(n: $x)
          c(n: $x)
        }
      `;
    } else if (scenario === 'defer-inside-param-fragment') {
      const opOn = rng.pick([true, false, undefined, null] as const);
      variables = opOn === undefined ? { x: nVal } : { on: opOn, x: nVal };
      source = `
        query($on: Boolean, $x: Int) {
          head
          box {
            ...F(fOn: $on, x: $x)
          }
        }
        fragment F($fOn: Boolean = true, $x: Int = 42) on Box {
          a(n: $x)
          ... @defer(if: $fOn, label: "inF_${seed}") {
            b(n: $x)
          }
        }
      `;
    } else if (scenario === 'stream-inside-param-fragment') {
      const sOn = rng.pick([true, false] as const);
      const count = rng.int(0, 3);
      variables = { sOn, count, x: nVal };
      source = `
        query($sOn: Boolean!, $count: Int!, $x: Int!) {
          head
          box {
            ...StreamFrag(on: $sOn, count: $count, x: $x)
          }
        }
        fragment StreamFrag($on: Boolean! = true, $count: Int! = 0, $x: Int! = 1) on Box {
          a(n: $x)
          items @stream(if: $on, initialCount: $count, label: "sf_${seed}") {
            id
            val(n: $x)
          }
        }
      `;
    } else if (scenario === 'lexical-shadowing-and-unparam-spread') {
      const opFlag = rng.bool();
      const fragFlag = !opFlag;
      variables = { flag: opFlag, x: nVal };
      source = `
        query($flag: Boolean = true, $x: Int = 99) {
          head
          box {
            ...Outer(flag: ${fragFlag}, x: ${mVal})
          }
        }
        fragment Outer($flag: Boolean = false, $x: Int = 1) on Box {
          a(n: $x) @include(if: $flag)
          ... @defer(label: "lex_${seed}") {
            ...InnerUnparam
          }
        }
        fragment InnerUnparam on Box {
          b(n: $x) @include(if: $flag)
          c(n: $x) @skip(if: $flag)
        }
      `;
    } else if (scenario === 'null-arg-in-deferred-fragment') {
      const passNull = rng.bool();
      variables = { x: passNull ? null : nVal };
      stockValidationDiverges = true;
      source = `
        query($x: Int) {
          head
          box {
            a
            ... @defer(label: "nullArg_${seed}") {
              ...StrictF(x: $x)
            }
          }
        }
        fragment StrictF($x: Int! = 5) on Box {
          b(n: $x)
        }
      `;
    } else if (scenario === 'overlapping-deferred-param-merges') {
      const conflict = rng.bool();
      expectedValid = !conflict;
      const alt = conflict ? nVal + 1 : nVal;
      source = `
        query {
          head
          box {
            ...Same(x: ${nVal})
            ...Same(x: ${alt}) @defer(label: "ov_${seed}")
          }
        }
        fragment Same($x: Int!) on Box {
          a(n: $x)
          b(n: $x)
        }
      `;
    } else if (scenario === 'conditional-fragment-overlap-defer') {
      const show = rng.bool();
      variables = { show, x: nVal };
      source = `
        query($show: Boolean!, $x: Int!) {
          head
          box {
            a
            ... @defer(label: "condOv_${seed}") {
              ...Cond(show: $show, x: $x)
            }
          }
        }
        fragment Cond($show: Boolean! = false, $x: Int!) on Box {
          a @include(if: $show)
          b(n: $x)
        }
      `;
    } else {
      const d = rng.bool();
      const count = rng.int(0, 2);
      variables = { d, count, x: nVal };
      source = `
        query($d: Boolean!, $count: Int!, $x: Int!) {
          head
          rows @stream(initialCount: $count, label: "rS_${seed}") {
            id
            ...RowFrag(x: $x) @defer(if: $d, label: "rD_${seed}")
          }
        }
        fragment RowFrag($x: Int = 3) on Row {
          val(n: $x)
        }
      `;
    }

    const nativeDoc = fragIncrementalRuntime.parse(source);
    const shimDoc = shim.parse(source, { fragmentArguments: true });
    const stockDoc = stock.parse(source, { experimentalFragmentArguments: true });

    const nativeVal = fragIncrementalRuntime.validate(nativeSchema, nativeDoc);
    const shimVal = shim.validate(shimSchema, shimDoc);
    const stockVal = stock.validate(stockSchema, stockDoc);

    const ctx = `seed=${seed} scenario=${scenario} vars=${JSON.stringify(variables)}\n${source}`;
    assert.equal(nativeVal.length === 0, expectedValid, `native validation: ${ctx}`);
    assert.equal(shimVal.length === 0, expectedValid, `shim validation: ${ctx}`);
    if (!stockValidationDiverges) {
      assert.equal(stockVal.length === 0, expectedValid, `stock validation: ${ctx}`);
    }

    if (!expectedValid) return;

    const root = {
      head: seed % 100,
      box: {
        nested: { items: [{ id: 1 }, { id: 2 }] },
        items: [{ id: 1 }, { id: 2 }, { id: 3 }],
      },
      rows: [{ id: 10 }, { id: 20 }, { id: 30 }],
    };

    const [nativeInc, nativeExec, nativeInline, shimInc, stockInc] = await Promise.all([
      fragIncrementalRuntime.executeIncrementally({
        schema: nativeSchema,
        document: nativeDoc,
        variables,
        root,
        resolvers,
      }),
      fragIncrementalRuntime.execute({
        schema: nativeSchema,
        document: nativeDoc,
        variables,
        root,
        resolvers,
      }),
      fragIncrementalRuntime.executeIncrementally(
        { schema: nativeSchema, document: nativeDoc, variables, root, resolvers },
        { inline: true },
      ),
      shim.experimentalExecuteIncrementally({
        schema: shimSchema,
        document: shimDoc,
        variableValues: variables,
        rootValue: root,
      }),
      stockValidationDiverges
        ? Promise.resolve(undefined)
        : stock.experimentalExecuteIncrementally({
            schema: stockSchema,
            document: stockDoc,
            variableValues: variables,
            rootValue: root,
          }),
    ]);

    const nativeObs = await consumeAndReconstruct('native', nativeInc);
    const shimObs = await consumeAndReconstruct('shim', shimInc);

    assert.deepEqual(shimObs.data, nativeObs.data, `shim vs native data: ${ctx}`);
    assert.deepEqual(
      sortErrors(shimObs.allErrors, customMessages),
      sortErrors(nativeObs.allErrors, customMessages),
      `shim vs native errors: ${ctx}`,
    );
    assert.deepEqual(shimObs.frameSignature, nativeObs.frameSignature, `shim vs native frames: ${ctx}`);

    assert.deepEqual(cloneJson(nativeInline.data), cloneJson(nativeExec.data), `inline vs execute data: ${ctx}`);
    assert.deepEqual(
      sortErrors(normalizeErrors(nativeInline.errors), customMessages),
      sortErrors(normalizeErrors(nativeExec.errors), customMessages),
      `inline vs execute errors: ${ctx}`,
    );

    if (nativeObs.completedErrors.length === 0) {
      assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `inc vs execute data: ${ctx}`);
      assert.deepEqual(
        sortErrors(nativeObs.allErrors, customMessages),
        sortErrors(normalizeErrors(nativeExec.errors), customMessages),
        `inc vs execute errors: ${ctx}`,
      );
    }

    if (stockInc !== undefined) {
      const stockObs = await consumeAndReconstruct('stock', stockInc);
      assert.deepEqual(
        nativeObs.data,
        stockObs.data,
        `native vs stock data: ${ctx}\nnative=${JSON.stringify(nativeObs)}\nstock=${JSON.stringify(stockObs)}`,
      );
      assert.deepEqual(
        sortErrors(nativeObs.allErrors, customMessages),
        sortErrors(stockObs.allErrors, customMessages),
        `native vs stock errors: ${ctx}\nnative=${JSON.stringify(nativeObs.allErrors)}\nstock=${JSON.stringify(stockObs.allErrors)}`,
      );
    }
  });
});

describe('seeded differential fuzz: authored @defer/@stream schemas & subscriptions', () => {
  const authoredSeeds = differentialSeeds(30);
  const customMessages = new Set<string>();

  test.each(authoredSeeds)('authored directive defaults, nullable if, extra args & subscriptions (seed %i)', async seed => {
    const rng = new Rng(seed);
    const variant = rng.pick([
      'false-defaults',
      'nullable-if',
      'custom-extra-args',
      'nonzero-and-nonnull-stream-default',
      'authored-with-fragment-args',
      'subscription-events',
    ] as const);

    if (variant === 'false-defaults') {
      const sdl = `
        directive @defer(if: Boolean! = false, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
        directive @stream(if: Boolean! = false, label: String, initialCount: Int = 0) on FIELD
        type Query { a: Int b: Int items: [Int!]! }
      `;
      const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
      const boundShim = shim.wrapSchema(nativeSchema);
      const unboundShim = shim.buildSchema(sdl);
      const root = { a: 1, b: 2, items: [10, 20, 30] };

      const queries: readonly { source: string; variables: Record<string, unknown>; expectIncremental: boolean }[] = [
        { source: '{ a ... @defer { b } }', variables: {}, expectIncremental: false },
        { source: '{ a ... @defer(label: "x") { b } }', variables: {}, expectIncremental: false },
        { source: '{ a ... @defer(if: true, label: "x") { b } }', variables: {}, expectIncremental: true },
        {
          source: 'query($on: Boolean) { a ... @defer(if: $on, label: "x") { b } }',
          variables: {},
          expectIncremental: false,
        },
        {
          source: 'query($on: Boolean) { a ... @defer(if: $on, label: "x") { b } }',
          variables: { on: true },
          expectIncremental: true,
        },
        {
          source: 'query($on: Boolean) { a ... @defer(if: $on, label: "x") { b } }',
          variables: { on: null },
          expectIncremental: false,
        },
        { source: '{ a items @stream }', variables: {}, expectIncremental: false },
        { source: '{ a items @stream(if: true, initialCount: 1, label: "s") }', variables: {}, expectIncremental: true },
        {
          source: 'query($on: Boolean) { a items @stream(if: $on, initialCount: 1, label: "s") }',
          variables: {},
          expectIncremental: false,
        },
        {
          source: 'query($on: Boolean) { a items @stream(if: $on, initialCount: 1, label: "s") }',
          variables: { on: true },
          expectIncremental: true,
        },
      ];

      for (const q of queries) {
        const nativeDoc = incrementalRuntime.parse(q.source);
        const shimDoc = shim.parse(q.source);
        assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
        assert.deepEqual(shim.validate(boundShim, shimDoc), []);
        assert.deepEqual(shim.validate(unboundShim, shimDoc), []);

        const [nativeInc, nativeExec, nativeInline, boundInc, unboundInc] = await Promise.all([
          incrementalRuntime.executeIncrementally({
            schema: nativeSchema,
            document: nativeDoc,
            variables: q.variables,
            root,
          }),
          incrementalRuntime.execute({ schema: nativeSchema, document: nativeDoc, variables: q.variables, root }),
          incrementalRuntime.executeIncrementally(
            { schema: nativeSchema, document: nativeDoc, variables: q.variables, root },
            { inline: true },
          ),
          shim.experimentalExecuteIncrementally({
            schema: boundShim,
            document: shimDoc,
            variableValues: q.variables,
            rootValue: root,
          }),
          shim.experimentalExecuteIncrementally({
            schema: unboundShim,
            document: shimDoc,
            variableValues: q.variables,
            rootValue: root,
          }),
        ]);

        const nativeObs = await consumeAndReconstruct('native', nativeInc);
        const boundObs = await consumeAndReconstruct('shim', boundInc);
        const unboundObs = await consumeAndReconstruct('shim', unboundInc);

        assert.equal(nativeObs.incremental, q.expectIncremental, `false-defaults incremental flag: ${q.source}`);
        assert.deepEqual(boundObs.frameSignature, nativeObs.frameSignature, `bound shim frames: ${q.source}`);
        assert.deepEqual(unboundObs.frameSignature, nativeObs.frameSignature, `unbound shim frames: ${q.source}`);
        assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `false-defaults inc vs execute: ${q.source}`);
        assert.deepEqual(
          cloneJson(nativeInline.data),
          cloneJson(nativeExec.data),
          `false-defaults inline vs exec: ${q.source}`,
        );
      }
      return;
    }

    if (variant === 'nullable-if') {
      const sdl = `
        directive @defer(if: Boolean = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
        directive @stream(if: Boolean = true, label: String, initialCount: Int = 0) on FIELD
        type Query { a: Int b: Int items: [Int!]! }
      `;
      const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
      const boundShim = shim.wrapSchema(nativeSchema);
      const unboundShim = shim.buildSchema(sdl);
      const root = { a: 1, b: 2, items: [10, 20, 30] };
      const source = `
        query($d: Boolean, $s: Boolean) {
          a
          ... @defer(if: $d, label: "nd") { b }
          items @stream(if: $s, initialCount: 1, label: "ns")
        }
      `;
      const nativeDoc = incrementalRuntime.parse(source);
      const shimDoc = shim.parse(source);
      assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
      assert.deepEqual(shim.validate(boundShim, shimDoc), []);
      assert.deepEqual(shim.validate(unboundShim, shimDoc), []);

      for (const variables of [
        {},
        { d: true, s: true },
        { d: false, s: false },
        { d: null, s: null },
        { d: null, s: true },
        { d: true, s: null },
      ]) {
        const [nativeInc, nativeExec, nativeInline, boundInc, unboundInc] = await Promise.all([
          incrementalRuntime.executeIncrementally({ schema: nativeSchema, document: nativeDoc, variables, root }),
          incrementalRuntime.execute({ schema: nativeSchema, document: nativeDoc, variables, root }),
          incrementalRuntime.executeIncrementally(
            { schema: nativeSchema, document: nativeDoc, variables, root },
            { inline: true },
          ),
          shim.experimentalExecuteIncrementally({
            schema: boundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
          shim.experimentalExecuteIncrementally({
            schema: unboundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
        ]);
        const nativeObs = await consumeAndReconstruct('native', nativeInc);
        const boundObs = await consumeAndReconstruct('shim', boundInc);
        const unboundObs = await consumeAndReconstruct('shim', unboundInc);

        assert.deepEqual(
          nativeObs.allErrors,
          [],
          `nullable-if should not error for vars=${JSON.stringify(variables)}`,
        );
        assert.deepEqual(nativeObs.data, { a: 1, b: 2, items: [10, 20, 30] });
        assert.deepEqual(boundObs.frameSignature, nativeObs.frameSignature);
        assert.deepEqual(unboundObs.frameSignature, nativeObs.frameSignature);
        assert.deepEqual(cloneJson(nativeExec.data), nativeObs.data);
        assert.deepEqual(cloneJson(nativeInline.data), nativeObs.data);
      }
      return;
    }

    if (variant === 'custom-extra-args') {
      const sdl = `
        input Meta { tag: String! = "def" weight: Int = 1 }
        directive @defer(if: Boolean! = true, label: String, meta: Meta) on FRAGMENT_SPREAD | INLINE_FRAGMENT
        directive @stream(if: Boolean! = true, label: String, initialCount: Int = 0, tag: String! = "s") on FIELD
        type Query { a: Int b: Int items: [Int!]! }
      `;
      const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
      const boundShim = shim.wrapSchema(nativeSchema);
      const unboundShim = shim.buildSchema(sdl);
      const root = { a: 1, b: 2, items: [10, 20, 30] };
      const source = `
        query($d: Boolean, $tag: String, $s: Boolean) {
          a
          ... @defer(if: $d, label: "cd", meta: { tag: $tag }) { b }
          items @stream(if: $s, initialCount: 1, label: "cs", tag: $tag)
        }
      `;
      const nativeDoc = incrementalRuntime.parse(source);
      const shimDoc = shim.parse(source);
      assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
      assert.deepEqual(shim.validate(boundShim, shimDoc), []);
      assert.deepEqual(shim.validate(unboundShim, shimDoc), []);

      for (const variables of [
        { d: true, tag: `t${seed}`, s: true },
        { d: false, tag: `t${seed}`, s: false },
        { d: true, s: true },
        { d: true, tag: null, s: false },
        { d: false, tag: null, s: true },
      ]) {
        const [nativeInc, nativeExec, nativeInline, boundInc, unboundInc] = await Promise.all([
          incrementalRuntime.executeIncrementally({ schema: nativeSchema, document: nativeDoc, variables, root }),
          incrementalRuntime.execute({ schema: nativeSchema, document: nativeDoc, variables, root }),
          incrementalRuntime.executeIncrementally(
            { schema: nativeSchema, document: nativeDoc, variables, root },
            { inline: true },
          ),
          shim.experimentalExecuteIncrementally({
            schema: boundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
          shim.experimentalExecuteIncrementally({
            schema: unboundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
        ]);
        const nativeObs = await consumeAndReconstruct('native', nativeInc);
        const boundObs = await consumeAndReconstruct('shim', boundInc);
        const unboundObs = await consumeAndReconstruct('shim', unboundInc);

        const ctx = `custom-extra-args seed=${seed} vars=${JSON.stringify(variables)}`;
        assert.deepEqual(boundObs.data, nativeObs.data, `bound data ${ctx}`);
        assert.deepEqual(unboundObs.data, nativeObs.data, `unbound data ${ctx}`);
        assert.deepEqual(
          sortErrors(boundObs.allErrors, customMessages),
          sortErrors(nativeObs.allErrors, customMessages),
          `bound errors ${ctx}`,
        );
        assert.deepEqual(
          sortErrors(unboundObs.allErrors, customMessages),
          sortErrors(nativeObs.allErrors, customMessages),
          `unbound errors ${ctx}`,
        );
        assert.deepEqual(boundObs.frameSignature, nativeObs.frameSignature, `bound frames ${ctx}`);
        assert.deepEqual(unboundObs.frameSignature, nativeObs.frameSignature, `unbound frames ${ctx}`);
        assert.deepEqual(cloneJson(nativeInline.data), cloneJson(nativeExec.data), `inline vs exec data ${ctx}`);
        assert.deepEqual(
          sortErrors(normalizeErrors(nativeInline.errors), customMessages),
          sortErrors(normalizeErrors(nativeExec.errors), customMessages),
          `inline vs exec errors ${ctx}`,
        );
        if (nativeObs.completedErrors.length === 0) {
          assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `inc vs exec data ${ctx}`);
          assert.deepEqual(
            sortErrors(nativeObs.allErrors, customMessages),
            sortErrors(normalizeErrors(nativeExec.errors), customMessages),
            `inc vs exec errors ${ctx}`,
          );
        }
      }
      return;
    }

    if (variant === 'nonzero-and-nonnull-stream-default') {
      const defaultInitial = rng.int(1, 3);
      const nonNullCount = rng.bool();
      const sdl = `
        directive @defer(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
        directive @stream(if: Boolean! = true, label: String, initialCount: Int${nonNullCount ? '!' : ''} = ${defaultInitial}) on FIELD
        type Query { items: [Int!]! }
      `;
      const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
      const boundShim = shim.wrapSchema(nativeSchema);
      const unboundShim = shim.buildSchema(sdl);
      const root = { items: [1, 2, 3, 4, 5] };
      const source = 'query($c: Int) { items @stream(initialCount: $c, label: "nz") }';
      const nativeDoc = incrementalRuntime.parse(source);
      const shimDoc = shim.parse(source);
      assert.deepEqual(incrementalRuntime.validate(nativeSchema, nativeDoc), []);
      assert.deepEqual(shim.validate(boundShim, shimDoc), []);
      assert.deepEqual(shim.validate(unboundShim, shimDoc), []);

      for (const variables of [{}, { c: 0 }, { c: 5 }, { c: null }, { c: -1 }]) {
        const [nativeInc, boundInc, unboundInc] = await Promise.all([
          incrementalRuntime.executeIncrementally({ schema: nativeSchema, document: nativeDoc, variables, root }),
          shim.experimentalExecuteIncrementally({
            schema: boundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
          shim.experimentalExecuteIncrementally({
            schema: unboundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
        ]);
        const nativeObs = await consumeAndReconstruct('native', nativeInc);
        const boundObs = await consumeAndReconstruct('shim', boundInc);
        const unboundObs = await consumeAndReconstruct('shim', unboundInc);

        assert.deepEqual(boundObs.frameSignature, nativeObs.frameSignature);
        assert.deepEqual(unboundObs.frameSignature, nativeObs.frameSignature);
        if (variables.c === -1 || (variables.c === null && nonNullCount)) {
          assert.equal(nativeObs.data, null);
          assert.equal(nativeObs.allErrors.length, 1);
        } else if (variables.c !== null) {
          const expectedInitialLen = variables.c ?? defaultInitial;
          assert.deepEqual(nativeObs.initialData, { items: [1, 2, 3, 4, 5].slice(0, expectedInitialLen) });
          assert.deepEqual(nativeObs.data, { items: [1, 2, 3, 4, 5] });
        }
      }
      return;
    }

    if (variant === 'authored-with-fragment-args') {
      const sdl = `
        directive @defer(if: Boolean! = false, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
        directive @stream(if: Boolean! = false, label: String, initialCount: Int = 0) on FIELD
        type Query { a: Int b(n: Int): Int }
      `;
      const resolvers = { 'Query.b': (_p: unknown, args: Readonly<Record<string, unknown>>) => args.n };
      const nativeSchema = fragIncrementalRuntime.schemaFromSDL(sdl);
      const boundShim = shim.wrapSchema(nativeSchema);
      attachShimResolvers(boundShim, resolvers);
      const source = `
        query($on: Boolean, $n: Int = 7) {
          a
          ...F(on: $on, n: $n)
        }
        fragment F($on: Boolean, $n: Int = 3) on Query {
          ... @defer(if: $on, label: "afa") { b(n: $n) }
        }
      `;
      const nativeDoc = fragIncrementalRuntime.parse(source);
      const shimDoc = shim.parse(source, { fragmentArguments: true });
      assert.deepEqual(fragIncrementalRuntime.validate(nativeSchema, nativeDoc), []);
      assert.deepEqual(shim.validate(boundShim, shimDoc), []);
      const root = { a: 1 };

      for (const variables of [{}, { on: true, n: 11 }, { on: false, n: 12 }, { on: null, n: 13 }]) {
        const [nativeInc, nativeExec, shimInc] = await Promise.all([
          fragIncrementalRuntime.executeIncrementally({
            schema: nativeSchema,
            document: nativeDoc,
            variables,
            root,
            resolvers,
          }),
          fragIncrementalRuntime.execute({
            schema: nativeSchema,
            document: nativeDoc,
            variables,
            root,
            resolvers,
          }),
          shim.experimentalExecuteIncrementally({
            schema: boundShim,
            document: shimDoc,
            variableValues: variables,
            rootValue: root,
          }),
        ]);
        const nativeObs = await consumeAndReconstruct('native', nativeInc);
        const shimObs = await consumeAndReconstruct('shim', shimInc);

        assert.equal(nativeObs.incremental, variables.on === true);
        assert.deepEqual(shimObs.frameSignature, nativeObs.frameSignature);
        assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data));
        assert.deepEqual(
          sortErrors(nativeObs.allErrors, customMessages),
          sortErrors(normalizeErrors(nativeExec.errors), customMessages),
        );
      }
      return;
    }

    const nullableIf = rng.bool();
    const defaultIf = rng.bool();
    const declared = `
      directive @defer(if: Boolean${nullableIf ? '' : '!'} = ${defaultIf}, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      directive @stream(if: Boolean${nullableIf ? '' : '!'} = ${defaultIf}, label: String, initialCount: Int = 0) on FIELD
      type Query { ok: Int }
      type Subscription { ev: Event values: [Int] }
      type Event { a: Int b: Int values: [Int] }
    `;
    const nativeSchema = incrementalRuntime.schemaFromSDL(declared);
    const boundShim = shim.wrapSchema(nativeSchema);
    const unboundShim = shim.buildSchema(declared);

    const subValidationCases = [
      'subscription { values @stream }',
      'subscription { ... @defer { values } }',
      'subscription { ev { a ... @defer(if: false) { b } } }',
      'subscription { ev { a ... @defer(if: true) { b } } }',
      'subscription { ev { a ... @defer(if: null) { b } } }',
      'subscription($on: Boolean) { ev { a ... @defer(if: $on) { b } } }',
      'subscription($on: Boolean) { ev { values @stream(if: $on) } }',
      ...(defaultIf ? ['subscription { ev { a ... @defer { b } } }', 'subscription { ev { values @stream } }'] : []),
    ];
    for (const src of subValidationCases) {
      const nativeErrors = incrementalRuntime.validate(nativeSchema, incrementalRuntime.parse(src));
      const boundErrors = shim.validate(boundShim, shim.parse(src));
      const unboundErrors = shim.validate(unboundShim, shim.parse(src));
      assert.deepEqual(
        boundErrors.map(e => e.message),
        nativeErrors.map(e => e.message),
        `bound shim sub validation (${src})`,
      );
      assert.deepEqual(
        unboundErrors.map(e => e.message),
        nativeErrors.map(e => e.message),
        `unbound shim sub validation (${src})`,
      );
    }

    const subSource = 'subscription($on: Boolean) { ev { a ... @defer(if: $on) { b } } }';
    const subDoc = incrementalRuntime.parse(subSource);
    const shimSubDoc = shim.parse(subSource);
    assert.deepEqual(incrementalRuntime.validate(nativeSchema, subDoc), []);

    for (const variables of [{}, { on: true }, { on: false }, { on: null }]) {
      const subscribeResolvers = {
        'Subscription.ev': async function* () {
          yield { ev: { a: seed % 100, b: (seed % 100) + 1 } };
        },
      };
      const nativeSub = await incrementalRuntime.subscribe({
        schema: nativeSchema,
        document: subDoc,
        variables,
        subscribeResolvers,
      });
      const shimSub = await shim.subscribe({
        schema: boundShim,
        document: shimSubDoc,
        variableValues: variables,
        rootValue: {
          ev: async function* () {
            yield { ev: { a: seed % 100, b: (seed % 100) + 1 } };
          },
        },
      });
      assert.ok(Symbol.asyncIterator in nativeSub, 'expected native subscription iterator');
      assert.ok(Symbol.asyncIterator in shimSub, 'expected shim subscription iterator');
      const nativeIter = nativeSub[Symbol.asyncIterator]();
      const shimIter = shimSub[Symbol.asyncIterator]();
      try {
        const [nStep, sStep] = await Promise.all([nativeIter.next(), shimIter.next()]);
        assert.equal(nStep.done, false);
        assert.equal(sStep.done, false);
        const nVal = nStep.value as GraphQLResult;
        const sVal = sStep.value as shim.ExecutionResult;
        assert.deepEqual(cloneJson(sVal.data), cloneJson(nVal.data), `sub event data vars=${JSON.stringify(variables)}`);
        assert.deepEqual(
          sortErrors(normalizeErrors(sVal.errors), customMessages),
          sortErrors(normalizeErrors(nVal.errors), customMessages),
          `sub event errors vars=${JSON.stringify(variables)}`,
        );
        if (variables.on === null && !nullableIf) {
          assert.equal(nVal.errors?.length, 1, 'non-null authored @defer(if: null) must error in subscription event');
        } else {
          assert.equal(nVal.errors, undefined, 'valid subscription event must not error');
          assert.deepEqual(cloneJson(nVal.data), { ev: { a: seed % 100, b: (seed % 100) + 1 } });
        }
      } finally {
        await nativeIter.return?.();
        await shimIter.return?.();
      }
    }
  });
});

describe('seeded differential fuzz: adversarial incremental edge cases', () => {
  const sdl = `
    union UnionItem = Left | Right
    type Left { id: ID! leftVal: Int! }
    type Right { id: ID! rightVal: String! }
    type Query {
      u: UnionItem
      matrix: [[Int!]!]!
      rows: [Left!]!
      nullableRows: [Left]
      box: Box
    }
    type Box {
      head: Int!
      tail: Int
      itemsA: [Left!]!
      itemsB: [Left!]!
    }
  `;

  const nativeSchema = incrementalRuntime.schemaFromSDL(sdl);
  const shimSchema = shim.wrapSchema(nativeSchema);
  const stockSchema = buildStockIncrementalSchema(sdl);

  const fragNativeSchema = fragIncrementalRuntime.schemaFromSDL(sdl);
  const fragShimSchema = shim.wrapSchema(fragNativeSchema);
  const fragStockSchema = buildStockIncrementalSchema(sdl);

  const customMessages = new Set(['stream-a-boom', 'stream-b-boom']);

  test.each(differentialSeeds(24))('unions, __typename-only defer, aliased & sibling streams, matrix streams (seed %i)', async seed => {
    const rng = new Rng(seed);
    const edge = rng.pick([
      'union-defer-and-typename-only',
      'aliased-sibling-streams-same-field',
      'sibling-streams-one-fails',
      'matrix-list-of-lists-stream',
      'empty-iterables-initialCount-zero',
      'shadowed-frag-arg-into-defer-and-stream',
    ] as const);

    const useFrag = edge === 'shadowed-frag-arg-into-defer-and-stream';
    const rt = useFrag ? fragIncrementalRuntime : incrementalRuntime;
    const nSchema = useFrag ? fragNativeSchema : nativeSchema;
    const shSchema = useFrag ? fragShimSchema : shimSchema;
    const stSchema = useFrag ? fragStockSchema : stockSchema;

    const uIsLeft = rng.bool();
    const failA = rng.bool();
    const emptyKind = rng.pick(['array', 'sync', 'async'] as const);
    const c1 = rng.int(0, 2);
    const c2 = rng.int(0, 2);
    const opFlag = rng.bool();
    const fragFlag = !opFlag;

    let source: string;
    let variables: Record<string, unknown> = {};

    const makeRoot = () => ({
      u: uIsLeft
        ? { __typename: 'Left', id: `l${seed}`, leftVal: seed % 100 }
        : { __typename: 'Right', id: `r${seed}`, rightVal: `rv-${seed}` },
      matrix: [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
      rows:
        edge === 'empty-iterables-initialCount-zero'
          ? emptyKind === 'array'
            ? []
            : emptyKind === 'sync'
              ? {
                  [Symbol.iterator]() {
                    return { next: () => ({ done: true as const, value: undefined }) };
                  },
                }
              : {
                  [Symbol.asyncIterator]() {
                    return { next: async () => ({ done: true as const, value: undefined }) };
                  },
                }
          : [
              { id: '1', leftVal: 10 },
              { id: '2', leftVal: 20 },
              { id: '3', leftVal: 30 },
            ],
      nullableRows: [
        { id: '1', leftVal: 10 },
        { id: '2', leftVal: 20 },
      ],
      box: {
        head: 1,
        tail: 2,
        itemsA: [
          { id: 'a0', leftVal: 1 },
          { id: 'a1', leftVal: failA ? failingResolver('stream-a-boom', 1) : 2 },
          { id: 'a2', leftVal: 3 },
        ],
        itemsB: [
          { id: 'b0', leftVal: 10 },
          { id: 'b1', leftVal: 20 },
          { id: 'b2', leftVal: 30 },
        ],
      },
    });

    if (edge === 'union-defer-and-typename-only') {
      const onlyTypename = rng.bool();
      source = onlyTypename
        ? `{ u { ... @defer(label: "tn_${seed}") { __typename } } }`
        : `{
            u {
              __typename
              ... on Left @defer(label: "ul_${seed}") { id leftVal }
              ... on Right @defer(label: "ur_${seed}") { id rightVal }
            }
          }`;
    } else if (edge === 'aliased-sibling-streams-same-field') {
      variables = { c1, c2 };
      source = `query($c1: Int!, $c2: Int!) {
        first: rows @stream(initialCount: $c1, label: "a1_${seed}") { id leftVal }
        second: rows @stream(initialCount: $c2, label: "a2_${seed}") { id leftVal }
      }`;
    } else if (edge === 'sibling-streams-one-fails') {
      variables = { c1, c2 };
      source = `query($c1: Int!, $c2: Int!) {
        box {
          head
          itemsA @stream(initialCount: $c1, label: "sa_${seed}") { id leftVal }
          itemsB @stream(initialCount: $c2, label: "sb_${seed}") { id leftVal }
        }
      }`;
    } else if (edge === 'matrix-list-of-lists-stream') {
      variables = { c1 };
      source = `query($c1: Int!) {
        matrix @stream(initialCount: $c1, label: "mx_${seed}")
      }`;
    } else if (edge === 'empty-iterables-initialCount-zero') {
      source = `{ rows @stream(initialCount: 0, label: "emp_${seed}") { id leftVal } }`;
    } else {
      variables = { flag: opFlag, count: c1 };
      source = `
        query($flag: Boolean!, $count: Int!) {
          box {
            head
            itemsA @stream(if: $flag, initialCount: $count, label: "opS_${seed}") { id }
            ...Shadowed(flag: ${fragFlag}, count: ${c2})
          }
        }
        fragment Shadowed($flag: Boolean!, $count: Int!) on Box {
          ... @defer(if: $flag, label: "shD_${seed}") { tail }
          itemsB @stream(if: $flag, initialCount: $count, label: "shS_${seed}") { id leftVal }
        }
      `;
    }

    const nativeDoc = rt.parse(source);
    const shimDoc = useFrag ? shim.parse(source, { fragmentArguments: true }) : shim.parse(source);
    const stockDoc = useFrag ? stock.parse(source, { experimentalFragmentArguments: true }) : stock.parse(source);

    assert.deepEqual(rt.validate(nSchema, nativeDoc), []);
    assert.deepEqual(shim.validate(shSchema, shimDoc), []);
    assert.deepEqual(stock.validate(stSchema, stockDoc), []);

    const [nativeInc, nativeExec, nativeInline, shimInc, stockInc] = await Promise.all([
      rt.executeIncrementally({ schema: nSchema, document: nativeDoc, variables, root: makeRoot() }),
      rt.execute({ schema: nSchema, document: nativeDoc, variables, root: makeRoot() }),
      rt.executeIncrementally({ schema: nSchema, document: nativeDoc, variables, root: makeRoot() }, { inline: true }),
      shim.experimentalExecuteIncrementally({
        schema: shSchema,
        document: shimDoc,
        variableValues: variables,
        rootValue: makeRoot(),
      }),
      stock.experimentalExecuteIncrementally({
        schema: stSchema,
        document: stockDoc,
        variableValues: variables,
        rootValue: makeRoot(),
      }),
    ]);

    const nativeObs = await consumeAndReconstruct('native', nativeInc);
    const shimObs = await consumeAndReconstruct('shim', shimInc);
    const stockObs = await consumeAndReconstruct('stock', stockInc);

    const ctx = `seed=${seed} edge=${edge} vars=${JSON.stringify(variables)}\n${source}`;

    assert.deepEqual(shimObs.data, nativeObs.data, `shim vs native data: ${ctx}`);
    assert.deepEqual(
      sortErrors(shimObs.allErrors, customMessages),
      sortErrors(nativeObs.allErrors, customMessages),
      `shim vs native errors: ${ctx}`,
    );
    assert.deepEqual(cloneJson(nativeInline.data), cloneJson(nativeExec.data), `inline vs exec data: ${ctx}`);
    assert.deepEqual(
      sortErrors(normalizeErrors(nativeInline.errors), customMessages),
      sortErrors(normalizeErrors(nativeExec.errors), customMessages),
      `inline vs exec errors: ${ctx}`,
    );
    if (nativeObs.completedErrors.length === 0) {
      assert.deepEqual(nativeObs.data, cloneJson(nativeExec.data), `inc vs exec data: ${ctx}`);
      assert.deepEqual(
        sortErrors(nativeObs.allErrors, customMessages),
        sortErrors(normalizeErrors(nativeExec.errors), customMessages),
        `inc vs exec errors: ${ctx}`,
      );
    }

    assert.deepEqual(
      nativeObs.data,
      stockObs.data,
      `native vs stock data: ${ctx}\nnative=${JSON.stringify(nativeObs)}\nstock=${JSON.stringify(stockObs)}`,
    );
    assert.deepEqual(
      sortErrors(nativeObs.allErrors, customMessages),
      sortErrors(stockObs.allErrors, customMessages),
      `native vs stock errors: ${ctx}\nnative=${JSON.stringify(nativeObs.allErrors)}\nstock=${JSON.stringify(stockObs.allErrors)}`,
    );
  });

  test('authored edge schemas: nullable null-default if, negative default initialCount, non-Boolean if', async () => {
    const nullDefaultSdl = `
      directive @defer(if: Boolean = null, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      directive @stream(if: Boolean = null, label: String, initialCount: Int = 0) on FIELD
      type Query { a: Int b: Int items: [Int!]! }
    `;
    const nullDefNative = incrementalRuntime.schemaFromSDL(nullDefaultSdl);
    const nullDefBound = shim.wrapSchema(nullDefNative);
    const nullDefUnbound = shim.buildSchema(nullDefaultSdl);
    const root = { a: 1, b: 2, items: [1, 2, 3] };
    const src1 = '{ a ... @defer(label: "d") { b } items @stream(label: "s") }';
    for (const [label, res] of [
      ['native', await incrementalRuntime.executeIncrementally({ schema: nullDefNative, document: incrementalRuntime.parse(src1), root })],
      ['bound', await shim.experimentalExecuteIncrementally({ schema: nullDefBound, document: shim.parse(src1), rootValue: root })],
      ['unbound', await shim.experimentalExecuteIncrementally({ schema: nullDefUnbound, document: shim.parse(src1), rootValue: root })],
    ] as const) {
      const obs = await consumeAndReconstruct(label === 'native' ? 'native' : 'shim', res);
      assert.deepEqual(obs.data, { a: 1, b: 2, items: [1, 2, 3] }, label);
      assert.deepEqual(obs.allErrors, [], label);
    }

    const negDefaultSdl = `
      directive @defer(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      directive @stream(if: Boolean! = true, label: String, initialCount: Int = -1) on FIELD
      type Query { items: [Int!]! }
    `;
    const negNative = incrementalRuntime.schemaFromSDL(negDefaultSdl);
    const negBound = shim.wrapSchema(negNative);
    const negUnbound = shim.buildSchema(negDefaultSdl);
    const src2 = '{ items @stream(label: "neg") }';
    const [negN, negB, negU, negExec] = await Promise.all([
      incrementalRuntime.executeIncrementally({ schema: negNative, document: incrementalRuntime.parse(src2), root }),
      shim.experimentalExecuteIncrementally({ schema: negBound, document: shim.parse(src2), rootValue: root }),
      shim.experimentalExecuteIncrementally({ schema: negUnbound, document: shim.parse(src2), rootValue: root }),
      incrementalRuntime.execute({ schema: negNative, document: incrementalRuntime.parse(src2), root }),
    ]);
    const obsNegN = await consumeAndReconstruct('native', negN);
    const obsNegB = await consumeAndReconstruct('shim', negB);
    const obsNegU = await consumeAndReconstruct('shim', negU);
    assert.deepEqual(obsNegB.frameSignature, obsNegN.frameSignature);
    assert.deepEqual(obsNegU.frameSignature, obsNegN.frameSignature);
    assert.equal(obsNegN.data, null, 'negative default initialCount should fail');
    assert.equal(obsNegN.allErrors.length, 1);
    assert.equal(negExec.data, null, 'execute() should also reject negative default initialCount');
    assert.equal(negExec.errors?.length, 1);

    const disabledNegSdl = `
      directive @defer(if: Boolean! = false, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      directive @stream(if: Boolean! = false, label: String, initialCount: Int = -1) on FIELD
      type Query { items: [Int!]! }
    `;
    const disNegNative = incrementalRuntime.schemaFromSDL(disabledNegSdl);
    const disNegBound = shim.wrapSchema(disNegNative);
    const disNegUnbound = shim.buildSchema(disabledNegSdl);
    const [dnN, dnB, dnU, dnExec] = await Promise.all([
      incrementalRuntime.executeIncrementally({ schema: disNegNative, document: incrementalRuntime.parse(src2), root }),
      shim.experimentalExecuteIncrementally({ schema: disNegBound, document: shim.parse(src2), rootValue: root }),
      shim.experimentalExecuteIncrementally({ schema: disNegUnbound, document: shim.parse(src2), rootValue: root }),
      incrementalRuntime.execute({ schema: disNegNative, document: incrementalRuntime.parse(src2), root }),
    ]);
    const obsDnN = await consumeAndReconstruct('native', dnN);
    const obsDnB = await consumeAndReconstruct('shim', dnB);
    const obsDnU = await consumeAndReconstruct('shim', dnU);
    assert.deepEqual(obsDnB.frameSignature, obsDnN.frameSignature);
    assert.deepEqual(obsDnU.frameSignature, obsDnN.frameSignature);
    assert.deepEqual(obsDnN.data, cloneJson(dnExec.data));
    assert.deepEqual(
      sortErrors(obsDnN.allErrors, customMessages),
      sortErrors(normalizeErrors(dnExec.errors), customMessages),
    );

    const unparamSource = `
      query($flag: Boolean!, $count: Int!) {
        box {
          head
          ...Outer(flag: false, count: 2)
        }
      }
      fragment Outer($flag: Boolean!, $count: Int!) on Box {
        itemsA @stream(if: $flag, initialCount: $count, label: "outerS") { id }
        ... @defer(label: "outerD") {
          ...InnerUnparam
        }
      }
      fragment InnerUnparam on Box {
        ... @defer(if: $flag, label: "innerD") { tail }
        itemsB @stream(if: $flag, initialCount: $count, label: "innerS") { id leftVal }
      }
    `;
    const unparamRoot = {
      box: {
        head: 1,
        tail: 2,
        itemsA: [{ id: 'a1', leftVal: 1 }, { id: 'a2', leftVal: 2 }, { id: 'a3', leftVal: 3 }],
        itemsB: [{ id: 'b1', leftVal: 10 }, { id: 'b2', leftVal: 20 }, { id: 'b3', leftVal: 30 }],
      },
    };
    const uNDoc = fragIncrementalRuntime.parse(unparamSource);
    const uSDoc = shim.parse(unparamSource, { fragmentArguments: true });
    const uStDoc = stock.parse(unparamSource, { experimentalFragmentArguments: true });
    assert.deepEqual(fragIncrementalRuntime.validate(fragNativeSchema, uNDoc), []);
    assert.deepEqual(shim.validate(fragShimSchema, uSDoc), []);
    assert.deepEqual(stock.validate(fragStockSchema, uStDoc), []);

    for (const variables of [
      { flag: true, count: 0 },
      { flag: true, count: 1 },
      { flag: false, count: 0 },
    ]) {
      const [uN, uExec, uSh, uSt] = await Promise.all([
        fragIncrementalRuntime.executeIncrementally({ schema: fragNativeSchema, document: uNDoc, variables, root: unparamRoot }),
        fragIncrementalRuntime.execute({ schema: fragNativeSchema, document: uNDoc, variables, root: unparamRoot }),
        shim.experimentalExecuteIncrementally({ schema: fragShimSchema, document: uSDoc, variableValues: variables, rootValue: unparamRoot }),
        stock.experimentalExecuteIncrementally({ schema: fragStockSchema, document: uStDoc, variableValues: variables, rootValue: unparamRoot }),
      ]);
      const oN = await consumeAndReconstruct('native', uN);
      const oSh = await consumeAndReconstruct('shim', uSh);
      const oSt = await consumeAndReconstruct('stock', uSt);
      assert.deepEqual(oN.data, cloneJson(uExec.data));
      assert.deepEqual(oSh.frameSignature, oN.frameSignature);
      assert.deepEqual(oN.data, oSt.data);
      const labels = oN.pendingAnnounced.map(p => p.label).filter(Boolean);
      if (variables.flag) {
        assert.ok(labels.includes('innerD'), `expected innerD pending when op flag=true, got ${JSON.stringify(labels)}`);
        assert.ok(labels.includes('innerS'), `expected innerS pending when op flag=true, got ${JSON.stringify(labels)}`);
      } else {
        assert.ok(!labels.includes('innerD'));
        assert.ok(!labels.includes('innerS'));
      }
    }

    const extraStreamSdl = `
      directive @defer(if: Boolean! = true, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
      directive @stream(if: Boolean! = true, label: String, initialCount: Int = 0, extra: Int! = 1) on FIELD
      type Query { a: Int items: [Int!]! }
    `;
    const exNative = incrementalRuntime.schemaFromSDL(extraStreamSdl);
    const exBound = shim.wrapSchema(exNative);
    const exUnbound = shim.buildSchema(extraStreamSdl);
    const exSrc = 'query($on: Boolean!, $e: Int) { a items @stream(if: $on, initialCount: 1, extra: $e, label: "es") }';
    const exNDoc = incrementalRuntime.parse(exSrc);
    const exSDoc = shim.parse(exSrc);
    assert.deepEqual(incrementalRuntime.validate(exNative, exNDoc), []);
    assert.deepEqual(shim.validate(exBound, exSDoc), []);
    assert.deepEqual(shim.validate(exUnbound, exSDoc), []);
    for (const variables of [
      { on: true, e: 5 },
      { on: false, e: 5 },
      { on: true },
      { on: true, e: null },
      { on: false, e: null },
    ]) {
      const [eN, eExec, eInline, eB, eU] = await Promise.all([
        incrementalRuntime.executeIncrementally({ schema: exNative, document: exNDoc, variables, root }),
        incrementalRuntime.execute({ schema: exNative, document: exNDoc, variables, root }),
        incrementalRuntime.executeIncrementally({ schema: exNative, document: exNDoc, variables, root }, { inline: true }),
        shim.experimentalExecuteIncrementally({ schema: exBound, document: exSDoc, variableValues: variables, rootValue: root }),
        shim.experimentalExecuteIncrementally({ schema: exUnbound, document: exSDoc, variableValues: variables, rootValue: root }),
      ]);
      const oN = await consumeAndReconstruct('native', eN);
      const oB = await consumeAndReconstruct('shim', eB);
      const oU = await consumeAndReconstruct('shim', eU);
      const ctx = `extraStream vars=${JSON.stringify(variables)}`;
      assert.deepEqual(oB.frameSignature, oN.frameSignature, `bound vs native ${ctx}`);
      assert.deepEqual(oU.frameSignature, oN.frameSignature, `unbound vs native ${ctx}`);
      assert.deepEqual(cloneJson(eInline.data), cloneJson(eExec.data), `inline vs exec ${ctx}`);
      assert.deepEqual(
        sortErrors(normalizeErrors(eInline.errors), customMessages),
        sortErrors(normalizeErrors(eExec.errors), customMessages),
        `inline vs exec errors ${ctx}`,
      );
      assert.deepEqual(oN.data, cloneJson(eExec.data), `inc vs exec data ${ctx}`);
      assert.deepEqual(
        sortErrors(oN.allErrors, customMessages),
        sortErrors(normalizeErrors(eExec.errors), customMessages),
        `inc vs exec errors ${ctx}`,
      );
    }
  });

  test('null parent / null list with invalid @defer/@stream args and nested mutation delivery', async () => {
    const mutSdl = `
      type Query {
        box: Box
        nullableList: [Int]
      }
      type Mutation {
        step1: Box
        step2: Box
      }
      type Box {
        head: Int!
        tail: Int
        rows: [Int]
      }
    `;
    const mNative = incrementalRuntime.schemaFromSDL(mutSdl);
    const mShim = shim.wrapSchema(mNative);
    const mStock = buildStockIncrementalSchema(mutSdl);

    const nullParentSrc = 'query($on: Boolean) { box { head ... @defer(if: $on, label: "np") { tail } } }';
    const [npN, npExec, npInline, npSh, npSt] = await Promise.all([
      incrementalRuntime.executeIncrementally({
        schema: mNative,
        document: incrementalRuntime.parse(nullParentSrc),
        variables: { on: null },
        root: { box: null },
      }),
      incrementalRuntime.execute({
        schema: mNative,
        document: incrementalRuntime.parse(nullParentSrc),
        variables: { on: null },
        root: { box: null },
      }),
      incrementalRuntime.executeIncrementally(
        {
          schema: mNative,
          document: incrementalRuntime.parse(nullParentSrc),
          variables: { on: null },
          root: { box: null },
        },
        { inline: true },
      ),
      shim.experimentalExecuteIncrementally({
        schema: mShim,
        document: shim.parse(nullParentSrc),
        variableValues: { on: null },
        rootValue: { box: null },
      }),
      stock.experimentalExecuteIncrementally({
        schema: mStock,
        document: stock.parse(nullParentSrc),
        variableValues: { on: null },
        rootValue: { box: null },
      }),
    ]);
    const obsNpN = await consumeAndReconstruct('native', npN);
    const obsNpSh = await consumeAndReconstruct('shim', npSh);
    const obsNpSt = await consumeAndReconstruct('stock', npSt);
    assert.deepEqual(obsNpN.data, { box: null });
    assert.deepEqual(obsNpN.allErrors, []);
    assert.deepEqual(obsNpSh.frameSignature, obsNpN.frameSignature);
    assert.deepEqual(obsNpSt.data, { box: null });
    assert.deepEqual(obsNpSt.allErrors, []);
    assert.deepEqual(cloneJson(npExec.data), { box: null });
    assert.deepEqual(cloneJson(npInline.data), { box: null });

    const nullListSrc = 'query($on: Boolean, $c: Int) { nullableList @stream(if: $on, initialCount: $c, label: "nl") }';
    for (const variables of [
      { on: true, c: 0 },
      { on: true, c: -1 },
      { on: null, c: 0 },
      { on: false, c: -1 },
    ]) {
      const [nlN, nlExec, nlInline, nlSh, nlSt] = await Promise.all([
        incrementalRuntime.executeIncrementally({
          schema: mNative,
          document: incrementalRuntime.parse(nullListSrc),
          variables,
          root: { nullableList: null },
        }),
        incrementalRuntime.execute({
          schema: mNative,
          document: incrementalRuntime.parse(nullListSrc),
          variables,
          root: { nullableList: null },
        }),
        incrementalRuntime.executeIncrementally(
          {
            schema: mNative,
            document: incrementalRuntime.parse(nullListSrc),
            variables,
            root: { nullableList: null },
          },
          { inline: true },
        ),
        shim.experimentalExecuteIncrementally({
          schema: mShim,
          document: shim.parse(nullListSrc),
          variableValues: variables,
          rootValue: { nullableList: null },
        }),
        stock.experimentalExecuteIncrementally({
          schema: mStock,
          document: stock.parse(nullListSrc),
          variableValues: variables,
          rootValue: { nullableList: null },
        }),
      ]);
      const obsN = await consumeAndReconstruct('native', nlN);
      const obsSh = await consumeAndReconstruct('shim', nlSh);
      const obsSt = await consumeAndReconstruct('stock', nlSt);
      const ctx = `nullList vars=${JSON.stringify(variables)}`;
      assert.deepEqual(obsSh.frameSignature, obsN.frameSignature, `shim vs native ${ctx}`);
      assert.deepEqual(obsN.data, { nullableList: null }, `native data ${ctx}`);
      assert.deepEqual(obsN.data, obsSt.data, `native vs stock data ${ctx}`);
      assert.deepEqual(
        sortErrors(obsN.allErrors, customMessages),
        sortErrors(obsSt.allErrors, customMessages),
        `native vs stock errors ${ctx}\nnative=${JSON.stringify(obsN.allErrors)}\nstock=${JSON.stringify(obsSt.allErrors)}`,
      );
      assert.deepEqual(
        sortErrors(obsN.allErrors, customMessages),
        sortErrors(normalizeErrors(nlExec.errors), customMessages),
        `inc vs execute errors ${ctx}`,
      );
      assert.deepEqual(
        sortErrors(normalizeErrors(nlInline.errors), customMessages),
        sortErrors(normalizeErrors(nlExec.errors), customMessages),
        `inline vs execute errors ${ctx}`,
      );
    }

    const mutSrc = `
      mutation($d: Boolean, $s: Boolean, $c: Int) {
        step1 {
          head
          ... @defer(if: $d, label: "md") { tail }
          rows @stream(if: $s, initialCount: $c, label: "ms")
        }
        step2 { head }
      }
    `;
    const mNDoc = incrementalRuntime.parse(mutSrc);
    const mShDoc = shim.parse(mutSrc);
    const mStDoc = stock.parse(mutSrc);
    assert.deepEqual(incrementalRuntime.validate(mNative, mNDoc), []);
    assert.deepEqual(shim.validate(mShim, mShDoc), []);
    assert.deepEqual(stock.validate(mStock, mStDoc), []);

    for (const variables of [
      { d: true, s: true, c: 1 },
      { d: false, s: false, c: 0 },
      { d: null, s: true, c: 1 },
      { d: true, s: null, c: 1 },
      { d: true, s: true, c: -1 },
    ]) {
      const order: string[] = [];
      const makeMutRoot = (log?: string[]) => ({
        step1: () => {
          log?.push('step1-start');
          return {
            head: 1,
            tail: async () => {
              await new Promise<void>(r => setImmediate(r));
              log?.push('step1-tail');
              return 2;
            },
            rows: [10, 20, 30],
          };
        },
        step2: () => {
          log?.push('step2-start');
          return { head: 99 };
        },
      });

      const [mN, mExec, mInline, mSh, mSt] = await Promise.all([
        incrementalRuntime.executeIncrementally({
          schema: mNative,
          document: mNDoc,
          variables,
          root: makeMutRoot(order),
        }),
        incrementalRuntime.execute({ schema: mNative, document: mNDoc, variables, root: makeMutRoot() }),
        incrementalRuntime.executeIncrementally(
          { schema: mNative, document: mNDoc, variables, root: makeMutRoot() },
          { inline: true },
        ),
        shim.experimentalExecuteIncrementally({
          schema: mShim,
          document: mShDoc,
          variableValues: variables,
          rootValue: makeMutRoot(),
        }),
        stock.experimentalExecuteIncrementally({
          schema: mStock,
          document: mStDoc,
          variableValues: variables,
          rootValue: makeMutRoot(),
        }),
      ]);

      const obsN = await consumeAndReconstruct('native', mN);
      const obsSh = await consumeAndReconstruct('shim', mSh);
      const obsSt = await consumeAndReconstruct('stock', mSt);
      const ctx = `mutation vars=${JSON.stringify(variables)}`;
      assert.deepEqual(obsSh.frameSignature, obsN.frameSignature, `shim vs native ${ctx}`);
      assert.deepEqual(obsN.data, cloneJson(mExec.data), `inc vs exec data ${ctx}`);
      assert.deepEqual(cloneJson(mInline.data), cloneJson(mExec.data), `inline vs exec data ${ctx}`);
      assert.deepEqual(
        sortErrors(obsN.allErrors, customMessages),
        sortErrors(normalizeErrors(mExec.errors), customMessages),
        `inc vs exec errors ${ctx}`,
      );
      assert.deepEqual(
        sortErrors(normalizeErrors(mInline.errors), customMessages),
        sortErrors(normalizeErrors(mExec.errors), customMessages),
        `inline vs exec errors ${ctx}`,
      );
      // @ref LLP 0010#execution-and-validation-decisions
      if (variables.d === true && variables.s === true && variables.c === 1) {
        assert.equal(obsN.incremental, false, 'nested mutation work must be inlined');
        assert.deepEqual(order, ['step1-start', 'step1-tail', 'step2-start'], 'serial root completion');
      }
      assert.deepEqual(obsN.data, obsSt.data, `native vs stock data ${ctx}`);
      assert.deepEqual(
        sortErrors(obsN.allErrors, customMessages),
        sortErrors(obsSt.allErrors, customMessages),
        `native vs stock errors ${ctx}\nnative=${JSON.stringify(obsN.allErrors)}\nstock=${JSON.stringify(obsSt.allErrors)}`,
      );
    }
  });

  test('stream of interfaces with concrete @defer and failing list resolver inside @defer', async () => {
    const polySdl = `
      interface Node { id: ID! }
      type Alpha implements Node { id: ID! aVal: Int! }
      type Beta implements Node { id: ID! bVal: String! }
      type Query {
        head: Int!
        nodes: [Node!]!
        box: Box
      }
      type Box {
        head: Int!
        strict: [Alpha!]!
      }
    `;
    const pNative = incrementalRuntime.schemaFromSDL(polySdl);
    const pShim = shim.wrapSchema(pNative);
    const pStock = buildStockIncrementalSchema(polySdl);
    const polyCustom = new Set(['list-resolver-boom']);

    const polySrc = `
      query($c: Int!, $d: Boolean!) {
        head
        nodes @stream(initialCount: $c, label: "pS") {
          __typename
          id
          ... on Alpha @defer(if: $d, label: "pA") { aVal }
          ... on Beta @defer(if: $d, label: "pB") { bVal }
        }
      }
    `;
    const pRoot = {
      head: 1,
      nodes: [
        { __typename: 'Alpha', id: 'a1', aVal: 10 },
        { __typename: 'Beta', id: 'b1', bVal: 'hi' },
        { __typename: 'Alpha', id: 'a2', aVal: 20 },
      ],
    };
    for (const variables of [
      { c: 0, d: true },
      { c: 1, d: true },
      { c: 2, d: false },
      { c: 5, d: true },
    ]) {
      const [nRes, eRes, shRes, stRes] = await Promise.all([
        incrementalRuntime.executeIncrementally({
          schema: pNative,
          document: incrementalRuntime.parse(polySrc),
          variables,
          root: pRoot,
        }),
        incrementalRuntime.execute({
          schema: pNative,
          document: incrementalRuntime.parse(polySrc),
          variables,
          root: pRoot,
        }),
        shim.experimentalExecuteIncrementally({
          schema: pShim,
          document: shim.parse(polySrc),
          variableValues: variables,
          rootValue: pRoot,
        }),
        stock.experimentalExecuteIncrementally({
          schema: pStock,
          document: stock.parse(polySrc),
          variableValues: variables,
          rootValue: pRoot,
        }),
      ]);
      const oN = await consumeAndReconstruct('native', nRes);
      const oSh = await consumeAndReconstruct('shim', shRes);
      const oSt = await consumeAndReconstruct('stock', stRes);
      assert.deepEqual(oN.data, cloneJson(eRes.data));
      assert.deepEqual(oSh.frameSignature, oN.frameSignature);
      assert.deepEqual(oN.data, oSt.data);
      assert.deepEqual(oN.allErrors, []);
      assert.deepEqual(oSt.allErrors, []);
    }

    const deferFailListSrc = `
      {
        box {
          head
          ... @defer(label: "dList") {
            strict @stream(initialCount: 1, label: "dStream") { id aVal }
          }
        }
      }
    `;
    for (const badList of [() => null, failingResolver('list-resolver-boom', 1)]) {
      const root = { box: { head: 7, strict: badList } };
      const [nRes, shRes, stRes] = await Promise.all([
        incrementalRuntime.executeIncrementally({
          schema: pNative,
          document: incrementalRuntime.parse(deferFailListSrc),
          root,
        }),
        shim.experimentalExecuteIncrementally({
          schema: pShim,
          document: shim.parse(deferFailListSrc),
          rootValue: root,
        }),
        stock.experimentalExecuteIncrementally({
          schema: pStock,
          document: stock.parse(deferFailListSrc),
          rootValue: root,
        }),
      ]);
      const oN = await consumeAndReconstruct('native', nRes);
      const oSh = await consumeAndReconstruct('shim', shRes);
      const oSt = await consumeAndReconstruct('stock', stRes);
      assert.deepEqual(oSh.frameSignature, oN.frameSignature);
      assert.deepEqual(oN.data, oSt.data);
      assert.deepEqual(sortErrors(oN.allErrors, polyCustom), sortErrors(oSt.allErrors, polyCustom));
      assert.equal(oN.completedErrors.length, 1);
    }
  });

  test(
    'shim.validate respects authored @defer/@stream default if=false in nested subscriptions',
    () => {
      for (const nullable of [false, true]) {
        const declared = `
          directive @defer(if: Boolean${nullable ? '' : '!'} = false, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
          directive @stream(if: Boolean${nullable ? '' : '!'} = false, label: String, initialCount: Int = 0) on FIELD
          type Query { ok: Int }
          type Subscription { ev: Event }
          type Event { a: Int b: Int values: [Int] }
        `;
        const nativeSchema = incrementalRuntime.schemaFromSDL(declared);
        const boundShim = shim.wrapSchema(nativeSchema);
        const unboundShim = shim.buildSchema(declared);

        for (const src of [
          'subscription { ev { a ... @defer { b } } }',
          'subscription { ev { values @stream } }',
        ]) {
          const nativeErrors = incrementalRuntime.validate(nativeSchema, incrementalRuntime.parse(src));
          const boundErrors = shim.validate(boundShim, shim.parse(src));
          const unboundErrors = shim.validate(unboundShim, shim.parse(src));
          assert.deepEqual(nativeErrors, [], `native should accept disabled-by-default ${src}`);
          assert.deepEqual(
            boundErrors.map(e => e.message),
            [],
            `bound shim diverges from native on ${src}`,
          );
          assert.deepEqual(
            unboundErrors.map(e => e.message),
            [],
            `unbound shim diverges from native on ${src}`,
          );
        }
      }
    },
  );

  test(
    'shim.validate rejects non-Boolean authored @defer/@stream if literal in nested subscriptions',
    () => {
      const declared = `
        directive @defer(if: Int = 1, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
        directive @stream(if: Int = 1, label: String, initialCount: Int = 0) on FIELD
        type Query { ok: Int }
        type Subscription { ev: Event }
        type Event { a: Int b: Int values: [Int] }
      `;
      const nativeSchema = incrementalRuntime.schemaFromSDL(declared);
      const boundShim = shim.wrapSchema(nativeSchema);
      const unboundShim = shim.buildSchema(declared);

      for (const src of [
        'subscription { ev { a ... @defer(if: 1) { b } } }',
        'subscription { ev { values @stream(if: 1) } }',
      ]) {
        const nativeErrors = incrementalRuntime.validate(nativeSchema, incrementalRuntime.parse(src));
        const boundErrors = shim.validate(boundShim, shim.parse(src));
        const unboundErrors = shim.validate(unboundShim, shim.parse(src));
        assert.equal(nativeErrors.length, 1, `native should reject non-Boolean authored if on ${src}`);
        assert.deepEqual(
          boundErrors.map(e => e.message),
          nativeErrors.map(e => e.message),
          `bound shim diverges from native on ${src}`,
        );
        assert.deepEqual(
          unboundErrors.map(e => e.message),
          nativeErrors.map(e => e.message),
          `unbound shim diverges from native on ${src}`,
        );
      }
    },
  );
});

