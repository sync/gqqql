// @ref LLP 0010#execution-and-validation-decisions
// @ref LLP 0017#fragment-argument-semantics
// @ref LLP 0018#execution-and-delivery
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { vi } from 'vitest';
import { operationDeadline } from '@gqqql/execution/internal';
import { createGraphQL } from '@gqqql/runtime';
import { createFetchHandler } from '@gqqql/runtime/fetch';
import { factors, matrix } from '../harness/property.mjs';
import { deferredPromise } from '../helpers/deferred';
import { byNextTurn, closeQuietly, pending } from './execution-turn.mjs';
import { post } from './runtime-fetch.mjs';

async function withoutUnhandledRejections(run) {
  const leaked = [];
  const listener = reason => leaked.push(reason);
  process.on('unhandledRejection', listener);
  try {
    const result = await run();
    await turn();
    assert.deepEqual(leaked, [], 'Unexpected unhandledRejection');
    return result;
  } finally {
    process.off('unhandledRejection', listener);
  }
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function parseHttpFrames(response, text) {
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('text/event-stream')) return parseSseFrames(text);
  return [JSON.parse(text)];
}

function parseSseFrames(text) {
  return text
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
}

async function drainDelivery(output, limit = 128) {
  if (!('next' in output)) return [output];
  const frames = [];
  try {
    for (let i = 0; i < limit; i++) {
      const step = await byNextTurn(output.next());
      assert.notEqual(step, pending, 'Incremental stream stalled');
      if (step.done) return frames;
      frames.push(step.value);
    }
    assert.fail('Incremental stream exceeded frame limit');
  } finally {
    await closeQuietly(output);
  }
}

export function incrementalDeepProperties({ property }) {
  inFlightStageIsolationProperty(property);
  coldWarmDeferredDeadlineProperty(property);
  fragmentArgumentsLexicalProbingProperty(property);
  timeoutOwnerFoldingProperty(property);
  cursorProtocolAndObjectBatchingProperty(property);
  schedulerSaturationAndQueuedDemandProperty(property);
  authoredDirectivesAndMergedStreamOrderProperty(property);
  repeatedFragmentBindingTuplesProperty(property);
}

// @ref LLP 0010#execution-and-validation-decisions
// @ref LLP 0018#execution-and-delivery
function inFlightStageIsolationProperty(property) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(`
    type Query { box: Box sibling: Box }
    type Box {
      id: Int
      reqSub: Sub!
      fail: Int!
      slow: Item
      nested: [Int]
      items: [Item]
      ok: Int
    }
    type Sub {
      fail: Int!
    }
    type Item {
      id: Int
      step: Item
      after: Int
      required: Int!
      nested: [Int]
    }
  `);

  const cases = matrix({
    ownerKind: ['streamArrayPromise', 'streamItemField', 'deferOwner'],
    settlement: ['resolveObject', 'reject', 'resolveInvalid'],
    flushWindow: [undefined, 15],
  });

  property({
    name: 'incremental in-flight stage isolation',
    states: ['inFlight', 'contained', 'ownerSettled', 'healthySibling'],
    ...cases,
    draws: 0,
    async predicate({ ownerKind, settlement, flushWindow }, observe) {
      const query =
        ownerKind === 'streamArrayPromise'
          ? `{
              box {
                items @stream(initialCount: 0, label: "S") { id after required }
                reqSub { ... @defer(label: "F") { fail } }
              }
              sibling { ... @defer(label: "OK") { ok } }
            }`
          : ownerKind === 'streamItemField'
            ? `{
                box {
                  items @stream(initialCount: 0, label: "S") {
                    id
                    nested @stream(initialCount: 0, label: "N")
                    step { after required }
                  }
                  reqSub { ... @defer(label: "F") { fail } }
                }
                sibling { ... @defer(label: "OK") { ok } }
              }`
            : `{
                box {
                  ... @defer(label: "O") {
                    nested @stream(initialCount: 0, label: "N")
                    slow { after required }
                  }
                  ... @defer(label: "F") { fail }
                }
                sibling { ... @defer(label: "OK") { ok } }
              }`;

      const document = api.parse(query);
      assert.deepEqual(api.validate(schema, document), []);

      const itemGate = deferredPromise();
      const failGate = deferredPromise();
      const siblingGate = deferredPromise();

      let nestedOpens = 0;
      let nestedCloses = 0;

      const nestedSource = {
        [Symbol.asyncIterator]() {
          nestedOpens++;
          let done = false;
          return {
            async next() {
              if (done) return { done: true, value: undefined };
              done = true;
              return { done: false, value: 1 };
            },
            async return() {
              nestedCloses++;
              return { done: true, value: undefined };
            },
          };
        },
      };

      const root = {
        box: {
          items:
            ownerKind === 'streamArrayPromise'
              ? [itemGate.promise]
              : [{ id: 1, nested: nestedSource, step: () => itemGate.promise }],
          nested: nestedSource,
          slow: () => itemGate.promise,
          fail: () => failGate.promise,
          reqSub: { fail: () => failGate.promise },
        },
        sibling: {
          ok: () => siblingGate.promise,
        },
      };

      const options = flushWindow === undefined ? undefined : { flushWindowMs: flushWindow };

      await withoutUnhandledRejections(async () => {
        let output;
        try {
          output = await api.executeIncrementally(
            {
              schema,
              document,
              root,
              plainResolvers: {
                'Item.after': () => 2,
                'Item.required': item => (item.required === null ? null : 3),
              },
            },
            options,
          );
          assert.ok('next' in output);

          const first = await byNextTurn(output.next());
          assert.notEqual(first, pending);
          assert.equal(first.done, false);
          assert.equal(first.value.hasNext, true);
          assert.equal(first.value.pending.length, 3);
          const ownerLabel = ownerKind === 'deferOwner' ? 'O' : 'S';
          const ownerPending = first.value.pending.find(p => p.label === ownerLabel);
          const failPending = first.value.pending.find(p => p.label === 'F');
          const okPending = first.value.pending.find(p => p.label === 'OK');
          assert.ok(ownerPending && failPending && okPending);

          const nextFramePromise = output.next();
          const beforeFail = await byNextTurn(nextFramePromise);
          observe('inFlight', { ownerKind, nestedOpens, nestedCloses });
          assert.equal(beforeFail, pending);
          assert.equal(nestedOpens, ownerKind === 'streamArrayPromise' ? 0 : 1);

          failGate.resolve(null);
          const failedStep = await byNextTurn(nextFramePromise);
          assert.notEqual(failedStep, pending);
          assert.equal(failedStep.done, false);
          observe('contained', failedStep.value);
          const { completed, ...rest } = failedStep.value;
          assert.deepEqual(rest, { hasNext: true });
          assert.deepEqual(completed.map(c => [c.id, c.errors?.map(error => error.path)]), [
            [
              failPending.id,
              [ownerKind === 'deferOwner' ? ['box', 'fail'] : ['box', 'reqSub', 'fail']],
            ],
          ]);
          assert.equal(nestedCloses, 0, 'A failed defer must not close a stream beside it');

          if (settlement === 'resolveObject') {
            itemGate.resolve({ id: 1 });
          } else if (settlement === 'reject') {
            itemGate.reject(new Error('late-reject'));
          } else {
            itemGate.resolve({ id: 1, required: null });
          }

          const frames = [];
          let read = output.next();
          let settled = false;
          for (;;) {
            const step = settled ? await read : await deliveredOrIdle(read);
            if (step === pending) {
              observe('ownerSettled', frames);
              settled = true;
              siblingGate.resolve(42);
              continue;
            }
            if (step.done) break;
            frames.push(plain(step.value));
            read = output.next();
          }
          const patches = frames.flatMap(frame => frame.incremental ?? []);
          const completions = frames.flatMap(frame => frame.completed ?? []);
          const payload = patches.find(patch => patch.id === ownerPending.id);
          const slowPath = {
            streamArrayPromise: ['box', 'items', 0],
            streamItemField: ['box', 'items', 0, 'step'],
            deferOwner: ['box', 'slow'],
          }[ownerKind];
          const slow = settlement === 'resolveObject'
            ? { ...(ownerKind === 'streamArrayPromise' && { id: 1 }), after: 2, required: 3 }
            : null;
          if (ownerKind === 'streamArrayPromise') assert.deepEqual(payload.items, [slow]);
          else if (ownerKind === 'streamItemField')
            assert.deepEqual(payload.items, [{ id: 1, nested: [], step: slow }]);
          else assert.deepEqual(payload.data, { nested: [], slow });
          assert.deepEqual(
            payload.errors?.map(error => error.path),
            settlement === 'resolveObject'
              ? undefined
              : [settlement === 'reject' ? slowPath : [...slowPath, 'required']],
          );
          assert.deepEqual(
            completions.find(entry => entry.id === ownerPending.id),
            { id: ownerPending.id },
          );
          if (ownerKind !== 'streamArrayPromise') {
            const nestedPending = frames
              .flatMap(frame => frame.pending ?? [])
              .find(entry => entry.label === 'N');
            assert.deepEqual(patches.find(patch => patch.id === nestedPending.id).items, [1]);
          }

          observe('healthySibling', frames.at(-1));
          assert.deepEqual(
            patches.find(patch => patch.id === okPending.id),
            { id: okPending.id, data: { ok: 42 } },
          );
          assert.ok(completions.every(entry => !entry.errors));
          assert.equal(frames.at(-1).hasNext, false);
        } finally {
          failGate.resolve(1);
          itemGate.resolve({ id: 1, required: 1 });
          siblingGate.resolve(42);
          if (output && 'return' in output) await closeQuietly(output);
        }
      });

      async function deliveredOrIdle(read) {
        const step = await byNextTurn(read);
        if (step !== pending || flushWindow === undefined) return step;
        return Promise.race([
          read,
          new Promise(resolve => setTimeout(resolve, flushWindow * 2, pending)),
        ]);
      }
    },
  });
}

