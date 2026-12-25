// @ref LLP 0004#model-derived-schedules
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { test } from 'vitest';
import { createGraphQL } from '@gqqql/runtime';
import { runCursor } from '../bounds/cursor-schedules.mjs';
import { checks } from '../bounds/cases.mjs';
import { checkProjection, coverage } from '../harness/graphs.mjs';
import { drivers, readEvents } from '../bounds/drivers.mjs';
import { checkProperty } from '../harness/property.mjs';

const models = checks.filter(spec => spec.model);

test('the projection rejects gaps, disconnected paths and duplicates', () => {
  for (const { model } of models) {
    const [first, ...rest] = model.plans;
    const check = plans => checkProjection({ ...model, plans });
    assert.throws(() => check([]), /missing plans/);
    assert.throws(() => check([first, first, ...rest]), /duplicate plan/);
    assert.throws(
      () => check([{ path: first.path.slice(1) }, ...rest]),
      /unexpected or duplicate plan/,
    );
    assert.throws(
      () => check([{ path: [first.path[0], ...first.path.slice(2)] }, ...rest]),
      /unexpected or duplicate plan/,
    );
  }
});

test('mandatory paths and seeded walks follow the checked graph from an initial state', () => {
  assert.deepEqual(models.map(spec => spec.model.name).sort(), [
    'AsyncCursor',
    'BatchSignals',
    'DeliveryDeadline',
    'EngineWaveBatch',
    'HttpBatch',
    'IncrementalLifecycle',
    'IncrementalPublish',
    'Registration',
    'StreamNullable',
    'StreamRequired',
    'SubscriptionOverlap',
  ]);
  for (const { model, examples, arbitrary } of models) {
    const paths = examples.map(({ plan }) => plan.path);
    for (const input of examples) assert.ok(arbitrary.canShrinkWithoutContext(input));
    const draws = fc.sample(arbitrary, { seed: 20604, numRuns: 64 });
    assert.ok(new Set(draws.map(({ plan }) => plan.path.join())).size > 1);
    for (const { plan } of draws) assert.ok(model.plans.includes(plan));
    const partial = coverage(model, paths.slice(0, 1));
    assert.ok(partial.missing.some(edge => edge.reason === 'unvisited'));
    const full = coverage(model, paths);
    assert.equal(full.edges, full.eligible);
    assert.equal(full.edges + full.missing.length, model.edges.length);
    assert.ok(full.missing.some(edge => edge.reason === 'outside driver'));
  }
});

test('model projections retain close between deliveries and disconnect after release', () => {
  const plans = name => models.find(spec => spec.model.name === name).model.plans;
  const reads = plans('SubscriptionOverlap');
  assert.ok(reads.length >= 6);
  assert.ok(
    reads.some(
      p =>
        p.steps
          .filter(s => s.release)
          .map(s => s.release)
          .join() === '2,1' && p.expected.join() === '10',
    ),
  );
  const batches = plans('HttpBatch');
  assert.ok(batches.filter(p => p.stoppedAt && p.steps.length).length >= 17);
  assert.ok(batches.some(p => p.expected && p.steps[0].released === 3));
});

test('seeded model failures shrink to runnable plans and replay exactly', async () => {
  for (const spec of models) {
    const visited = [];
    const failing = {
      ...spec,
      examples: [],
      predicate({ plan }) {
        visited.push(plan);
        assert.fail('test fault');
      },
    };
    const { witness } = await checkProperty(failing, 20604);
    assert.match(witness.path, /:/);
    for (const plan of visited) assert.ok(spec.model.plans.includes(plan));
    const repeated = await checkProperty(failing, 20604, witness);
    assert.deepEqual(repeated.witness, witness);
  }
});

test('dropping the serial completion leaves its graph edges eligible and unvisited', () => {
  const { model } = models.find(spec => spec.model.name === 'HttpBatch');
  const plans = model.plans.filter(p => p.limit !== 1 || !p.expected);
  const reduced = { ...model, plans };
  assert.throws(() => checkProjection(reduced), /missing plans/);
  const report = coverage(
    reduced,
    plans.map(p => p.path),
  );
  assert.equal(report.eligible - report.edges, 9);
  assert.equal(report.missing.filter(e => e.reason === 'unvisited').length, 9);
});

test('a stalled close yields a replayable failure even if teardown throws', async () => {
  const model = models.find(spec => spec.model.name === 'SubscriptionOverlap');
  const example = model.examples.find(input => input.plan.steps[0].cancel);
  const api = {
    parse: text => text,
    subscribe({ subscribeResolvers }) {
      const source = subscribeResolvers['Subscription.one']();
      let calls = 0;
      let pulling = false;
      return {
        async next() {
          if (!pulling) {
            pulling = true;
            await source.next();
          }
          return new Promise(() => {});
        },
        return() {
          if (++calls > 1) throw new Error('cleanup failed');
          return new Promise(() => {});
        },
      };
    },
  };
  const spec = {
    ...model,
    examples: [example],
    draws: 0,
    predicate: ({ plan, delays }, observe) => readEvents({ api }, plan, delays, observe),
  };
  const { witness, error } = await checkProperty(spec, 20604);
  assert.match(error.message, /Unsubscribe still pending/);
  assert.deepEqual((await checkProperty(spec, 20604, witness)).witness, witness);
});

