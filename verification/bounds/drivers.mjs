// @ref LLP 0004#model-derived-schedules
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { asyncCursor } from './cursor-schedules.mjs';
import { batchSignals } from './batch-signal-schedules.mjs';
import { deliveryDeadline } from './deadline-schedules.mjs';
import { engineWaveBatch } from './engine-wave-schedules.mjs';
import { incrementalLifecycle } from './incremental-lifecycle-schedules.mjs';
import { incrementalPublish } from './incremental-publish-schedules.mjs';
import { registration } from './registration-schedules.mjs';
import { beforeNextTurn } from './schedule-helpers.mjs';
import { streamBatch, streamStates } from './stream-schedules.mjs';
import { deferredPromise } from '../helpers/deferred';

export const drivers = {
  StreamRequired: {
    run: streamBatch,
    states: [...streamStates, 'failure'],
  },
  StreamNullable: { run: streamBatch, states: streamStates },
  AsyncCursor: asyncCursor,
  Registration: registration,
  SubscriptionOverlap: {
    run: readEvents,
    states: [
      'pulls',
      'open',
      'drained',
      'accepted',
      'buffered',
      'unsubscribe',
      'closed',
      'cancelled',
      'delivered',
      'late',
    ],
  },
  HttpBatch: {
    run: runBatch,
    states: ['first worker', 'release', 'disconnect', 'disconnected', 'completed'],
  },
  BatchSignals: batchSignals,
  DeliveryDeadline: deliveryDeadline,
  IncrementalLifecycle: incrementalLifecycle,
  IncrementalPublish: incrementalPublish,
  EngineWaveBatch: engineWaveBatch,
};

// @ref LLP 0009#subscription-source-failures
export async function readEvents({ api, schema }, { steps, expected }, delays, observe) {
  const inputs = [deferredPromise(), deferredPromise()];
  const events = [deferredPromise(), deferredPromise()];
  const signals = [];
  let pulls = 0;
  let closed = 0;
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return inputs[pulls++].promise;
    },
    async return() {
      closed++;
      return { done: true };
    },
  };
  const stream = await beforeNextTurn(
    api.subscribe({
      schema,
      document: api.parse('subscription{one}'),
      subscribeResolvers: { 'Subscription.one': () => source },
      resolvers: {
        'Subscription.one': (id, _args, _context, { signal }) => {
          signals.push({ id, signal });
          return events[id - 1].promise;
        },
      },
    }),
    'Subscription setup stalled',
  );
  const results = [];
  const delivered = expected.map((value, read) => ({ read, value }));
  let complete = false;
  try {
    const reads = inputs.map(async (_, i) => {
      const item = await stream.next();
      results.push(item.done ? { read: i, done: true } : { read: i, value: item.value?.data?.one });
      // NOTE(@kitten): Only the reader continuation can stop between buffered deliveries.
      if (i + 1 === expected.length) return stream.return();
    });
    const work = Promise.allSettled(reads);
    await turn();
    observe('pulls', pulls);
    assert.equal(pulls, 1);
    assert.deepEqual(results, []);
    const started = [];
    let stopped = false;
    let count = 0;
    for (const [i, step] of steps.entries()) {
      if (delays[i]) await turn();
      if (!stopped && !(step.cancel && expected.length)) {
        observe('open', { closed, aborted: signals.map(entry => entry.signal.aborted) });
        assert.equal(closed, 0);
        assert.ok(signals.every(entry => !entry.signal.aborted));
      }
      if (step.cancel) {
        observe('unsubscribe', results.slice());
        if (!expected.length) await beforeNextTurn(stream.return(), 'Unsubscribe still pending');
        const outcomes = await beforeNextTurn(work, 'Reads still pending after unsubscribe');
        for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
        stopped = true;
        observe('closed', closed);
        assert.equal(closed, 1);
        const cancelled = signals.filter(entry => entry.signal.aborted).map(entry => entry.id);
        observe('cancelled', cancelled);
        assert.deepEqual(cancelled, step.cancel);
        for (let read = expected.length; read < reads.length; read++)
          delivered.push({ read, done: true });
      } else {
        if (step.accept) {
          inputs[step.accept - 1].resolve({ done: false, value: step.accept });
          if (!stopped) started.push(step.accept);
        } else events[step.release - 1].resolve(step.release * 10);
        await turn();
      }
      if (step.delivered === expected.length) continue;
      const ids = signals.map(entry => entry.id);
      if (stopped && !step.cancel) observe('late', { pulls, ids, closed });
      else if (step.accept) observe('accepted', { pulls, ids, closed });
      assert.equal(pulls, Math.min(started.length + 1, inputs.length));
      assert.deepEqual(ids, started);
      if (stopped) assert.equal(closed, 1);
      if (step.delivered) count = step.delivered;
      observe(!stopped && step.release === 2 && !count ? 'buffered' : 'delivered', results.slice());
      assert.deepEqual(results, stopped ? delivered : delivered.slice(0, count));
    }
    assert.equal(stopped, true);
    observe('drained', results.slice());
    assert.equal((await beforeNextTurn(stream.next(), 'Closed read stalled')).done, true);
    assert.equal(pulls, Math.min(started.length + 1, inputs.length));
    complete = true;
  } finally {
    for (const gate of inputs) gate.resolve({ done: true });
    for (const [i, gate] of events.entries()) gate.resolve((i + 1) * 10);
    if (!complete) {
      // NOTE(@kitten): Preserve the original failure if cleanup also stalls.
      const cleanup = Promise.resolve().then(() => stream.return());
      await beforeNextTurn(cleanup, 'Stream cleanup still pending').catch(() => {});
    }
    await turn();
  }
  assert.equal(closed, 1);
}