// @ref LLP 0010#execution-and-validation-decisions
// @ref LLP 0018#execution-and-delivery
function coldWarmDeferredDeadlineProperty(property) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(`
    type Query { box: Box b: Int! }
    type Box { a: Int! items: [Item] }
    type Item { id: Int }
  `);

  const queries = {
    boxNested: '{ box { ... @defer { ... @defer { a } } items @stream { id } } }',
    rootNested: '{ ... @defer { ... @defer { b } } }',
  };

  const cases = matrix({
    shape: ['boxNested', 'rootNested'],
    timing: ['beforeDispatch', 'duringSync', 'afterSettlement', 'betweenPulls'],
    route: ['direct', 'trusted'],
  });

  property({
    name: 'incremental cold warm deferred deadline parity',
    states: ['cold', 'warm', 'parity'],
    ...cases,
    draws: 0,
    async predicate({ shape, timing, route }, observe) {
      const source = queries[shape];

      async function runDirect(document, activeTiming) {
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        try {
          let now = activeTiming === 'beforeDispatch' ? 120_000 : 0;
          clock.mockImplementation(() => now);
          const root = {
            box: () => {
              if (activeTiming === 'duringSync') now = 120_000;
              return {
                a: () => {
                  if (activeTiming === 'duringSync') now = 120_000;
                  return 7;
                },
                items: [{ id: 1 }, { id: 2 }],
              };
            },
            b: () => {
              if (activeTiming === 'duringSync') now = 120_000;
              return 9;
            },
          };
          const out = await api.executeIncrementally({
            schema,
            document,
            root,
            [operationDeadline]: 60_000,
          });
          if (!('next' in out)) return [out];
          const frames = [];
          try {
            const first = await byNextTurn(out.next());
            assert.notEqual(first, pending);
            if (!first.done) frames.push(first.value);
            if (activeTiming === 'afterSettlement') now = 120_000;
            for (let stepIdx = 0; stepIdx < 16; stepIdx++) {
              const step = await byNextTurn(out.next());
              assert.notEqual(step, pending);
              if (step.done) break;
              frames.push(step.value);
              if (activeTiming === 'betweenPulls' && stepIdx === 0) now = 120_000;
            }
          } finally {
            await closeQuietly(out);
          }
          return frames;
        } finally {
          clock.mockRestore();
        }
      }

      async function runTrusted(warm) {
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        const controller = new AbortController();
        try {
          let now = 0;
          let activeTiming = 'none';
          let perfCalls = 0;
          clock.mockImplementation(() => {
            if (activeTiming === 'beforeDispatch' && ++perfCalls > 1) return 120_000;
            return now;
          });

          const runner = api.createRunner({
            schema,
            trustedDocuments: new Map([['doc', source]]),
            security: {
              maskErrors: false,
              deadlines: { queryMs: 60_000 },
            },
            plainResolvers: {
              'Query.box': () => {
                if (activeTiming === 'duringSync') now = 120_000;
                return {
                  a: () => {
                    if (activeTiming === 'duringSync' || activeTiming === 'afterSettlement') {
                      now = 120_000;
                    }
                    return 7;
                  },
                  items: {
                    [Symbol.asyncIterator]() {
                      let idx = 0;
                      return {
                        async next() {
                          if (activeTiming === 'betweenPulls' && idx === 0) now = 120_000;
                          if (idx < 2) return { done: false, value: { id: ++idx } };
                          return { done: true, value: undefined };
                        },
                      };
                    },
                  },
                };
              },
              'Query.b': () => {
                if (
                  activeTiming === 'duringSync' ||
                  activeTiming === 'afterSettlement' ||
                  activeTiming === 'betweenPulls'
                ) {
                  now = 120_000;
                }
                return 9;
              },
            },
          });
          const handle = createFetchHandler(runner);
          if (warm) {
            for (let i = 0; i < 5; i++) {
              now = 0;
              const warmResp = await handle(
                post({ documentId: 'doc' }, 'text/event-stream', controller.signal),
              );
              const warmText = await byNextTurn(warmResp.text());
              assert.notEqual(warmText, pending);
              const warmFrames = parseHttpFrames(warmResp, warmText);
              assert.equal(warmFrames.at(-1).hasNext, false);
            }
          }
          now = 0;
          perfCalls = 0;
          activeTiming = timing;
          const resp = await handle(
            post({ documentId: 'doc' }, 'text/event-stream', controller.signal),
          );
          const text = await byNextTurn(resp.text());
          assert.notEqual(text, pending);
          return parseHttpFrames(resp, text);
        } finally {
          controller.abort();
          clock.mockRestore();
        }
      }

      await withoutUnhandledRejections(async () => {
        let coldFrames;
        let warmFrames;
        if (route === 'direct') {
          const coldDoc = api.parse(source);
          coldFrames = await runDirect(coldDoc, timing);

          const warmDoc = api.parse(source);
          for (let i = 0; i < 5; i++) {
            const warmOk = await drainDelivery(
              await api.executeIncrementally({
                schema,
                document: warmDoc,
                root: { box: { a: 7, items: [{ id: 1 }, { id: 2 }] }, b: 9 },
              }),
            );
            assert.ok(warmOk.length >= 1);
          }
          warmFrames = await runDirect(warmDoc, timing);
        } else {
          coldFrames = await runTrusted(false);
          warmFrames = await runTrusted(true);
        }

        observe('cold', coldFrames);
        observe('warm', warmFrames);
        assert.deepEqual(
          plain(warmFrames),
          plain(coldFrames),
          `Cold vs warm mismatch for ${shape}/${timing}/${route}`,
        );
        observe('parity', { shape, timing, route, frameCount: coldFrames.length });

        const allErrors = coldFrames.flatMap(frame => [
          ...(frame.errors ?? []),
          ...(frame.incremental ?? []).flatMap(p => p.errors ?? []),
          ...(frame.completed ?? []).flatMap(c => c.errors ?? []),
        ]);
        assert.ok(
          allErrors.some(e => e.extensions?.code === 'OPERATION_TIMEOUT'),
          `Expected OPERATION_TIMEOUT error for ${shape}/${timing}/${route}, got: ${JSON.stringify(coldFrames)}`,
        );
      });
    },
  });
}

