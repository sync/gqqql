// @ref LLP 0004#model-derived-schedules
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './workspace.mjs';
import { engineWaveBatchChoices, engineWaveBatchPlan } from './engine-wave-schedules.mjs';
import {
  incrementalPublishChoices,
  incrementalPublishPlan,
} from './incremental-publish-schedules.mjs';

export const models = {
  StreamRequired: streamBatch(true),
  StreamNullable: streamBatch(false),
  AsyncCursor: {
    load: () => specification('execution', 'AsyncCursor'),
    choices: cursorChoices,
    translate: cursorPlan,
    minPaths: 42,
    minEdges: 76,
  },
  SubscriptionOverlap: {
    load: () => specification('execution', 'SubscriptionOverlap', 'subscription-overlap.ts'),
    choices: subscriptionChoices,
    translate: subscriptionPlan,
    minPaths: 12,
    minEdges: 34,
  },
  Registration: {
    load: () => specification('runtime', 'Registration', 'registration.ts'),
    choices: registrationChoices,
    translate: registrationPlan,
    minPaths: 12,
    minEdges: 26,
  },
  HttpBatch: {
    load: () => specification('runtime', 'HttpBatch'),
    admit: value => !value.bad,
    choices: batchChoices,
    translate: batchPlan,
    minPaths: 49,
    minEdges: 129,
  },
  BatchSignals: {
    load: () => specification('execution', 'BatchSignals'),
    choices: batchSignalChoices,
    translate: batchSignalPlan,
    minPaths: 52,
    minEdges: 72,
  },
  DeliveryDeadline: {
    async load() {
      const spec = await specification('execution', 'DeliveryDeadline', 'delivery-deadline.ts');
      const scope = [
        'ScheduleScope ==',
        '  /\\ origin = 0',
        '  /\\ ticks <= 2',
        '  /\\ (~listStarted \\/',
        '      (listRequired = FALSE /\\ itemRequired = FALSE /\\ loadableList = FALSE /\\ genericList = FALSE /\\ pendingStarted = FALSE) \\/',
        '      (listRequired = TRUE /\\ itemRequired = FALSE /\\ loadableList = FALSE /\\ genericList = FALSE /\\ pendingStarted = TRUE) \\/',
        '      (listRequired = FALSE /\\ itemRequired = TRUE /\\ loadableList = TRUE /\\ genericList = FALSE /\\ pendingStarted = FALSE) \\/',
        '      (listRequired = TRUE /\\ itemRequired = TRUE /\\ loadableList = FALSE /\\ genericList = TRUE /\\ pendingStarted = TRUE))',
      ].join('\n');
      return {
        source: spec.source.replace(/\n=+\s*$/, '\n' + scope + '\n====\n'),
        config: spec.config + '\nCONSTRAINT ScheduleScope\n',
      };
    },
    choices: deadlineChoices,
    translate: deadlinePlan,
    minPaths: 53,
    minEdges: 163,
  },
  IncrementalLifecycle: {
    load: () => specification('execution', 'IncrementalLifecycle'),
    choices: incrementalLifecycleChoices,
    translate: incrementalLifecyclePlan,
    minPaths: 294,
    minEdges: 82,
  },
  IncrementalPublish: {
    load: () => specification('execution', 'IncrementalPublish'),
    choices: incrementalPublishChoices,
    translate: incrementalPublishPlan,
    minPaths: 69,
    minEdges: 129,
  },
  EngineWaveBatch: {
    load: () => specification('execution', 'EngineWaveBatch'),
    choices: engineWaveBatchChoices,
    translate: engineWaveBatchPlan,
    minPaths: 61,
    minEdges: 145,
  },
};

async function specification(pkg, name, generatedFrom) {
  const file = join(root, 'packages', pkg, 'tla', name);
  if (generatedFrom) {
    const { compileSource, checkGenerated } = await import('../model-artifacts.mjs');
    const path = join(root, 'packages', pkg, 'tla', generatedFrom);
    const model = compileSource(path, readFileSync(path, 'utf8'));
    assert.equal(model.module, name + '.tla');
    checkGenerated(file + '.tla', model.tla);
    checkGenerated(file + '.cfg', model.config);
  }
  return {
    source: readFileSync(file + '.tla', 'utf8'),
    config: readFileSync(file + '.cfg', 'utf8'),
  };
}

function removed(before, after) {
  const ids = before.elements.filter(id => !after.elements.includes(id));
  assert.equal(ids.length, 1);
  return ids[0];
}

