// @ref LLP 0004#model-derived-schedules
// @ref LLP 0010#execution-and-validation-decisions
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { vi } from 'vitest';
import { ExecutionDeadline, operationDeadline } from '@gqqql/execution/internal';
import { createGraphQL } from '@gqqql/runtime';
import { deferredPromise } from '../helpers/deferred';

const flushWindowMs = 50;
const units = ['parent', 'sibling', 'child', 'stream'];
const plain = value => JSON.parse(JSON.stringify(value));

export const incrementalPublish = {
  states: [
    'inlinedInitialFail',
    'capOverflowInline',
    'capOverflowLimitErr',
    'slotReusedForStream',
    'coalesced',
    'failureContained',
    'deadlineFoldedStaged',
    'deadlineCompleted',
    'published',
  ],
  run(_, plan, delays, observe) {
    const api = createGraphQL({ features: { incrementalDelivery: true } });
    return runIncrementalPublish(api, plan, delays, observe);
  },
};

const ready = state => state === 'settledOk' || state === 'settledFail';

export function incrementalPublishChoices({ value, out }) {
  const { parentState, siblingState, childState, streamState } = value;
  const only = test => out.filter(edge => test(edge.action));
  if (value.phase === 'done') return [];
  if (value.phase === 'init' || value.deadline) return out;

  const publishes = only(action => action.startsWith('Publish'));
  const reading = parentState !== 'published' && parentState !== 'failed' &&
    siblingState !== 'published' && siblingState !== 'failed';
  if (reading) {
    const failed = parentState === 'settledFail' || siblingState === 'settledFail';
    const settled = parentState !== 'pending' && siblingState !== 'pending';
    if (failed || settled) return publishes;
    return only(action => siblingState !== 'settledOk' || action !== 'SettleParent("timeout")');
  }
  if (ready(siblingState)) return publishes;
  if (ready(childState) || streamState === 'buffered') {
    if (value.streamBounded) return publishes;
    return only(action => !action.startsWith('SettleSibling('));
  }
  return out;
}

export function incrementalPublishPlan(path) {
  const { cap, streamBounded } = path[0].to.value;
  const steps = path.map(({ action, from, to }) => {
    const before = from.value;
    const after = to.value;
    if (!action.startsWith('Publish') && action !== 'CompleteTimedOut') return { action };
    const added = key => units.filter(
      unit => after[key].elements.includes(unit) && !before[key].elements.includes(unit),
    );
    return {
      action,
      payload: {
        pending: added('announced'),
        completed: units.filter(
          unit => before.pending.elements.includes(unit) && !after.pending.elements.includes(unit),
        ),
        delivered: added('delivered'),
        hasNext: after.phase !== 'done',
        streamRunning: after.streamState === 'pending',
        expired: action === 'CompleteTimedOut'
          ? units.filter(unit => ['pending', 'settledTimeout'].includes(before[unit + 'State']))
          : [],
        folded: units.filter(unit => after[unit + 'State'] === 'folded'),
      },
    };
  });
  const end = path.at(-1).to.value;
  return { cap, streamBounded, childState: end.childState, streamState: end.streamState, steps };
}

const typeDefs = `
  type Query { box: Box }
  type Box { a: String! slow: String sub: Sub req: String! }
  type Sub { items: [Item] childObj: ChildObj! }
  type ChildObj { c: String! }
  type Item { v: String! }
`;

const query = `{
  box {
    ... @defer(label: "parent") {
      a
      slow
      sub {
        items @stream(initialCount: 0, label: "stream") { v }
        childObj { ... @defer(label: "child") { c } }
      }
    }
    ... @defer(label: "sibling") { req }
  }
}`;