// @ref LLP 0017#fragment-argument-semantics
// @ref LLP 0010#execution-and-validation-decisions
function fragmentArgumentsLexicalProbingProperty(property) {
  const api = createGraphQL({
    features: { incrementalDelivery: true, fragmentArguments: true },
  });
  const schema = api.schemaFromSDL(`
    scalar HookScalar
    type Query { box: Box }
    type Box {
      id: Int
      a: Int
      b: Int
      c: Int
      echo(n: Int): Int
      tag(v: HookScalar): String
      items: [Int]
    }
  `);

  const cases = factors({
    scenario: [
      'disabledOverlap',
      'activeOverlap',
      'liveArgFailure',
      'threeLevelShadowing',
      'customScalarTimeout',
      'streamWithLocals',
    ],
    opMode: ['default', 'explicitFalse', 'explicitNull'],
    warm: [false, true],
  });

  property({
    name: 'incremental fragment arguments lexical probing',
    states: ['executed', 'hooks', 'warmParity'],
    ...cases,
    draws: 18,
    async predicate({ scenario, opMode, warm }, observe) {
      const queries = {
        disabledOverlap: `
          query($flag: Boolean = false) {
            box {
              a
              ...Outer(show: $flag, tok: "outer")
            }
          }
          fragment Outer($show: Boolean = false, $tok: HookScalar) on Box {
            ... @defer(label: "D") {
              ...Inner(show: $show, tok: $tok)
            }
          }
          fragment Inner($show: Boolean = false, $tok: HookScalar) on Box {
            a @include(if: $show)
            tag(v: $tok) @include(if: $show)
            b
          }
        `,
        activeOverlap: `
          query($flag: Boolean = true) {
            box {
              a
              ...Outer(show: $flag, tok: "live")
              ...Disabled(tok: "dead") @include(if: false)
            }
          }
          fragment Outer($show: Boolean = true, $tok: HookScalar) on Box {
            tag(v: $tok)
            ... @defer(label: "D") {
              ...Inner(show: $show, tok: "inner")
              ...DisabledInner(tok: "dead-inner") @include(if: $show)
            }
          }
          fragment Inner($show: Boolean = true, $tok: HookScalar) on Box {
            a @include(if: $show)
            b
            innerTag: tag(v: $tok) @include(if: $show)
          }
          fragment Disabled($tok: HookScalar) on Box {
            deadTag: tag(v: $tok)
          }
          fragment DisabledInner($tok: HookScalar) on Box {
            deadInnerTag: tag(v: $tok)
          }
        `,
        liveArgFailure: `
          query($req: Int = 1) {
            box {
              id
              ... @defer(label: "FailDef") {
                ...Outer(n: $req, tok: "unused")
              }
            }
          }
          fragment Outer($n: Int = 1, $tok: HookScalar) on Box {
            tag(v: $tok) @include(if: false)
            ...Inner(must: $n)
          }
          fragment Inner($must: Int!) on Box {
            echo(n: $must) @include(if: false)
          }
        `,
        threeLevelShadowing: `
          query($x: Boolean = true, $y: Boolean = false) {
            box {
              ...L1(x: false, tok: "L1")
            }
          }
          fragment L1($x: Boolean = true, $tok: HookScalar) on Box {
            a @skip(if: $x)
            ... @defer(label: "D1") {
              ...L2(x: $y, tok: $tok)
            }
          }
          fragment L2($x: Boolean = true, $tok: HookScalar) on Box {
            ...L3(finalFlag: $x, innerTok: $tok)
          }
          fragment L3($finalFlag: Boolean = true, $innerTok: HookScalar) on Box {
            id @include(if: $x)
            b @include(if: $finalFlag)
            c @skip(if: $finalFlag)
            tag(v: $innerTok) @include(if: $finalFlag)
          }
        `,
        customScalarTimeout: `
          query($flag: Boolean = true) {
            box {
              id
              ... @defer(label: "Slow") {
                ...Outer(show: $flag, tok: "timeout-tok")
              }
            }
          }
          fragment Outer($show: Boolean = true, $tok: HookScalar) on Box {
            a @include(if: $show)
            tag(v: $tok) @include(if: $show)
            ...Inner(tok: "never-reached") @include(if: false)
          }
          fragment Inner($tok: HookScalar) on Box {
            dead: tag(v: $tok)
          }
        `,
        streamWithLocals: `
          query($on: Boolean = true, $count: Int = 1) {
            box {
              ...StreamFrag(on: $on, count: $count)
            }
          }
          fragment StreamFrag($on: Boolean! = true, $count: Int = 0) on Box {
            items @stream(if: $on, initialCount: $count, label: "S")
            ... @defer(if: $on, label: "D") { b }
          }
        `,
      };

      const source = queries[scenario];
      const variables =
        scenario === 'liveArgFailure'
          ? opMode === 'explicitNull'
            ? { req: null }
            : opMode === 'explicitFalse'
              ? { req: 5 }
              : {}
          : scenario === 'threeLevelShadowing'
            ? opMode === 'explicitNull'
              ? { x: true, y: null }
              : opMode === 'explicitFalse'
                ? { x: false, y: false }
                : { x: true, y: true }
            : scenario === 'streamWithLocals'
              ? opMode === 'explicitFalse'
                ? { on: false, count: 1 }
                : opMode === 'explicitNull'
                  ? { on: true, count: 0 }
                  : {}
              : opMode === 'explicitFalse'
                ? { flag: false }
                : opMode === 'explicitNull'
                  ? { flag: null }
                  : {};

      async function executeOnce(document, triggerTimeout) {
        const seenLiterals = [];
        let now = 0;
        const clock = triggerTimeout ? vi.spyOn(performance, 'now').mockImplementation(() => now) : undefined;
        try {
          const scalars = new Map([
            [
              'HookScalar',
              {
                coerceLiteral(node) {
                  const val = node.value;
                  seenLiterals.push(val);
                  if (triggerTimeout && val === 'timeout-tok') now = 120_000;
                  return 'coerced:' + val;
                },
                coerceInput(value) {
                  seenLiterals.push('input:' + String(value));
                  return 'input:' + String(value);
                },
              },
            ],
          ]);
          const root = {
            box: {
              id: 1,
              a: 10,
              b: 20,
              c: 30,
              echo: args => args.n,
              tag: args => args.v,
              items: [1, 2, 3],
            },
          };
          const out = await api.executeIncrementally({
            schema,
            document,
            variables,
            root,
            scalars,
            validate: false,
            ...(triggerTimeout ? { [operationDeadline]: 60_000 } : {}),
          });
          const frames = await drainDelivery(out);
          return { frames, seenLiterals };
        } finally {
          clock?.mockRestore();
        }
      }

      await withoutUnhandledRejections(async () => {
        const triggerTimeout = scenario === 'customScalarTimeout';
        const coldDoc = api.parse(source);
        assert.deepEqual(api.validate(schema, coldDoc), []);
        const cold = await executeOnce(coldDoc, triggerTimeout);
        observe('executed', { scenario, opMode, frames: cold.frames.length });
        observe('hooks', cold.seenLiterals);

        assert.ok(!cold.seenLiterals.includes('dead'), 'Hook must not run on @include(if: false)');
        assert.ok(
          !cold.seenLiterals.includes('never-reached'),
          'Hook must not run on unreached nested fragment',
        );

        if (scenario === 'activeOverlap') {
          assert.equal(
            cold.seenLiterals.filter(v => v === 'live').length,
            1,
            'Overlap must not double-coerce Outer custom scalar',
          );
          if (opMode === 'explicitFalse') {
            assert.ok(
              !cold.seenLiterals.includes('dead-inner'),
              'Disabled deferred spread custom scalar hook must not run',
            );
            assert.equal(cold.seenLiterals.filter(v => v === 'inner').length, 1);
            assert.ok(cold.frames.length > 1, 'Disabled overlap should remain deferred');
          } else if (opMode === 'default') {
            assert.equal(cold.frames.length, 2, 'Active overlap must stay deferred');
            assert.deepEqual(plain(cold.frames[0].data), { box: { a: 10, tag: 'coerced:live' } });
            assert.deepEqual(plain(cold.frames[1].incremental.map(patch => patch.data)), [
              { b: 20, innerTag: 'coerced:inner', deadInnerTag: 'coerced:dead-inner' },
            ]);
            assert.equal(cold.seenLiterals.filter(v => v === 'inner').length, 1);
            assert.equal(cold.seenLiterals.filter(v => v === 'dead-inner').length, 1);
          }
        }

        if (scenario === 'liveArgFailure') {
          if (opMode === 'explicitNull') {
            assert.equal(cold.frames.length, 2);
            const completed = cold.frames[1].completed?.[0];
            assert.ok(completed?.errors?.length === 1, 'Live fragment-arg failure must be reported');
            assert.equal(completed.errors[0].message, 'Expected a non-null input value.');
          }
        }

        if (scenario === 'disabledOverlap') {
          if (opMode !== 'explicitNull') {
            assert.equal(cold.frames.length, 2);
            assert.equal(cold.frames[0].data.box.a, 10);
            assert.deepEqual(plain(cold.frames[1].incremental[0].data), { b: 20 });
          }
        }

        if (scenario === 'threeLevelShadowing') {
          const merged = { ...cold.frames[0].data.box };
          for (const frame of cold.frames.slice(1)) {
            for (const patch of frame.incremental ?? []) Object.assign(merged, patch.data);
          }
          assert.equal(merged.a, 10);
          if (opMode === 'default') {
            assert.equal(merged.b, 20);
            assert.equal(merged.c, undefined);
            assert.equal(merged.tag, 'coerced:L1');
          } else if (opMode === 'explicitFalse') {
            assert.equal(merged.b, undefined);
            assert.equal(merged.c, 30);
            assert.equal(merged.tag, undefined);
          }
        }

        if (scenario === 'customScalarTimeout') {
          if (opMode === 'default') {
            const errs = cold.frames.flatMap(f => [
              ...(f.errors ?? []),
              ...(f.incremental ?? []).flatMap(p => p.errors ?? []),
              ...(f.completed ?? []).flatMap(c => c.errors ?? []),
            ]);
            assert.ok(errs.some(e => e.extensions?.code === 'OPERATION_TIMEOUT'));
          }
        }

        if (warm) {
          const warmDoc = api.parse(source);
          for (let i = 0; i < 5; i++) {
            await executeOnce(warmDoc, false);
          }
          const warmed = await executeOnce(warmDoc, triggerTimeout);
          observe('warmParity', { scenario, opMode });
          assert.deepEqual(warmed.frames, cold.frames, 'Cold vs warm frames must match');
          assert.deepEqual(warmed.seenLiterals, cold.seenLiterals, 'Cold vs warm hook counts must match');
        }
      });
    },
  });
}

