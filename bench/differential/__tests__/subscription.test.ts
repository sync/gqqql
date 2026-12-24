// @ref LLP 0004#seeded-differential-corpus
import assert from 'node:assert/strict';
import { subscribe } from '@gqqql/execution';
import * as shim from '@gqqql/graphql-js';
import { parse } from '@gqqql/query-parser';
import { schemaFromSDL } from '@gqqql/schema';
import { parseSchema } from '@gqqql/schema-parser';
import * as stock from 'graphql';
import { test } from 'vitest';

import { differentialSeeds } from '../seeds';

const sdl = `
  type Query { ready: Boolean }
  type Subscription { updates(channel: Int! = 19): [Reading]! }
  type Reading { id: Int! value: Int! note: String }
`;
const query = `
  query Ready { ready }
  subscription Watch($channel: Int, $show: Boolean! = true) {
    feed: updates(channel: $channel) { id ...ReadingValue note @include(if: $show) }
  }
  fragment ReadingValue on Reading { measurement: value }
`;
const nativeSchema = schemaFromSDL(parseSchema(sdl));
const shimSchema = shim.buildSchema(sdl);
const stockSchema = stock.buildSchema(sdl);
const nativeDocument = parse(query);
const shimDocument = shim.parse(query);
const stockDocument = stock.parse(query);

const endings = [
  'complete', 'empty', 'return', 'next-throw', 'next-reject', 'next-and-return-reject',
  'setup-throw', 'setup-reject', 'invalid-source', 'iterator-throw',
] as const;
type Ending = typeof endings[number];

const fieldModes = ['sync', 'async', 'throw', 'reject'] as const;
type FieldMode = typeof fieldModes[number];

interface Reading {
  id: number;
  mode: FieldMode;
}

interface Payload {
  data?: unknown;
  errors?: readonly { message: string; path?: readonly (string | number)[] }[];
}

function view(payload: Payload) {
  return {
    ...(Object.hasOwn(payload, 'data') && { data: JSON.stringify(payload.data) }),
    ...(payload.errors && { errors: payload.errors.map(({ message, path }) => ({ message, path })) }),
  };
}