function subscriptionChoices({ value, out }, previous) {
  // NOTE(@kitten): Two concurrent reads keep a pull outstanding until both events start.
  if (value.open && !value.pulling && value.accepted < 2)
    return out.filter(edge => edge.action === 'pull');
  const emit = out.find(edge => edge.action.startsWith('emit('));
  if (value.open && emit && !previous.action.startsWith('emit(')) return [emit];
  return out.filter(edge => {
    if (edge.action === 'unsubscribe')
      return !value.emitted.range.length || previous.action.startsWith('emit(');
    if (edge === emit) return value.open;
    if (edge.action.startsWith('accept(')) return true;
    // NOTE(@kitten): Next also labels terminal stuttering. Drain only real completions.
    return (
      edge.action === 'Next' &&
      edge.to.value.running.elements.length < value.running.elements.length
    );
  });
}

function subscriptionPlan(path) {
  const close = path.find(edge => edge.action === 'unsubscribe').to.value;
  const expected = close.emitted.range.map(row => row.range[row.domain.indexOf('payload')]);
  const steps = [];
  for (const { action, from, to } of path) {
    if (action.startsWith('accept(')) steps.push({ accept: from.value.accepted + 1 });
    if (action === 'Next') steps.push({ release: removed(from.value.running, to.value.running) });
    if (action === 'unsubscribe') steps.push({ cancel: to.value.cancelled.elements });
    if (action.startsWith('emit(')) steps.at(-1).delivered = to.value.emitted.range.length;
  }
  const end = path.at(-1).to.value;
  assert.equal(end.pulling, false);
  assert.deepEqual(end.running.elements, []);
  return { steps, expected };
}

function batchChoices({ value, out }) {
  const fill = out.find(edge => ['Check', 'Start'].includes(edge.action));
  if (fill) return [fill];
  if (!value.active.elements.length) return [];
  const next = out.filter(edge => edge.action === 'HostTurn' || edge.action.startsWith('Settle'));
  if (!value.mayDisconnect) return next;
  const stop = out.find(edge => edge.action === 'Disconnect');
  const last = value.next > value.slots.range.length && value.active.elements.length === 1;
  return last ? [stop] : [stop, ...next];
}

function batchPlan(path) {
  const last = path.at(-1);
  const final = last.to.value;
  const steps = path
    .filter(edge => edge.action.startsWith('Settle'))
    .map(({ from, to }) => ({
      starts: from.value.next - 1,
      released: removed(from.value.active, to.value.active),
    }));
  const early = path.filter(
    edge => edge.action.startsWith('Settle') && final.limit > 1 && !edge.from.value.yielded,
  ).length;
  const common = {
    limit: final.limit,
    size: final.slots.range.length,
    steps,
    early,
    yielded: final.yielded,
  };
  if (!final.mayDisconnect) {
    assert.equal(final.active.elements.length, 0);
    return { ...common, expected: final.slots.range };
  }
  assert.equal(last.action, 'Disconnect');
  return { ...common, stoppedAt: final.stoppedAt, active: last.from.value.active.elements };
}

function streamBatch(required) {
  return {
    async load() {
      const spec = await specification('execution', 'StreamBatch');
      return {
        ...spec,
        config: spec.config + '\nCONSTANT Required = ' + (required ? 'TRUE' : 'FALSE') + '\n',
      };
    },
    choices({ value, out }) {
      if (value.finished) return [];
      const items = value.itemState.range;
      const start = items.indexOf('pending') + 1;
      const next = items.indexOf('loading') + 1;
      if (!start && !next) return out.filter(e => e.action === 'FinishBatch');
      // NOTE(@kitten): A loader takes every key before returning one ordered vector.
      if (next) {
        if (start) return out.filter(e => e.action === 'StartLoader(' + start + ')');
        return out.filter(
          e =>
            e.action === 'ResolveOk(' + next + ',FALSE)' ||
            e.action === 'FailNonNull(' + next + ',TRUE)',
        );
      }
      // NOTE(@kitten): Independent field gates can settle in any order.
      return out.filter(
        e =>
          (items.every(item => item === 'pending') && e.action === 'StartLoader(1)') ||
          e.action.startsWith('ResolveOk(') ||
          e.action.startsWith('FailNonNull('),
      );
    },
    translate(path) {
      const last = path.at(-1);
      assert.equal(last.action, 'FinishBatch');
      const {
        loaderNullAt,
        emittedPrefix,
        terminalErrorAt,
        stagedChild,
        emittedStagedChildren,
        itemState,
      } = last.to.value;
      const common = { required, emittedPrefix, terminalErrorAt };
      if (path[0].action.startsWith('StartLoader('))
        return { ...common, nulls: [...loaderNullAt.range] };
      const steps = path.slice(0, -1).map(({ from, to }) => {
        const states = to.value.itemState.range;
        const index = states.findIndex((state, i) => state !== from.value.itemState.range[i]);
        assert.ok(index >= 0);
        return {
          index,
          fail: states[index] !== 'ok',
          // NOTE(@kitten): Already settled resolvers no longer own a live signal.
          signals: states.map((state, i) =>
            state === 'pending' || state === 'cancelled' ? to.value.signalAborted.range[i] : null,
          ),
        };
      });
      return {
        ...common,
        steps,
        errors: itemState.range.flatMap((state, i) => (state === 'nullableErr' ? [i] : [])),
        child: stagedChild.range[0],
        published: emittedStagedChildren.elements.includes(1),
      };
    },
    minPaths: required ? 55 : 80,
    minEdges: required ? 88 : 111,
  };
}