// @ref LLP 0018#execution-and-delivery
function timeoutOwnerFoldingProperty(property) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(`
    type Query {
      nullableItems: [Item]
      nonNullItems: [Item!]
      strictItems: [Item!]!
      singleBox: Box
      multiBox: Box
      other: Other
    }
    type Other {
      trigger: Int
    }
    type Box {
      id: Int
      req: Item!
      opt: Item
    }
    type Item {
      id: Int
      optA: Int
      optB: Int
      reqA: Int!
      reqNested: Item!
      sub: [Int]
    }
  `);

  const cases = factors({
    owner: ['nullableItems', 'nonNullItems', 'strictItems', 'singleDefer', 'multiDefer'],
    childKind: ['nullableDefers', 'requiredDefer', 'requiredNestedDefer', 'nestedStreamAndDefer'],
    expiryPhase: ['initial', 'onOwnerResolve', 'duringBuffered'],
  });

  property({
    name: 'incremental timeout owner folding',
    states: ['folded', 'cleanup'],
    ...cases,
    draws: 16,
    async predicate({ owner, childKind, expiryPhase }, observe) {
      const childSel =
        childKind === 'nullableDefers'
          ? '... @defer(label: "A") { optA } ... @defer(label: "B") { optB }'
          : childKind === 'requiredDefer'
            ? '... @defer(label: "A") { optA } ... @defer(label: "R") { reqA }'
            : childKind === 'requiredNestedDefer'
              ? 'reqNested { ... @defer(label: "R") { reqA } }'
              : 'sub @stream(initialCount: 0, label: "Sub") ... @defer(label: "A") { optA } ... @defer(label: "R") { reqA }';

      const isStreamOwner =
        owner === 'nullableItems' || owner === 'nonNullItems' || owner === 'strictItems';
      const query = isStreamOwner
        ? `{ ${owner} @stream(initialCount: ${expiryPhase === 'initial' ? 1 : 0}, label: "List") { id ${childSel} } ${
            expiryPhase === 'duringBuffered' ? 'other { ... @defer(label: "T") { trigger } }' : ''
          } }`
        : owner === 'singleDefer'
          ? `{ singleBox { ... @defer(label: "Owner") { id req { id ${childSel} } } } }`
          : `{ multiBox { ... @defer(label: "Owner") { id req { id ${childSel} } } } other { ... @defer(label: "T") { trigger } } }`;

      const document = api.parse(query);
      assert.deepEqual(api.validate(schema, document), []);

      let now = 0;
      let subOpens = 0;
      let subCloses = 0;
      let unreachedCalls = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const triggerGate = deferredPromise();

      const makeSubSource = () => ({
        [Symbol.asyncIterator]() {
          subOpens++;
          return {
            async next() {
              return { done: false, value: 1 };
            },
            async return() {
              subCloses++;
              return { done: true, value: undefined };
            },
          };
        },
      });

      const makeItem = id => ({
        id: () => {
          if (expiryPhase === 'initial' || expiryPhase === 'onOwnerResolve') now = 120_000;
          return id;
        },
        optA: () => {
          unreachedCalls++;
          return 1;
        },
        optB: () => {
          unreachedCalls++;
          return 2;
        },
        reqA: () => {
          unreachedCalls++;
          return 3;
        },
        reqNested: {
          reqA: () => {
            unreachedCalls++;
            return 4;
          },
        },
        sub: makeSubSource(),
      });

      const root = {
        nullableItems: [makeItem(1)],
        nonNullItems: [makeItem(1)],
        strictItems: [makeItem(1)],
        singleBox: {
          id: 1,
          req: makeItem(1),
        },
        multiBox: {
          id: 1,
          req: makeItem(1),
        },
        other: {
          trigger: () => {
            if (expiryPhase === 'duringBuffered') {
              return triggerGate.promise;
            }
            now = 120_000;
            return 1;
          },
        },
      };

      try {
        await withoutUnhandledRejections(async () => {
          const out = await api.executeIncrementally(
            {
              schema,
              document,
              root,
              [operationDeadline]: 60_000,
            },
            expiryPhase === 'duringBuffered' ? { flushWindowMs: 500 } : undefined,
          );
          let frames;
          if (!('next' in out)) {
            frames = [out];
          } else {
            frames = [];
            try {
              const first = await byNextTurn(out.next());
              assert.notEqual(first, pending);
              if (!first.done) frames.push(first.value);

              if (expiryPhase === 'duringBuffered') {
                const nextP = out.next();
                await turn();
                now = 120_000;
                triggerGate.resolve(1);
                const second = await byNextTurn(nextP);
                assert.notEqual(second, pending);
                if (!second.done) frames.push(second.value);
                for (let i = 0; i < 8; i++) {
                  const rest = await byNextTurn(out.next());
                  assert.notEqual(rest, pending);
                  if (rest.done) break;
                  frames.push(rest.value);
                }
              } else {
                for (let i = 0; i < 8; i++) {
                  const rest = await byNextTurn(out.next());
                  assert.notEqual(rest, pending);
                  if (rest.done) break;
                  frames.push(rest.value);
                }
              }
            } finally {
              await closeQuietly(out);
            }
          }

          observe('folded', { owner, childKind, expiryPhase, frameCount: frames.length });
          const last = frames.at(-1);
          if ('hasNext' in last) {
            assert.equal(last.hasNext, false);
            assert.equal(last.pending, undefined, 'Timed-out terminal frame must not announce pending');
          }

          const announcedIds = frames.flatMap(f => (f.pending ?? []).map(p => p.id));
          const completedIds = frames.flatMap(f => (f.completed ?? []).map(c => c.id));
          assert.deepEqual(
            [...completedIds].sort(),
            [...announcedIds].sort(),
            'Every announced pending ID must complete',
          );

          const allErrors = frames.flatMap(f => [
            ...(f.errors ?? []),
            ...(f.incremental ?? []).flatMap(p => p.errors ?? []),
            ...(f.completed ?? []).flatMap(c => c.errors ?? []),
          ]);
          assert.ok(allErrors.length >= 1, 'Expected at least one OPERATION_TIMEOUT error');
          assert.ok(
            allErrors.every(e => e.extensions?.code === 'OPERATION_TIMEOUT'),
            `All folding errors must be OPERATION_TIMEOUT, got: ${JSON.stringify(allErrors)}`,
          );

          if (owner === 'strictItems' && expiryPhase === 'initial' && childKind !== 'nullableDefers') {
            assert.equal(frames[0].data, null);
          }

          observe('cleanup', { subOpens, subCloses, unreachedCalls });
          assert.equal(subCloses, subOpens, 'Every opened nested stream cursor must be closed');
          assert.equal(unreachedCalls, 0, 'Timed-out child resolvers must never run');
        });
      } finally {
        triggerGate.resolve(1);
        clock.mockRestore();
      }
    },
  });
}

