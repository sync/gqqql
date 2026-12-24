// @ref LLP 0009#subscription-source-failures
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import fc from 'fast-check';
import { deferredPromise } from '../helpers/deferred';
import { byNextTurn, closeQuietly, pending } from './execution-turn.mjs';

export function subscriptionProperties({ api, schema, property }) {
  const document = api.parse('subscription{one}');
  property({
    name: 'subscription overlapping reads',
    states: ['pulls', 'later event first', 'delivered'],
    arbitrary: fc.uniqueArray(fc.integer({ min: 0, max: 7 }), { minLength: 2, maxLength: 8 }),
    examples: [
      [0, 1],
      [1, 0],
    ],
    predicate: async (order, observe) => {
      const ids = order.toSorted((a, b) => a - b);
      const events = new Map(ids.map(id => [id, deferredPromise()]));
      let pulls = 0;
      let active = 0;
      let peak = 0;
      const source = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          const id = ids[pulls++];
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          active--;
          return { done: false, value: { one: events.get(id).promise } };
        },
      };
      const output = await api.subscribe({
        schema,
        document,
        subscribeResolvers: { 'Subscription.one': () => source },
      });
      const delivered = [];
      const reads = ids.map(id =>
        output.next().then(
          item => delivered.push([id, item.value?.data?.one]),
          reason => delivered.push([id, { reason }]),
        ),
      );
      try {
        await turn();
        observe('pulls', { pulls, peak });
        assert.equal(peak, 1);
        let firstPending = true;
        for (const id of order) {
          if (id === ids[0]) firstPending = false;
          events.get(id).resolve(id);
          await turn();
          if (firstPending) {
            observe('later event first', id);
            assert.equal(delivered.length, 0);
          }
        }
        await Promise.all(reads);
        observe('delivered', delivered);
        assert.equal(peak, 1);
        assert.equal(pulls, ids.length);
        assert.deepEqual(
          delivered,
          ids.map(id => [id, id]),
        );
      } finally {
        for (const [id, event] of events) event.resolve(id);
        await output.return();
      }
    },
  });

  property({
    name: 'subscription terminal reads',
    states: ['events', 'exhausted', 'returned', 'failed', 'closed', 'late reads', 'cleanup'],
    arbitrary: fc.tuple(
      fc.constantFrom('exhausted', 'returned', 'failed'),
      fc.integer({ min: 0, max: 6 }),
      fc.integer({ min: 1, max: 5 }),
    ),
    examples: [
      ['exhausted', 0, 1],
      ['exhausted', 2, 2],
      ['returned', 1, 2],
      ['failed', 1, 3],
    ],
    async predicate([stop, count, width], observe) {
      const cause = new Error('source failed');
      let pulls = 0;
      let closed = 0;
      const source = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (++pulls <= count) return { done: false, value: { one: pulls } };
          if (stop === 'failed') throw cause;
          return { done: true };
        },
        async return() {
          closed++;
          if (stop === 'failed') throw new Error('cleanup failed');
          return { done: true };
        },
      };
      const output = await api.subscribe({
        schema,
        document,
        subscribeResolvers: { 'Subscription.one': () => source },
      });
      const done = { done: true, value: undefined };
      try {
        const events = await byNextTurn(
          Promise.all(Array.from({ length: count }, () => output.next())),
        );
        observe(
          'events',
          events === pending ? 'pending' : events.map(event => event?.value?.data?.one),
        );
        assert.notEqual(events, pending);
        assert.deepEqual(
          events.map(event => [event.done, event.value?.data?.one, event.value?.errors]),
          Array.from({ length: count }, (_, i) => [false, i + 1, undefined]),
        );
        assert.equal(pulls, count);
        observe(stop, pulls);
        if (stop === 'failed')
          await assert.rejects(byNextTurn(output.next()), error => error === cause);
        else
          assert.deepEqual(
            await byNextTurn(stop === 'returned' ? output.return() : output.next()),
            done,
          );
        observe('closed', { pulls, closed });
        assert.equal(closed, Number(stop !== 'exhausted'));
        assert.equal(pulls, count + Number(stop !== 'returned'));
        const late = Array.from({ length: width }, () => output.next());
        observe(
          'late reads',
          late.map(read => typeof read?.then),
        );
        assert.ok(late.every(read => typeof read?.then === 'function'));
        assert.deepEqual(await byNextTurn(Promise.all(late)), Array(width).fill(done));
        if (stop === 'failed') {
          await assert.rejects(byNextTurn(output.return()), /^Error: cleanup failed$/);
        } else assert.deepEqual(await byNextTurn(output.return()), done);
        observe('cleanup', { pulls, closed });
        assert.equal(closed, Number(stop !== 'exhausted'));
        assert.equal(pulls, count + Number(stop !== 'returned'));
      } finally {
        await closeQuietly(output);
      }
    },
  });

  property({
    name: 'subscription active cleanup',
    states: ['started', 'cancelled', 'reads', 'released'],
    arbitrary: fc.tuple(fc.integer({ min: 1, max: 8 }), fc.boolean()),
    axes: ([count, abort]) => ({
      count: count === 1 ? '1' : count <= 3 ? 'small' : 'wide',
      abort,
    }),
    examples: [
      [1, false],
      [2, true],
      [3, false],
      [4, true],
    ],
    async predicate([count, abort], observe) {
      const controller = new AbortController();
      const gate = deferredPromise();
      const signals = [];
      let pulls = 0;
      let closed = 0;
      const source = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          return { done: false, value: { id: pulls++ } };
        },
        async return() {
          closed++;
          return { done: true };
        },
      };
      const output = await api.subscribe({
        schema,
        document,
        signal: controller.signal,
        subscribeResolvers: { 'Subscription.one': () => source },
        resolvers: {
          'Subscription.one': (event, _, __, field) => {
            signals.push([event.id, field.signal]);
            return gate.promise;
          },
        },
      });
      const reads = Promise.all(Array.from({ length: count }, () => output.next()));
      try {
        const first = await byNextTurn(reads);
        const started = signals.map(([id, signal]) => [id, signal.aborted]);
        observe('started', started);
        assert.equal(first, pending);
        assert.deepEqual(
          started,
          Array.from({ length: count }, (_, id) => [id, false]),
        );
        if (abort) controller.abort('stop');
        else assert.equal((await byNextTurn(output.return()))?.done, true);
        const stopped = signals.map(([, signal]) => signal.aborted);
        observe('cancelled', stopped);
        assert.deepEqual(stopped, Array(count).fill(true));
        const results = await byNextTurn(reads);
        observe('reads', results !== pending);
        assert.deepEqual(results, Array(count).fill({ done: true, value: undefined }));
        gate.resolve(1);
        await turn();
        observe('released', { pulls, closed });
        assert.equal(pulls, count);
        assert.equal(closed, 1);
      } finally {
        controller.abort();
        gate.resolve(1);
      }
    },
  });
}