function cursorChoices({ value, out }) {
  // NOTE(@kitten): A turn between releases lets queued child work drain.
  if (value.drainPending) return out.filter(edge => edge.action === 'Drain');
  return out.filter(({ action, to }) => {
    if (
      action === 'SettlePull("itemAsyncChildFail")' &&
      value.activeTickets.elements.includes('child')
    )
      return false;
    // NOTE(@kitten): A real iterator needs an explicit final pull for exhaustion.
    return !action.startsWith('SettlePull("item') || to.value.pulls > value.pulls;
  });
}

function cursorPlan(path) {
  const steps = [];
  for (const [i, edge] of path.entries()) {
    if (edge.action === 'Drain') continue;
    const next = path[i + 1];
    const { pulls, returnCalls, completed } = (next?.action === 'Drain' ? next : edge).to.value;
    const action = /^SettlePull\("([a-zA-Z]+)"\)$/.exec(edge.action)?.[1] ?? edge.action;
    steps.push({ action, pulls, returnCalls, completed });
  }
  const end = path.at(-1).to.value;
  assert.ok(end.completed && !end.pullInFlight);
  return { steps, listAlive: end.listAlive };
}

function registrationChoices({ value, out }) {
  if (value.attempted) return [];
  if (value.stage !== 'planned')
    return out.filter(edge =>
      ['parseSource', 'validateDocument', 'planOperations'].includes(edge.action),
    );
  if (value.digest === 'pending')
    return out.filter(
      edge => edge.action.startsWith('seedCache(') || edge.action.startsWith('verifyDigest('),
    );
  if (value.digest === 'mismatch')
    return out.filter(edge => edge.action === 'request("registered")');
  return out.filter(edge =>
    value.published ? edge.action.startsWith('request(') : edge.action === 'publish',
  );
}

function registrationPlan(path) {
  const { seeded, prepared, digest, published, servedKind, served, servedCached } =
    path.at(-1).to.value;
  return { seeded, prepared, digest, published, kind: servedKind, served, servedCached };
}

function batchSignalChoices({ value, out }) {
  if (value.phase === 'done') return [];
  if (value.phase === 'calling') {
    if (value.disconnected) return out.filter(e => e.action === 'BatchResolve');
    if (!value.parentAlive.range[0]) return out.filter(e => e.action === 'BatchResolve');
    return out.filter(
      e => e.action === 'BatchResolve' || e.action === 'CancelParent(1)' || e.action === 'Disconnect',
    );
  }
  if (value.phase === 'loop') {
    if (value.loopIdx === 4) return out.filter(e => e.action === 'FinalizeShared');
    if (value.loopIdx === 1) {
      return out.filter(e =>
        ['ProcessRow("syncOk")', 'ProcessRow("syncFail")', 'ProcessRow("pending")'].includes(
          e.action,
        ),
      );
    }
    if (value.loopIdx === 2) {
      return out.filter(e =>
        ['ProcessRow("syncOk")', 'ProcessRow("pending")'].includes(e.action),
      );
    }
    return out.filter(e => e.action === 'ProcessRow("pending")');
  }
  const pending = value.pendingRows.elements;
  const first = pending[0];
  return out.filter(e => {
    if (e.action === 'Disconnect' && pending.length === 1) return true;
    if (e.action === 'CancelParent(1)' && value.parentAlive.range[0] && pending.includes(1))
      return true;
    if (e.action === 'SettlePendingRow(' + first + ',FALSE)') return true;
    if (e.action === 'SettlePendingRow(' + first + ',TRUE)' && pending.length > 1) return true;
    return false;
  });
}