// @ref LLP 0010#execution-and-validation-decisions
function cursorProtocolAndObjectBatchingProperty(property) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(`
    type Query {
      nums: [Int]
      rows: [Row!]
      nullableRows: [Row]
    }
    type Row { id: Int! tag: String }
  `);

  const cases = factors({
    mode: [
      'syncIterReturningPromises',
      'asyncIterImmediateSteps',
      'throwingDoneGetter',
      'throwingValueGetter',
      'objectArrayBatch',
      'objectArrayBatchRequiredFail',
      'objectArrayElementGetterThrow',
    ],
    count: [0, 3, 63, 64, 65],
    initialCount: [0, 1],
  });

  property({
    name: 'incremental cursor protocol and object array batching',
    states: ['initial', 'patches', 'completed', 'closed'],
    ...cases,
    draws: 16,
    async predicate({ mode, count, initialCount }, observe) {
      let closes = 0;

      await withoutUnhandledRejections(async () => {
        if (mode === 'syncIterReturningPromises') {
          const total = Math.max(count, initialCount + 3);
          const source = {
            [Symbol.iterator]() {
              let i = 0;
              return {
                next() {
                  const idx = i++;
                  if (idx >= total) return { done: true, value: undefined };
                  if (idx % 2 === 1 && idx >= initialCount) {
                    return Promise.resolve({ done: false, value: idx });
                  }
                  return { done: false, value: idx };
                },
                return() {
                  closes++;
                  return { done: true, value: undefined };
                },
              };
            },
          };
          const frames = await drainDelivery(
            await api.executeIncrementally({
              schema,
              document: api.parse(`{ nums @stream(initialCount: ${initialCount}) }`),
              root: { nums: source },
            }),
          );
          const assembled = [...frames[0].data.nums];
          for (const frame of frames.slice(1)) {
            for (const patch of frame.incremental ?? []) {
              assert.deepEqual(patch.subPath, [assembled.length]);
              assembled.push(...patch.items);
            }
          }
          observe('initial', frames[0]);
          observe('patches', assembled.length);
          assert.deepEqual(
            assembled,
            Array.from({ length: total }, (_, i) => i),
          );
          assert.equal(closes, 0);
          return;
        }

        if (mode === 'asyncIterImmediateSteps') {
          const total = Math.min(Math.max(count, initialCount + 2), 66);
          const source = {
            [Symbol.asyncIterator]() {
              let i = 0;
              return {
                next() {
                  const idx = i++;
                  if (idx >= total) return { done: true, value: undefined };
                  return { done: false, value: idx };
                },
                return() {
                  closes++;
                  return { done: true, value: undefined };
                },
              };
            },
          };
          const frames = await drainDelivery(
            await api.executeIncrementally({
              schema,
              document: api.parse(`{ nums @stream(initialCount: ${initialCount}) }`),
              root: { nums: source },
            }),
            128,
          );
          const assembled = [...frames[0].data.nums];
          for (const frame of frames.slice(1)) {
            for (const patch of frame.incremental ?? []) {
              assert.deepEqual(patch.subPath, [assembled.length]);
              assembled.push(...patch.items);
            }
          }
          observe('patches', assembled.length);
          assert.deepEqual(
            assembled,
            Array.from({ length: total }, (_, i) => i),
          );
          assert.equal(closes, 0);
          return;
        }

        if (mode === 'throwingDoneGetter' || mode === 'throwingValueGetter') {
          const failAt = initialCount + (count === 0 ? 0 : 1);
          const cause = new Error('getter-boom-' + mode);
          const source = {
            [Symbol.iterator]() {
              let i = 0;
              return {
                next() {
                  const idx = i++;
                  if (idx < failAt) return { done: false, value: idx };
                  if (mode === 'throwingDoneGetter') {
                    return {
                      get done() {
                        throw cause;
                      },
                      value: idx,
                    };
                  }
                  return {
                    done: false,
                    get value() {
                      throw cause;
                    },
                  };
                },
                return() {
                  closes++;
                  return { done: true, value: undefined };
                },
              };
            },
          };
          const frames = await drainDelivery(
            await api.executeIncrementally({
              schema,
              document: api.parse(`{ nums @stream(initialCount: ${initialCount}) }`),
              root: { nums: source },
            }),
          );
          const allErrors = frames.flatMap(f => [
            ...(f.errors ?? []),
            ...(f.completed ?? []).flatMap(c => c.errors ?? []),
          ]);
          observe('completed', allErrors);
          observe('closed', closes);
          assert.ok(allErrors.some(e => e.message === cause.message));
          assert.equal(closes, 1, 'Throwing getter must close cursor exactly once');
          return;
        }

        if (mode === 'objectArrayBatch') {
          const rows = Array.from({ length: count }, (_, i) => ({ id: i, tag: 't' + i }));
          const frames = await drainDelivery(
            await api.executeIncrementally({
              schema,
              document: api.parse(`{ rows @stream(initialCount: ${initialCount}) { id tag } }`),
              root: { rows },
            }),
          );
          const assembled = [...frames[0].data.rows];
          for (const frame of frames.slice(1)) {
            for (const patch of frame.incremental ?? []) {
              assert.ok(patch.items.length <= 64, 'Batch must not exceed streamBatchSize (64)');
              assert.deepEqual(patch.subPath, [assembled.length]);
              assembled.push(...patch.items);
            }
          }
          observe('patches', assembled.length);
          assert.deepEqual(plain(assembled), rows);
          return;
        }

        if (mode === 'objectArrayBatchRequiredFail') {
          const effectiveCount = Math.max(count, initialCount + 1);
          const failIdx = Math.min(
            effectiveCount - 1,
            initialCount + Math.min(Math.max(count, 1), 64) - 1,
          );
          const rows = Array.from({ length: effectiveCount }, (_, i) => ({
            id: i === failIdx ? null : i,
            tag: i < failIdx && i === initialCount ? 999 : 't' + i,
          }));
          const frames = await drainDelivery(
            await api.executeIncrementally({
              schema,
              document: api.parse(`{ rows @stream(initialCount: ${initialCount}) { id tag } }`),
              root: { rows },
            }),
          );
          const assembled = [...(frames[0].data.rows ?? [])];
          for (const frame of frames.slice(1)) {
            for (const patch of frame.incremental ?? []) {
              assert.deepEqual(patch.subPath, [assembled.length]);
              assembled.push(...patch.items);
            }
          }
          const last = frames.at(-1);
          observe('completed', { failIdx, assembled: assembled.length, last });
          if (failIdx < initialCount) {
            assert.equal(frames.length, 1);
            assert.equal(frames[0].data.rows, null);
          } else {
            assert.equal(assembled.length, failIdx);
            assert.equal(last.hasNext, false);
            assert.ok(
              last.completed[0].errors.some(
                e => e.path?.[0] === 'rows' && e.path?.[1] === failIdx && e.path?.[2] === 'id',
              ),
            );
          }
          return;
        }

        const effectiveCount = Math.max(count, initialCount + 2);
        const failIdx = initialCount + 1;
        const rows = Array.from({ length: effectiveCount }, (_, i) => ({ id: i, tag: 't' + i }));
        const cause = new Error('elem-getter-boom');
        Object.defineProperty(rows, failIdx, {
          enumerable: true,
          get() {
            throw cause;
          },
        });
        const frames = await drainDelivery(
          await api.executeIncrementally({
            schema,
            document: api.parse(`{ nullableRows @stream(initialCount: ${initialCount}) { id tag } }`),
            root: { nullableRows: rows },
          }),
        );
        const assembled = [...frames[0].data.nullableRows];
        for (const frame of frames.slice(1)) {
          for (const patch of frame.incremental ?? []) {
            assembled.push(...patch.items);
          }
        }
        const terminalErrors = frames.at(-1).completed?.[0]?.errors ?? [];
        observe('completed', terminalErrors);
        assert.equal(assembled.length, failIdx);
        assert.ok(terminalErrors.some(e => e.message === cause.message));
      });
    },
  });
}