// @ref LLP 0016#http-batching
async function runBatch({ api, schema }, plan, delays, observe) {
  const gates = Array.from({ length: plan.size }, () => deferredPromise());
  const controller = new AbortController();
  const starts = [];
  const signals = [];
  const settled = [];
  const runner = api.createRunner({
    schema,
    batching: { maxOperations: plan.size, maxConcurrency: plan.limit },
    createContext: ({ batchIndex, signal }) => ({ batchIndex, signal }),
    plainResolvers: {
      'Mutation.one': async (_, args, { batchIndex, signal }) => {
        starts.push(batchIndex + 1);
        signals[batchIndex] = signal;
        await gates[batchIndex].promise;
        settled.push({ starts: starts.length, released: batchIndex + 1 });
        return batchIndex + 1;
      },
    },
  });
  let outcome;
  const body = gates.map(() => ({ query: 'mutation{one}' }));
  // NOTE(@kitten): Queue this observation before the runner schedules its own yield.
  const firstTurn = turn();
  for (const { released } of plan.steps.slice(0, plan.early)) gates[released - 1].resolve();
  const work = runner.run(body, { signal: controller.signal }).then(
    rows => {
      outcome = { rows };
    },
    error => {
      outcome = { error };
    },
  );
  try {
    await firstTurn;
    observe('first worker', {
      starts: starts.slice(),
      settled: settled.slice(),
      finished: !!outcome,
    });
    assert.deepEqual(settled, plan.steps.slice(0, plan.early));
    assert.equal(starts.length, Math.min(plan.early + 1, plan.size));
    assert.equal(!!outcome, plan.early === plan.size);
    if (plan.yielded) await turn();
    for (const [i, { starts: count, released }] of plan.steps.slice(plan.early).entries()) {
      if (delays[i]) await turn();
      observe('release', { starts: [...starts], released });
      assert.equal(outcome, undefined);
      assert.equal(starts.length, count);
      assert.equal(signals[released - 1]?.aborted, false);
      gates[released - 1].resolve();
      await turn();
    }
    assert.deepEqual(settled, plan.steps);
    if (plan.stoppedAt) {
      const active = starts.filter(n => !settled.some(step => step.released === n));
      observe('disconnect', { starts: starts.slice(), active });
      assert.deepEqual(active, plan.active);
      assert.equal(outcome, undefined);
      assert.equal(starts.length, plan.stoppedAt - 1);
      for (const n of plan.active) assert.equal(signals[n - 1]?.aborted, false);
      controller.abort('disconnected');
      for (const n of plan.active) assert.equal(signals[n - 1].aborted, true);
      await turn();
    }
    assert.ok(outcome, 'Batch still pending');
    await work;
  } finally {
    for (const gate of gates) gate.resolve();
    await turn();
  }
  const count = plan.stoppedAt ? plan.stoppedAt - 1 : plan.size;
  assert.deepEqual(
    starts,
    Array.from({ length: count }, (_, i) => i + 1),
  );
  if (plan.stoppedAt) {
    observe('disconnected', starts);
    assert.equal(outcome.error, 'disconnected');
  } else {
    observe('completed', starts);
    if ('error' in outcome) throw outcome.error;
    assert.deepEqual(
      outcome.rows.map(row => row.result.data.one),
      plan.expected,
    );
  }
}