function batchSignalPlan(path) {
  const preEvents = [];
  const rowOutcomes = [];
  const pendingSteps = [];
  for (const edge of path) {
    const { action, to } = edge;
    const v = to.value;
    if (v.phase === 'calling') {
      if (action.startsWith('CancelParent(')) {
        preEvents.push({
          action: 'CancelParent',
          parent: Number(action.slice(13, -1)),
          sharedAborted: v.sharedAborted,
          rowAborted: [...v.rowAborted.range],
        });
      } else if (action === 'Disconnect') {
        preEvents.push({
          action: 'Disconnect',
          sharedAborted: v.sharedAborted,
          rowAborted: [...v.rowAborted.range],
        });
      }
    } else if (action.startsWith('ProcessRow(')) {
      rowOutcomes.push(action.slice(12, -2));
    } else if (action === 'FinalizeShared') {
      pendingSteps.push({
        action: 'FinalizeShared',
        sharedAborted: v.sharedAborted,
        rowAborted: [...v.rowAborted.range],
        checkRow: v.rowState.range.map(s => s === 'pending' || s === 'dead'),
      });
    } else if (
      action.startsWith('SettlePendingRow(') ||
      action.startsWith('CancelParent(') ||
      action === 'Disconnect'
    ) {
      let step;
      if (action.startsWith('SettlePendingRow(')) {
        const [r, fail] = action.slice(17, -1).split(',');
        step = { action: 'SettlePendingRow', row: Number(r), failParent: fail === 'TRUE' };
      } else if (action.startsWith('CancelParent(')) {
        step = { action: 'CancelParent', parent: Number(action.slice(13, -1)) };
      } else {
        step = { action: 'Disconnect' };
      }
      pendingSteps.push({
        ...step,
        sharedAborted: v.sharedAborted,
        rowAborted: [...v.rowAborted.range],
        checkRow: v.rowState.range.map(s => s === 'pending' || s === 'dead'),
      });
    }
  }
  return { preEvents, rowOutcomes, pendingSteps };
}

const deadlineListProfiles = new Set([
  'beginList(FALSE,FALSE,FALSE,FALSE,FALSE)',
  'beginList(TRUE,FALSE,FALSE,FALSE,TRUE)',
  'beginList(FALSE,TRUE,TRUE,FALSE,FALSE)',
  'beginList(TRUE,TRUE,FALSE,TRUE,TRUE)',
]);

function deadlineChoices({ value, out }) {
  if (value.state === 'closed') return [];
  if (value.state === 'new') return out.filter(e => e.action.startsWith('start('));
  if (!value.executing) {
    if (value.ticks >= 2) return out.filter(e => e.action === 'expire');
    return out.filter(
      e =>
        e.action === 'beginExecution' ||
        (value.mode === 'incremental' && e.action === 'tick'),
    );
  }
  if (!value.firstFieldDone) return out.filter(e => e.action === 'finishField');
  if (!value.listStarted) {
    return out.filter(
      e =>
        deadlineListProfiles.has(e.action) ||
        e.action === 'close' ||
        (value.mode === 'subscription' && e.action === 'complete'),
    );
  }
  if (!value.listStopped && value.admitted < 2) {
    if (!value.listRead) {
      if (value.admitted === 0) {
        return out.filter(e => e.action === 'readListEntry(FALSE,"none")');
      }
      return out.filter(
        e =>
          e.action === 'readListEntry(TRUE,"none")' ||
          (!value.loadableList && e.action === 'readListEntry(FALSE,"throw")') ||
          (!value.loadableList && e.action === 'readListEntry(FALSE,"none")'),
      );
    }
    return out.filter(
      e =>
        e.action === 'admitListEntry("none")' ||
        (value.admitted === 0 &&
          value.pendingSibling &&
          (e.action === 'admitListEntry("lazy")' || e.action === 'admitListEntry("promise")')),
    );
  }
  if (value.ticks >= 2) return out.filter(e => e.action === 'expire');
  if (value.mode === 'incremental' && !value.initial)
    return out.filter(e => e.action === 'firstPayload');
  return out.filter(e => e.action === 'complete' || e.action === 'close');
}