// @ref LLP 0010#execution-and-validation-decisions
function schedulerSaturationAndQueuedDemandProperty(property) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL('type Query { v(i: Int!): Int }');

  const cases = matrix({
    stages: [63, 64, 65],
    flushWindowMs: [undefined, 0, 5],
    queuedReads: [1, 3],
  });

  property({
    name: 'incremental scheduler saturation and queued demand',
    states: ['saturated', 'queued', 'completed'],
    ...cases,
    draws: 0,
    async predicate({ stages, flushWindowMs, queuedReads }, observe) {
      const defers = Array.from(
        { length: stages },
        (_, i) => `... @defer(label: "D${i}") { v${i}: v(i: ${i}) }`,
      ).join(' ');
      const document = api.parse(`{ ${defers} }`);

      const gates = Array.from({ length: stages }, () => deferredPromise());
      let started = 0;
      let peakActive = 0;
      let active = 0;

      const options = flushWindowMs === undefined ? undefined : { flushWindowMs };

      await withoutUnhandledRejections(async () => {
        let output;
        try {
          output = await api.executeIncrementally(
            {
              schema,
              document,
              plainResolvers: {
                'Query.v': (_root, args) => {
                  started++;
                  active++;
                  if (active > peakActive) peakActive = active;
                  return gates[args.i].promise.finally(() => {
                    active--;
                  });
                },
              },
            },
            options,
          );
          assert.ok('next' in output);

          const initial = await byNextTurn(output.next());
          assert.notEqual(initial, pending);
          assert.equal(initial.value.pending.length, stages);

          const reads = Array.from({ length: queuedReads }, () => output.next());
          await turn();

          observe('saturated', { stages, started, peakActive });
          assert.equal(started, Math.min(stages, 64));
          assert.ok(peakActive <= 64, 'Must not exceed maxConcurrentStages (64)');

          const collected = new Map();
          const completedIds = new Set();

          gates[0].resolve(0);
          await turn();
          if (stages === 65) {
            for (let i = 1; i < stages; i++) gates[i].resolve(i);
          } else {
            for (let i = 1; i < stages; i++) gates[i].resolve(i);
          }

          const firstWave = await Promise.all(reads);
          observe('queued', firstWave.map(r => r.done));

          const frames = [];
          for (const step of firstWave) {
            if (!step.done) frames.push(step.value);
          }
          if (!firstWave.at(-1).done && firstWave.at(-1).value.hasNext) {
            for (let guard = 0; guard < stages + 8; guard++) {
              const step = await byNextTurn(output.next());
              assert.notEqual(step, pending);
              if (step.done) break;
              frames.push(step.value);
            }
          }

          for (const frame of frames) {
            for (const patch of frame.incremental ?? []) {
              for (const [k, v] of Object.entries(patch.data)) collected.set(k, v);
            }
            for (const c of frame.completed ?? []) completedIds.add(c.id);
          }

          observe('completed', { collected: collected.size, completed: completedIds.size });
          assert.equal(started, stages);
          assert.equal(collected.size, stages);
          assert.equal(completedIds.size, stages);
          for (let i = 0; i < stages; i++) {
            assert.equal(collected.get('v' + i), i);
          }
          assert.equal((await byNextTurn(output.next())).done, true);
        } finally {
          for (let i = 0; i < stages; i++) gates[i].resolve(i);
          if (output && 'return' in output) await closeQuietly(output);
        }
      });
    },
  });
}