test('mandatory paths can shrink without generator context', async () => {
  for (const spec of models) {
    const ordered = spec.examples.toSorted((a, b) => a.plan.path.length - b.plan.path.length);
    const examples = ordered.toReversed();
    const failing = { ...spec, examples, draws: 0, predicate: () => assert.fail('test fault') };
    const { witness } = await checkProperty(failing, 20604);
    assert.match(witness.path, /^0:/);
    assert.deepEqual(JSON.parse(witness.input).plan.path, ordered[0].plan.path);
    assert.deepEqual((await checkProperty(failing, 20604, witness)).witness, witness);
  }
});

test('stream plans retain every loader null position and nullable combination', () => {
  const plans = name => models.find(spec => spec.model.name === name).model.plans;
  const failures = plans('StreamRequired')
    .filter(p => p.nulls)
    .map(p => p.terminalErrorAt)
    .sort();
  assert.deepEqual(failures, [0, 1, 2, 3]);
  const nullable = plans('StreamNullable').filter(p => p.nulls);
  assert.equal(new Set(nullable.map(p => p.nulls.join())).size, 8);
  assert.ok(nullable.every(p => p.emittedPrefix === 3 && p.terminalErrorAt === 0));
});

test('closing with an event and a pull blocked drains either one first', () => {
  const { model } = models.find(spec => spec.model.name === 'SubscriptionOverlap');
  const blocked = model.plans.filter(p => p.steps[1]?.cancel?.includes(1));
  assert.deepEqual(
    new Set(blocked.map(p => p.steps.slice(2))),
    new Set([
      [{ accept: 2 }, { release: 1 }],
      [{ release: 1 }, { accept: 2 }],
    ]),
  );
  const plans = model.plans.filter(p => !blocked.includes(p));
  const projected = plans.map(plan => plan.path);
  const reduced = { ...model, plans, projected, minPaths: 1, minEdges: 1 };
  assert.throws(() => checkProjection(reduced), /missing transitions/);
  const partial = coverage(reduced, projected);
  const full = coverage(model, model.projected);
  assert.deepEqual(
    partial.missing.filter(edge => edge.reason === 'outside driver'),
    full.missing,
  );
  const gaps = partial.missing.filter(edge => edge.reason === 'unvisited');
  assert.ok(gaps.some(edge => edge.action === 'unsubscribe'));
  assert.ok(gaps.some(edge => edge.action === 'accept(2)'));
  assert.ok(
    partial.missingPairs.some(([a, b]) => a.action === 'unsubscribe' && b.action === 'Next'),
  );
});

test('the first batch worker may refill, disconnect or finish before yielding', () => {
  const { model } = models.find(spec => spec.model.name === 'HttpBatch');
  for (const limit of [2, 3]) {
    const plans = model.plans.filter(p => p.limit === limit);
    const early = plans.filter(p => !p.yielded);
    assert.ok(early.some(p => p.early === p.size && p.expected));
    assert.deepEqual(
      early
        .filter(p => p.stoppedAt)
        .map(p => p.early)
        .sort(),
      [0, 1, 2],
    );
    assert.ok(plans.some(p => p.early === 1 && p.yielded && p.steps[1]?.released === 3));
  }
});

test('shrinking a mandatory batch failure preserves the failing API observation', async () => {
  const batch = models.find(spec => spec.model.name === 'HttpBatch');
  const longest = batch.examples.find(({ plan }) => plan.expected && plan.yielded);
  const seen = new Set();
  const spec = {
    ...batch,
    examples: [longest],
    draws: 0,
    async predicate(input, observe) {
      await batch.predicate(input, (name, value) => {
        observe(name, value);
        if (name === 'release' || name === 'disconnect') {
          seen.add(name);
          assert.fail('fault at ' + name);
        }
      });
    },
  };
  const { witness, error } = await checkProperty(spec, 20604);
  assert.deepEqual(seen, new Set(['release', 'disconnect']));
  assert.match(error.message, /fault at release/);
  assert.match(witness.path, /^0:/);
  const { plan } = JSON.parse(witness.input);
  assert.ok(plan.path.length < longest.plan.path.length);
  assert.ok(
    batch.model.plans.some(p => p.path.join() === plan.path.join() && p.steps.length > p.early),
  );
  const replay = await checkProperty(spec, 20604, witness);
  assert.deepEqual(replay.witness, witness);
  assert.match(replay.error.message, /fault at release/);
});