function deadlinePlan(path) {
  const end = path.at(-1).to.value;
  const read1 = path.find(e => e.action.startsWith('readListEntry(') && e.from.value.admitted === 1);
  const crossesDeadline = read1 ? read1.action.startsWith('readListEntry(TRUE,') : false;
  const readFailure = read1 ? /"([a-z]+)"/.exec(read1.action)[1] : 'none';
  return {
    mode: end.mode,
    executing: end.executing,
    listStarted: end.listStarted,
    listRequired: end.listRequired,
    itemRequired: end.itemRequired,
    loadableList: end.loadableList,
    genericList: end.genericList,
    pendingSibling: end.pendingStarted,
    crossesDeadline,
    readFailure,
    childPending: end.childPending,
    expired: end.expired,
    disconnect: end.disconnect,
    listNulled: end.listNulled,
    rootNulled: end.rootNulled,
  };
}

function incrementalLifecycleChoices({ value, out }) {
  if (value.wireDone) return [];
  if (value.initialState === 'running') {
    return out.filter(
      e =>
        e.action === 'InitialEmit' ||
        (!value.streamFirst && e.action === 'TripFieldErrorLimitPreInitial'),
    );
  }
  if (!value.started) {
    return out.filter(e => e.action === 'Request' || (!value.streamFirst && e.action === 'Return'));
  }
  if (value.fieldErrorLimit) return out.filter(e => e.action === 'CompleteLimit');
  if (value.deadline) return out.filter(e => e.action === 'CompleteTimedOut');
  if (value.deferState === 'queued') return out.filter(e => e.action === 'StartDeferA');
  if (value.otherState === 'queued') return out.filter(e => e.action === 'StartOther');
  if (value.streamState === 'queued' && value.streamFirst)
    return out.filter(e => e.action === 'StartStream');
  if (value.deferState === 'running') {
    return out.filter(
      e =>
        e.action === 'SettleDeferA("ok")' ||
        e.action === 'SettleDeferA("fail")' ||
        (value.streamFirst && e.action === 'SettleDeferA("timeout")') ||
        (!value.streamFirst && e.action === 'TripFieldErrorLimitPostInitial'),
    );
  }
  if (value.streamState === 'queued' && !value.streamFirst && value.deferState === 'ok') {
    return out.filter(e => e.action === 'StartStream');
  }
  if (value.streamInFlight) {
    return out.filter(
      e =>
        e.action === 'SettleStream("bufEmptyEnd")' ||
        (value.deferState === 'ok' &&
          (e.action === 'SettleStream("bufSourceErr")' ||
            e.action === 'SettleStream("bufItemWithChild")')) ||
        (!value.streamFirst && e.action === 'SettleStream("bufFailedBatchWithChild")'),
    );
  }
  if (value.otherState === 'running') {
    if (
      value.flushState === 'idle' &&
      value.deferState === 'ok' &&
      value.streamState === 'bufItemWithChild'
    ) {
      return out.filter(e => e.action === 'ArmFlushWindow' || e.action === 'DeadlineExpire');
    }
    if (value.flushState === 'armed') return out.filter(e => e.action === 'FlushFire');
    return out.filter(e => e.action === 'SettleOther');
  }
  if (!value.demand) return out.filter(e => e.action === 'Request');
  return out.filter(e => e.action === 'Publish');
}

function incrementalLifecyclePlan(path) {
  const end = path.at(-1).to.value;
  const actions = path.map(e => e.action);
  if (actions.includes('TripFieldErrorLimitPreInitial')) {
    return {
      kind: 'preLimit',
      streamFirst: end.streamFirst,
      deferOutcome: 'none',
      streamOutcome: null,
      useFlush: false,
      deadline: false,
      returnEarly: false,
      syncDeferFail: false,
    };
  }
  const deferAction = actions.find(a => a.startsWith('SettleDeferA('));
  const streamAction = actions.find(a => a.startsWith('SettleStream('));
  const deferOutcome = deferAction ? /"([a-zA-Z]+)"/.exec(deferAction)[1] : 'none';
  const streamOutcome = streamAction ? /"([a-zA-Z]+)"/.exec(streamAction)[1] : null;
  const syncDeferFail =
    !end.streamFirst &&
    deferOutcome === 'fail' &&
    !actions.includes('ArmFlushWindow') &&
    !actions.includes('DeadlineExpire') &&
    !actions.includes('TripFieldErrorLimitPostInitial');
  return {
    kind: actions.includes('TripFieldErrorLimitPostInitial') ? 'postLimit' : 'normal',
    streamFirst: end.streamFirst,
    deferOutcome,
    streamOutcome,
    useFlush: actions.includes('ArmFlushWindow') || syncDeferFail,
    deadline: actions.includes('DeadlineExpire'),
    returnEarly: actions.includes('Return'),
    syncDeferFail,
  };
}