// @ref LLP 0010#execution-and-validation-decisions
function authoredDirectivesAndMergedStreamOrderProperty(property) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(`
    scalar Tag
    directive @defer(
      if: Boolean! = true
      label: String
      first: Tag = "d-default"
      second: Tag
    ) on FRAGMENT_SPREAD | INLINE_FRAGMENT
    directive @stream(
      if: Boolean! = true
      initialCount: Int = 0
      label: String
      first: Tag = "s-default"
      second: Tag
    ) on FIELD
    type Query {
      xs: [Int]
      a: Int
      b: Int
    }
  `);

  const cases = factors({
    mode: ['mergedOrderParity', 'authoredDeferAbort', 'authoredDeferTimeout', 'authoredStreamAbort', 'authoredStreamTimeout'],
    onVar: ['true', 'false', 'null', 'omitted'],
    initialCount: [0, 1, -1],
  });

  property({
    name: 'incremental authored directives and merged stream order',
    states: ['parity', 'stopped', 'noIteratorOpen'],
    ...cases,
    draws: 16,
    async predicate({ mode, onVar, initialCount }, observe) {
      await withoutUnhandledRejections(async () => {
        if (mode === 'mergedOrderParity') {
          const variables =
            onVar === 'true'
              ? { on: true }
              : onVar === 'false'
                ? { on: false }
                : onVar === 'null'
                  ? { on: null }
                  : {};

          const streamArgs = `if: $on, initialCount: ${initialCount}, first: "s1"`;
          const docA = api.parse(`query($on: Boolean) { xs xs @stream(${streamArgs}) }`);
          const docB = api.parse(`query($on: Boolean) { xs @stream(${streamArgs}) xs }`);

          const runMerged = async doc => {
            const hooks = [];
            const scalars = new Map([
              [
                'Tag',
                {
                  coerceLiteral(node) {
                    hooks.push(node.value);
                    return node.value;
                  },
                },
              ],
            ]);
            const out = await api.executeIncrementally({
              schema,
              document: doc,
              variables,
              scalars,
              validate: false,
              root: { xs: [1, 2, 3] },
            });
            const frames = await drainDelivery(out);
            return { frames, hooks };
          };

          const resA = await runMerged(docA);
          const resB = await runMerged(docB);
          observe('parity', { onVar, initialCount, hooksA: resA.hooks, hooksB: resB.hooks });
          assert.deepEqual(
            plain(resA.frames),
            plain(resB.frames),
            'Merged @stream order must not change result',
          );
          assert.deepEqual(resA.hooks, [], 'Suppressed @stream must not coerce directive hooks');
          assert.deepEqual(resB.hooks, [], 'Suppressed @stream must not coerce directive hooks');
          assert.deepEqual(plain(resA.frames), [{ data: { xs: [1, 2, 3] } }]);

          if (onVar === 'null' || (onVar !== 'false' && initialCount < 0)) {
            const soloDoc = api.parse(`query($on: Boolean) { xs @stream(${streamArgs}) }`);
            const solo = await runMerged(soloDoc);
            assert.equal(solo.frames.length, 1);
            assert.equal(solo.frames[0].data.xs, null);
            assert.ok(solo.frames[0].errors?.length === 1);
          }
          return;
        }

        const isDefer = mode === 'authoredDeferAbort' || mode === 'authoredDeferTimeout';
        const isAbort = mode === 'authoredDeferAbort' || mode === 'authoredStreamAbort';
        const query = isDefer
          ? '{ a ... @defer(first: "d1", second: "d2") { b } }'
          : `{ xs @stream(initialCount: ${Math.max(0, initialCount)}, first: "s1", second: "s2") }`;
        const document = api.parse(query);

        const controller = new AbortController();
        let now = 0;
        const clock = isAbort ? undefined : vi.spyOn(performance, 'now').mockImplementation(() => now);
        const seenHooks = [];
        let iterOpens = 0;
        let bCalls = 0;

        try {
          const scalars = new Map([
            [
              'Tag',
              {
                coerceLiteral(node) {
                  seenHooks.push(node.value);
                  if (isAbort) controller.abort('stop-directive');
                  else now = 120_000;
                  return node.value;
                },
              },
            ],
          ]);

          const out = await api.executeIncrementally({
            schema,
            document,
            signal: controller.signal,
            scalars,
            validate: false,
            ...(isAbort ? {} : { [operationDeadline]: 60_000 }),
            plainResolvers: {
              'Query.a': () => 1,
              'Query.b': () => {
                bCalls++;
                return 2;
              },
              'Query.xs': () => ({
                [Symbol.iterator]() {
                  iterOpens++;
                  return { next: () => ({ done: true, value: undefined }) };
                },
              }),
            },
          });
          const frames = await drainDelivery(out);
          observe('stopped', { mode, seenHooks, frames });
          observe('noIteratorOpen', { iterOpens, bCalls });

          assert.deepEqual(
            seenHooks,
            [isDefer ? 'd1' : 's1'],
            'Second custom scalar arg must not run after abort/timeout',
          );
          assert.equal(iterOpens, 0, 'Stream iterator must not open after directive abort/timeout');
          if (isAbort) {
            assert.deepEqual(plain(frames), [
              { data: null, errors: [{ message: 'Execution was aborted.' }] },
            ]);
            assert.equal(bCalls, 0);
          } else {
            const errs = frames.flatMap(f => [
              ...(f.errors ?? []),
              ...(f.incremental ?? []).flatMap(p => p.errors ?? []),
              ...(f.completed ?? []).flatMap(c => c.errors ?? []),
            ]);
            assert.ok(errs.some(e => e.extensions?.code === 'OPERATION_TIMEOUT'));
          }
        } finally {
          controller.abort();
          clock?.mockRestore();
        }
      });
    },
  });
}