async function exercise(seed: number, ending: Ending) {
  const show = (seed & 1) === 0;
  const channel = (seed >>> 8) % 101;
  const variables = {
    ...(seed & 2 ? { channel } : {}),
    ...(show ? {} : { show }),
  };
  const root = { updates: [{ id: -1, mode: 'sync' }] };
  const context = { multiplier: 2 + ((seed >>> 16) % 7) };
  const cleanupRejects = ending === 'next-and-return-reject';
  const count = ending === 'empty' || cleanupRejects ? 0 : 4 + ((seed >>> 24) % 5);
  const readings = Array.from({ length: count }, (_, index): Reading[] => {
    const mode = fieldModes[((seed >>> 4) + index) % fieldModes.length];
    const varied = (index + (seed >>> 12)) % 2;
    return [0, 1].map(slot => ({ id: channel + index * 2 + slot, mode: slot === varied ? mode : 'sync' }));
  });
  const expectedEvents = readings.map(event => {
    const failure = event.findIndex(({ mode }) => mode === 'throw' || mode === 'reject');
    return view({
      data: {
        feed: event.map(({ id }, index) => index === failure ? null : {
          id, measurement: id * context.multiplier, ...(show && { note: null }),
        }),
      },
      ...(failure >= 0 && {
        errors: [{ message: `reading ${event[failure].id} failed`, path: ['feed', failure, 'measurement'] }],
      }),
    });
  });
  const sourceFailure = new Error(`${ending} for seed ${seed}`);
  const cleanupFailure = new Error(`cleanup failed for seed ${seed}`);

  for (const implementation of ['native', 'shim', 'stock'] as const) {
    const label = `${implementation}, ${ending}, seed ${seed}`;
    const setups: { parent: unknown; channel: unknown; context: unknown }[] = [];
    let pulls = 0;
    let cleanupCalls = 0;
    let opened = false;
    let reads = 0;
    const setup = (parent: unknown, args: Readonly<Record<string, unknown>>, ctx: unknown) => {
      setups.push({ parent, channel: args.channel, context: ctx });
      const source = {
        [Symbol.asyncIterator]() {
          opened = true;
          if (ending === 'iterator-throw') throw sourceFailure;
          return this;
        },
        next(): Promise<IteratorResult<{ updates: Reading[] }>> {
          const index = pulls++;
          if (index < count) return Promise.resolve({ done: false, value: { updates: readings[index] } });
          if (ending === 'next-throw') throw sourceFailure;
          if (ending === 'next-reject' || cleanupRejects) return Promise.reject(sourceFailure);
          return Promise.resolve({ done: true, value: undefined });
        },
        async return() {
          cleanupCalls++;
          if (cleanupRejects) throw cleanupFailure;
          return { done: true, value: undefined } as const;
        },
      };
      if (ending === 'setup-throw') throw sourceFailure;
      if (ending === 'setup-reject') return Promise.reject(sourceFailure);
      if (ending === 'invalid-source') return [root];
      return seed & 4 ? Promise.resolve(source) : source;
    };
    const resolveValue = (parent: unknown, _args: unknown, ctx: typeof context) => {
      reads++;
      const { id, mode } = parent as Reading;
      const value = id * ctx.multiplier;
      const error = new Error(`reading ${id} failed`);
      if (mode === 'throw') throw error;
      if (mode === 'reject') return Promise.reject(error);
      return mode === 'async' ? Promise.resolve(value) : value;
    };
    const args = {
      operationName: 'Watch', rootValue: root, contextValue: context, variableValues: variables,
      subscribeFieldResolver: setup,
      fieldResolver(parent: unknown, fieldArgs: unknown, ctx: typeof context, info: { fieldName: string }) {
        return info.fieldName === 'value' ? resolveValue(parent, fieldArgs, ctx)
          : (parent as Record<string, unknown>)[info.fieldName];
      },
    };
    const open = () => implementation === 'native'
      ? subscribe({
        schema: nativeSchema, document: nativeDocument, operationName: 'Watch', root, context, variables,
        subscribeResolvers: { 'Subscription.updates': setup },
        resolvers: { 'Reading.value': resolveValue },
      })
      : implementation === 'shim'
        ? shim.subscribe({ ...args, schema: shimSchema, document: shimDocument })
        : stock.subscribe({ ...args, schema: stockSchema, document: stockDocument });

    // @ref LLP 0009#subscription-source-failures
    const iteratorThrows = ending === 'iterator-throw' && implementation === 'stock';
    const result = iteratorThrows
      ? await assert.rejects(async () => open(), error => error === sourceFailure, label)
      : await open();
    assert.equal(setups.length, 1, label);
    assert.equal(setups[0].parent, root, label);
    assert.equal(setups[0].channel, variables.channel ?? 19, label);
    assert.equal(setups[0].context, context, label);
    assert.equal(pulls, 0, label);
    assert.equal(reads, 0, label);
    assert.equal(cleanupCalls, 0, label);
    if (iteratorThrows) {
      assert.equal(opened, true, label);
      continue;
    }

    assert.ok(result, label);
    if (ending === 'setup-throw' || ending === 'setup-reject' || ending === 'invalid-source'
        || ending === 'iterator-throw') {
      assert.ok(!('next' in result), label);
      assert.equal(Object.hasOwn(result, 'data'), false, label);
      assert.equal(result.errors?.length, 1, label);
      if (ending !== 'invalid-source') assert.equal(result.errors[0].message, sourceFailure.message, label);
      assert.deepEqual(result.errors[0].path, ['feed'], label);
      assert.equal(opened, ending === 'iterator-throw', label);
      continue;
    }

    assert.ok('next' in result, label);
    const deliver = ending === 'return' ? 1 : count;
    const events: Payload[] = [];
    for (let index = 0; index < deliver; index++) {
      const step: IteratorResult<Payload, unknown> = await result.next();
      assert.ok(step.done === false, `${label}, event ${index}`);
      events.push(step.value);
      assert.equal(pulls, index + 1, label);
    }
    if (ending === 'return') {
      assert.equal((await result.return?.())?.done, true, label);
      if (implementation === 'stock') assert.ok(cleanupCalls > 0, label);
      else assert.equal(cleanupCalls, 1, label);
    } else if (ending === 'next-throw' || ending === 'next-reject' || cleanupRejects) {
      await assert.rejects(() => result.next(), error => error === sourceFailure, label);
      assert.equal(cleanupCalls, implementation === 'stock' ? 0 : 1, label);
    } else {
      assert.equal((await result.next()).done, true, label);
      assert.equal(cleanupCalls, 0, label);
    }
    assert.equal((await result.next()).done, true, label);
    assert.equal(pulls, ending === 'return' ? deliver : deliver + 1, label);
    assert.equal(opened, true, label);
    assert.equal(reads, deliver * 2, label);
    for (const [index, payload] of events.entries()) {
      assert.deepEqual(view(payload), expectedEvents[index], `${label}, event ${index}`);
    }
  }
}

const fixedSeed = 0x5e918a;
test.each(endings)(`fixed subscription %s with seed ${fixedSeed}`, ending => exercise(fixedSeed, ending));

test.each(differentialSeeds(64))('subscription with seed %i', seed => {
  return exercise(seed, endings[(seed >>> 17) % endings.length]);
});