test('stream field schedules exercise live prefixes, cancelled suffixes and staged children', () => {
  const plans = name =>
    models.find(spec => spec.model.name === name).model.plans.filter(p => p.steps);
  const required = plans('StreamRequired');
  const middle = required.find(p => p.steps[0].index === 1 && p.steps[0].fail && p.child);
  assert.deepEqual(middle.steps[0].signals, [false, null, true]);
  assert.deepEqual(
    middle.steps.map(step => step.index),
    [1, 0],
  );
  assert.equal(middle.emittedPrefix, 1);
  assert.equal(middle.terminalErrorAt, 2);
  assert.equal(middle.published, false);
  assert.ok(required.some(p => p.published && p.emittedPrefix === 3));
  assert.ok(
    required.some(p => p.steps[0].index === 2 && p.steps[0].fail && p.terminalErrorAt === 1),
  );
  const nullable = plans('StreamNullable');
  assert.ok(nullable.some(p => p.published && p.errors.join() === '1,2'));
  for (const order of ['012', '021', '102', '120', '201', '210']) {
    const matches = nullable.filter(p => p.steps.map(step => step.index).join('') === order);
    assert.equal(new Set(matches.map(p => p.errors.join())).size, 8);
    assert.ok(matches.every(p => p.emittedPrefix === 3 && p.terminalErrorAt === 0));
  }
});

test('cursor failure can precede a late pull or follow natural exhaustion', () => {
  const { model } = models.find(spec => spec.model.name === 'AsyncCursor');
  const steps = actions =>
    model.plans.find(p => p.steps.map(step => step.action).join() === actions).steps;
  const late = steps('itemAsyncChildFail,itemOk,SettleAsyncChild,SettlePrunedPull');
  assert.equal(late[2].returnCalls, 1);
  assert.equal(late[2].completed, true);
  assert.equal(late[3].pulls, late[2].pulls);
  const exhausted = steps('itemAsyncChildFail,exhaust,SettleAsyncChild');
  assert.equal(exhausted[1].completed, false);
  assert.equal(exhausted[2].completed, true);
  assert.equal(exhausted[2].returnCalls, 0);
});

test('dispatching a pruned item fails at the late pull and replays', async () => {
  const cursor = models.find(spec => spec.model.name === 'AsyncCursor');
  const native = createGraphQL({ features: { incrementalDelivery: true } });
  const faulty = {
    ...native,
    execute(request) {
      const { items } = request.root;
      const next = items.next;
      items.next = async () => {
        const result = await next();
        if (result.value?.action === 'SettlePrunedPull') request.resolvers['Item.n'](result.value);
        return result;
      };
      return native.execute(request);
    },
  };
  const spec = {
    ...cursor,
    draws: 0,
    predicate: ({ plan, delays }, observe) => runCursor(faulty, plan, delays, observe),
  };
  const { error, witness } = await checkProperty(spec, 20604);
  assert.match(error.message, /Unexpected cursor child dispatch/);
  assert.equal(JSON.parse(witness.input).plan.steps.at(-1).action, 'SettlePrunedPull');
  const repeated = await checkProperty(spec, 20604, witness);
  assert.deepEqual(repeated.witness, witness);
  assert.match(repeated.error.message, /Unexpected cursor child dispatch/);
});

test('registration observes startup AST retention independently of recipe eligibility', async () => {
  const registration = models.find(spec => spec.model.name === 'Registration');
  const { plans } = registration.model;
  for (const seeded of [false, true]) {
    const selected = plans.filter(p => p.seeded === seeded);
    assert.ok(selected.some(p => p.digest === 'mismatch' && !p.served));
    assert.ok(selected.some(p => p.served && p.servedCached === seeded));
    assert.deepEqual(
      new Set(selected.filter(p => p.published && !p.served).map(p => p.kind)),
      new Set(['unknown', 'queryText']),
    );
  }
  const native = createGraphQL();
  const schema = native.schemaFromSDL('type Query { one: Int two: Int }');
  const api = {
    createRunner: options => native.createRunner({ ...options, parseCache: false }),
  };
  for (const prepared of [false, true]) {
    const plan = plans.find(p => p.servedCached && p.prepared === prepared);
    await assert.rejects(
      drivers.Registration.run({ api, schema }, plan, [], () => {}),
      /Unexpected registration AST reuse/,
    );
  }
});

test('only a release after unsubscribe contributes a late observation', async () => {
  const subscription = models.find(spec => spec.model.name === 'SubscriptionOverlap');
  for (const input of subscription.examples) {
    const trace = [];
    await subscription.predicate(input, name => trace.push(name));
    const { steps } = input.plan;
    const close = steps.findIndex(step => step.cancel);
    assert.equal(trace.filter(name => name === 'late').length, steps.length - close - 1);
    assert.equal(
      trace.filter(name => name === 'accepted').length,
      steps.slice(0, close).filter(step => step.accept).length,
    );
  }
});