// @ref LLP 0017#fragment-argument-semantics
// @ref LLP 0018#before-execution
function repeatedFragmentBindingTuplesProperty(property) {
  const api = createGraphQL({
    features: { incrementalDelivery: true, fragmentArguments: true },
  });
  const schema = api.schemaFromSDL(
    `
      type Query { node: Node }
      type Node {
        a: Node
        b: Node
        child: Node
        val(f: Float, n: Int): Float
        list(n: Int): [Node]
      }
    `,
    {
      fieldPolicies: {
        'Node.list': { pagination: { sizeArgument: 'n', defaultSize: 2, maxSize: 10 } },
      },
    },
  );

  const cases = matrix({
    useDefer: [false, true],
    negFirst: [false, true],
    branchOrder: ['sameFirst', 'diffFirst'],
  });

  property({
    name: 'incremental repeated fragment binding tuples',
    states: ['runner', 'direct', 'signedZero', 'mergedBound'],
    ...cases,
    draws: 0,
    async predicate({ useDefer, negFirst, branchOrder }, observe) {
      const f0 = negFirst ? '-0.0' : '0.0';
      const f1 = negFirst ? '0.0' : '-0.0';
      const deferTuplePrefix = useDefer ? '... @defer(label: "DT") { ' : '';
      const deferMergePrefix = useDefer ? '... @defer(label: "DM") { ' : '';
      const deferSuffix = useDefer ? ' }' : '';
      const spreads =
        branchOrder === 'sameFirst'
          ? `
              a { ...Tuple(f: ${f0}, n: 1, show: true) }
              b { ...Tuple(f: ${f0}, n: 1, show: true) }
              c1: a { ...Tuple(f: ${f1}, n: 1, show: true) }
              c2: b { ...Tuple(f: ${f0}, n: 2, show: true) }
              c3: a { ...Tuple(f: ${f0}, n: 1, show: false) }
            `
          : `
              a { ...Tuple(f: ${f0}, n: 2, show: false) }
              b { ...Tuple(f: ${f1}, n: 1, show: true) }
              c1: a { ...Tuple(f: ${f0}, n: 1, show: true) }
              c2: b { ...Tuple(f: ${f0}, n: 1, show: true) }
              c3: a { ...Tuple(f: ${f1}, n: 2, show: true) }
            `;

      const query = `
        {
          node {
            ${spreads}
            ...MergeL(x: 1, f: ${f0})
            ...MergeR(x: 2, f: ${f1})
          }
        }
        fragment Tuple($f: Float, $n: Int, $show: Boolean = true) on Node {
          list(n: $n) {
            ${deferTuplePrefix}
            pos: val(f: $f, n: $n) @include(if: $show)
            alt: val(f: $f, n: $n) @skip(if: $show)
            ${deferSuffix}
          }
        }
        fragment MergeL($x: Int!, $f: Float!) on Node {
          child {
            left: val(f: $f, n: $x)
          }
        }
        fragment MergeR($x: Int!, $f: Float!) on Node {
          child {
            ${deferMergePrefix}
            right: val(f: $f, n: $x)
            ${deferSuffix}
          }
        }
      `;

      const document = api.parse(query);
      assert.deepEqual(api.validate(schema, document), []);

      function makeResolvers() {
        const seenFloats = new Map();
        const child = (src, _args, _ctx, field) => ({
          label: `${src.label}.${field.responseKey}`,
        });
        return {
          seenFloats,
          root: { node: { label: 'node' } },
          resolvers: {
            'Node.a': child,
            'Node.b': child,
            'Node.child': child,
            'Node.list': (src, args) =>
              Array.from({ length: args.n }, (_, i) => ({ label: `${src.label}.list.${i}` })),
            'Node.val': (src, args, _ctx, field) => {
              const key = `${src.label}.${field.responseKey}`;
              seenFloats.set(key, { f: args.f, n: args.n });
              return args.f;
            },
          },
        };
      }

      await withoutUnhandledRejections(async () => {
        const runnerCtx = makeResolvers();
        const runner = api.createRunner({
          schema,
          root: runnerCtx.root,
          resolvers: runnerCtx.resolvers,
          security: { limits: { maxOperationCost: 1000 } },
        });
        const handle = createFetchHandler(runner);
        const controller = new AbortController();
        let runnerFrames;
        try {
          const resp = await handle(post({ query }, 'text/event-stream', controller.signal));
          const text = await byNextTurn(resp.text());
          assert.notEqual(text, pending);
          runnerFrames = parseSseFrames(text);
        } finally {
          controller.abort();
        }
        observe('runner', { frames: runnerFrames.length });

        const directCtx = makeResolvers();
        const directFrames = await drainDelivery(
          await api.executeIncrementally({
            schema,
            document,
            root: directCtx.root,
            resolvers: directCtx.resolvers,
          }),
        );
        observe('direct', { frames: directFrames.length });

        for (const ctx of [runnerCtx, directCtx]) {
          const left = ctx.seenFloats.get('node.child.left');
          const right = ctx.seenFloats.get('node.child.right');
          assert.ok(left && right, 'Merged bound child fields must both resolve');
          assert.equal(left.n, 1);
          assert.equal(right.n, 2);
          assert.equal(Object.is(left.f, negFirst ? -0 : 0), true, 'Left signed zero preserved');
          assert.equal(Object.is(right.f, negFirst ? 0 : -0), true, 'Right signed zero preserved');

          const a0Key = [...ctx.seenFloats.keys()].find(k => k.startsWith('node.a.list.0.'));
          const c1Key = [...ctx.seenFloats.keys()].find(k => k.startsWith('node.c1.list.0.'));
          const a0 = ctx.seenFloats.get(a0Key);
          const c1 = ctx.seenFloats.get(c1Key);
          assert.ok(a0 && c1);
          if (branchOrder === 'sameFirst') {
            assert.equal(Object.is(a0.f, negFirst ? -0 : 0), true);
            assert.equal(Object.is(c1.f, negFirst ? 0 : -0), true);
          } else {
            const b0Key = [...ctx.seenFloats.keys()].find(k => k.startsWith('node.b.list.0.'));
            const b0 = ctx.seenFloats.get(b0Key);
            assert.ok(b0);
            assert.equal(Object.is(a0.f, negFirst ? -0 : 0), true);
            assert.equal(Object.is(b0.f, negFirst ? 0 : -0), true);
            assert.equal(Object.is(c1.f, negFirst ? -0 : 0), true);
          }
        }
        observe('signedZero', true);
        observe('mergedBound', true);

        const runnerErrors = runnerFrames.flatMap(f => [
          ...(f.errors ?? []),
          ...(f.incremental ?? []).flatMap(p => p.errors ?? []),
          ...(f.completed ?? []).flatMap(c => c.errors ?? []),
        ]);
        const directErrors = directFrames.flatMap(f => [
          ...(f.errors ?? []),
          ...(f.incremental ?? []).flatMap(p => p.errors ?? []),
          ...(f.completed ?? []).flatMap(c => c.errors ?? []),
        ]);
        assert.deepEqual(runnerErrors, []);
        assert.deepEqual(directErrors, []);
      });
    },
  });
}