export async function runIncrementalPublish(api, plan, delays, observe) {
  const { cap, streamBounded, childState, streamState, steps } = plan;
  const schema = api.schemaFromSDL(typeDefs);
  const gates = {
    a: deferredPromise(),
    slow: deferredPromise(),
    sub: deferredPromise(),
    sibling: deferredPromise(),
    child: deferredPromise(),
    item: deferredPromise(),
  };
  const inlineFailure = steps[0].action === 'FinishInitial(TRUE)';
  let opened = 0;
  let closed = 0;
  let childCalls = 0;
  const makeItems = () => {
    if (streamBounded) return [{ v: () => gates.item.promise }];
    opened++;
    let pulls = 0;
    let open = true;
    const close = () => {
      if (open) closed++;
      open = false;
    };
    return {
      [Symbol.asyncIterator]: () => ({
        async next() {
          if (pulls++ === 0) return { done: false, value: { v: await gates.item.promise } };
          close();
          return { done: true, value: undefined };
        },
        async return() {
          close();
          return { done: true, value: undefined };
        },
      }),
    };
  };

  const deadline = new ExecutionDeadline(undefined, Infinity);
  void deadline.signal;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let output;
  try {
    if (childState === 'inlined') gates.child.resolve('c-ok');
    if (streamState === 'inlined') gates.item.resolve('item-0');
    output = await api.executeIncrementally(
      {
        schema,
        document: api.parse(query),
        root: { box: {} },
        plainResolvers: {
          'Box.a': () => gates.a.promise,
          'Box.slow': () => gates.slow.promise,
          'Box.sub': () => gates.sub.promise,
          'Box.req': () => {
            if (cap === 1) return inlineFailure ? null : 'req-ok';
            return gates.sibling.promise;
          },
          'Sub.items': makeItems,
          'Sub.childObj': () => ({}),
          'ChildObj.c': () => {
            childCalls++;
            return gates.child.promise;
          },
        },
        [operationDeadline]: deadline,
      },
      { maxPending: cap, flushWindowMs },
    );

    if (inlineFailure) {
      assert.equal(Symbol.asyncIterator in output, false);
      assert.equal(output.data?.box, null);
      assert.deepEqual(output.errors?.map(error => error.path), [['box', 'req']]);
      observe('inlinedInitialFail', true);
      return;
    }

    assert.ok(Symbol.asyncIterator in output, 'Expected an incremental stream');
    const initial = (await output.next()).value;
    const active = new Map();
    const announce = payload => {
      for (const entry of payload.pending ?? []) {
        assert.equal(active.has(entry.id), false, 'Duplicate pending ID ' + entry.id);
        active.set(entry.id, entry.label);
      }
      assert.ok(active.size <= cap, 'Pending IDs exceed maxPending');
      return (payload.pending ?? []).map(entry => entry.label).toSorted();
    };
    assert.deepEqual(announce(initial), cap === 1 ? ['parent'] : ['parent', 'sibling']);
    assert.deepEqual(plain(initial.data), { box: cap === 1 ? { req: 'req-ok' } : {} });
    assert.equal(initial.hasNext, true);

    let read = output.next();
    await turn();

    for (const { action, payload } of steps.slice(1)) {
      if (delays.shift()) await turn();
      if (action === 'SettleParent("fail")') {
        gates.a.resolve(null);
        gates.slow.resolve('slow-ok');
        gates.sub.resolve({});
      } else if (action === 'SettleParent("ok")') {
        gates.a.resolve('a-ok');
        gates.slow.resolve('slow-ok');
        gates.sub.resolve({});
      } else if (action === 'SettleParent("timeout")') {
        gates.a.resolve('a-ok');
        gates.sub.resolve({});
        await turn();
        deadline.expire();
      } else if (action.startsWith('SettleSibling(')) {
        gates.sibling.resolve(action.includes('ok') ? 'req-ok' : null);
      } else if (action.startsWith('SettleChild(')) {
        gates.child.resolve(action.includes('ok') ? 'c-ok' : null);
      } else if (action === 'BufferStream') {
        gates.item.resolve('item-0');
      } else if (action === 'DeadlineExpire') {
        deadline.expire();
      } else {
        assert.ok(payload, 'Unknown action ' + action);
        read ??= output.next();
        await turn();
        vi.advanceTimersByTime(flushWindowMs);
        const step = await read;
        read = undefined;
        assert.equal(step.done, false);
        checkPayload(step.value, payload, action === 'CompleteTimedOut');
      }
      await turn();
    }

    assert.equal(active.size, 0);
    assert.equal((await output.next()).done, true);
    assert.equal(closed, opened, 'Nested stream cursors must close');
    assert.ok(childCalls <= 1, 'The nested resolver runs at most once');

    function checkPayload(frame, expected, timedOut) {
      const label = entry => active.get(entry.id);
      const errors = [
        ...(frame.incremental ?? []),
        ...(frame.completed ?? []),
      ].flatMap(entry => entry.errors ?? []);
      const partial = expected.expired.includes('stream')
        ? (frame.incremental ?? []).filter(entry => label(entry) === 'stream')
        : [];
      for (const entry of partial) assert.deepEqual(plain(entry.items), [null]);
      const failed = expected.completed.filter(
        unit => !expected.delivered.includes(unit) && !(unit === 'stream' && partial.length),
      );
      assert.deepEqual((frame.completed ?? []).map(label).toSorted(), expected.completed.toSorted());
      assert.deepEqual(
        frame.completed.filter(entry => entry.errors).map(label).toSorted(),
        failed.toSorted(),
        'Only failed units complete with errors',
      );
      assert.deepEqual(
        (frame.incremental ?? []).filter(entry => !partial.includes(entry)).map(label).toSorted(),
        expected.delivered.toSorted(),
        'Every settled unit is delivered',
      );
      assert.equal(
        errors.some(error => error.extensions?.code === 'OPERATION_TIMEOUT'),
        expected.expired.length + expected.folded.length > 0,
        'Only unsettled units time out',
      );
      assert.equal(frame.hasNext, expected.hasNext);
      const patch = unit =>
        plain(frame.incremental.find(entry => label(entry) === unit));
      if (expected.delivered.includes('sibling'))
        assert.deepEqual(patch('sibling').data, { req: 'req-ok' });
      if (expected.delivered.includes('child'))
        assert.deepEqual(patch('child').data, { c: 'c-ok' });
      if (expected.delivered.includes('stream'))
        assert.deepEqual(patch('stream').items, [{ v: 'item-0' }]);
      if (expected.delivered.includes('parent')) {
        const { data } = patch('parent');
        assert.equal(data.a, 'a-ok');
        if (childState === 'inlined' && data.sub) {
          assert.deepEqual(data.sub.childObj, { c: 'c-ok' });
          observe('capOverflowInline', { cap, streamBounded });
        }
        if (streamState === 'inlined') assert.deepEqual(data.sub.items, [{ v: 'item-0' }]);
        if (streamState === 'limitErr') {
          assert.ok(errors.some(error => error.extensions?.code === 'OPERATION_LIMIT_EXCEEDED'));
          observe('capOverflowLimitErr', { cap });
        }
      }

      for (const entry of frame.completed) active.delete(entry.id);
      assert.deepEqual(announce(frame), expected.pending.toSorted());
      if (expected.streamRunning && !streamBounded)
        assert.equal(closed, 0, 'A running stream keeps its cursor open');

      if (timedOut) {
        if (expected.folded.includes('child'))
          assert.ok(errors.some(error => error.path?.join('.') === 'box.sub.childObj.c'));
        if (expected.folded.includes('stream'))
          assert.ok(errors.some(error => error.path?.join('.') === 'box.sub.items.0'));
        observe(expected.folded.length ? 'deadlineFoldedStaged' : 'deadlineCompleted', expected);
      } else if (failed.length && (expected.delivered.length || expected.hasNext)) {
        observe('failureContained', expected);
      } else if (expected.completed.length > 1) {
        observe('coalesced', expected);
      } else if (cap === 2 && expected.pending.includes('stream')) {
        observe('slotReusedForStream', expected);
      } else {
        observe('published', expected);
      }
    }
  } finally {
    gates.sub.resolve({});
    for (const gate of Object.values(gates)) gate.resolve('late');
    deadline.stop();
    await output?.return?.();
    vi.useRealTimers();
    await turn();
  }
}
