// @ref LLP 0010#execution-and-validation-decisions
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import fc from 'fast-check';
import { vi } from 'vitest';
import { createFetchHandler } from '@gqqql/runtime/fetch';
import { post } from './runtime-fetch.mjs';
import { deferredPromise } from '../helpers/deferred';
import { createGraphQL } from '@gqqql/runtime';
import { matrix } from '../harness/property.mjs';
import { byNextTurn, closeQuietly, pending } from './execution-turn.mjs';

export function deliveryProperties({ property }) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(`
    type Query { rows: [Item] }
    type Mutation { save: Item }
    type Subscription { event: Item }
    type Item { id: Int b: Int c: Int more: [Int!]! }
  `);

  const rules = matrix({
    operation: ['query', 'mutation', 'subscription'],
    named: [false, true],
    defer: [true, false],
    enabled: [true, false],
  });
  property({
    name: 'operation incremental validation',
    states: ['root', 'nested', 'duplicate'],
    examples: rules.examples,
    arbitrary: rules.arbitrary,
    draws: 0,
    predicate({ operation, named, defer, enabled }, observe) {
      const name = defer ? 'defer' : 'stream';
      const directive = '@' + name + '(if:' + enabled + ', label:"L")';
      const field = { query: 'rows', mutation: 'save', subscription: 'event' }[operation];
      const fragment = defer ? '... ' + directive + ' { id }' : 'more ' + directive;
      const source =
        operation +
        ' Op { ' +
        field +
        ' { ' +
        (named ? '...Piece' : fragment) +
        ' } }' +
        (named ? ' fragment Piece on Item { ' + fragment + ' }' : '');
      const nested = api.validate(schema, api.parse(source));
      observe(
        'nested',
        nested.map(e => e.message),
      );
      assert.deepEqual(
        nested.map(e => e.message),
        operation === 'subscription' && enabled
          ? ['Directive @' + name + ' must be disabled in a subscription.']
          : [],
      );
      const root = api.validate(
        schema,
        api.parse(operation + ' Op { ... @defer(if:' + enabled + ') { ' + field + ' { id } } }'),
      );
      observe(
        'root',
        root.map(e => e.message),
      );
      assert.deepEqual(
        root.map(e => e.message),
        operation === 'query'
          ? []
          : ['Directive @defer cannot be used on a mutation or subscription root selection.'],
      );
      const duplicate = api.validate(
        schema,
        api.parse('{ rows @stream(label:"L"){ ' + fragment + ' } }'),
      );
      observe(
        'duplicate',
        duplicate.map(e => e.message),
      );
      assert.deepEqual(
        duplicate.map(e => e.message),
        ['Incremental directive labels must be unique.'],
      );
    },
  });

  const routes = matrix({
    maxPending: [0, 1, 2, Infinity],
    first: [0, 1, 3],
    async: [false, true],
  });
  property({
    name: 'operation nested deliveries',
    states: ['initial', 'items', 'deferred', 'completed', 'assembled'],
    examples: routes.examples.map(row => [row, 3]),
    arbitrary: fc.tuple(routes.arbitrary, fc.integer({ min: 1, max: 8 })),
    axes: ([{ maxPending, first, async }, count]) => ({
      maxPending: Number.isFinite(maxPending) ? maxPending : 'inf',
      first,
      async,
      relation: count <= first ? 'initial' : count <= 4 ? 'short' : 'long',
    }),
    draws: 16,
    async predicate([{ maxPending, first, async }, count], observe) {
      const expected = Array.from({ length: count }, (_, i) => ({ id: i, b: i + 10, c: i + 20 }));
      const document = api.parse(`{
        result:rows @stream(initialCount:${first},label:"Rows") {
          id ... @defer(label:"B") { b ... @defer(label:"C"){ c } }
        }
      }`);
      const root = {
        rows: expected.map(row => (async ? { ...row, b: Promise.resolve(row.b) } : row)),
      };
      const stream = await api.executeIncrementally({ schema, document, root }, { maxPending });
      const delivered = [];
      const announced = new Set();
      const active = new Map();
      function receive(payload) {
        assert.equal(payload.errors, undefined);
        if (payload.data) {
          observe('initial', payload.data.result.length);
          delivered.push(...payload.data.result.map(row => ({ ...row })));
        }
        for (const patch of payload.incremental ?? []) {
          assert.equal(patch.errors, undefined);
          const target = active.get(patch.id);
          assert.ok(target, 'Patch without an earlier pending entry');
          if (patch.items) {
            observe('items', patch.subPath);
            assert.equal(target.label, 'Rows');
            assert.deepEqual(target.path, ['result']);
            assert.deepEqual(patch.subPath, [delivered.length]);
            delivered.push(...patch.items.map(row => ({ ...row })));
          } else {
            const index = target.path[1];
            observe('deferred', [target.label, index]);
            assert.deepEqual(target.path, ['result', index]);
            const row = delivered[index];
            assert.ok(row);
            assert.ok(Object.hasOwn(patch.data, target.label.toLowerCase()));
            for (const [key, value] of Object.entries(patch.data)) {
              assert.ok(!Object.hasOwn(row, key));
              row[key] = value;
            }
          }
        }
        for (const notice of payload.pending ?? []) {
          assert.ok(!announced.has(notice.id));
          announced.add(notice.id);
          active.set(notice.id, notice);
        }
        for (const entry of payload.completed ?? []) {
          observe('completed', entry.id);
          assert.equal(entry.errors, undefined);
          assert.ok(active.delete(entry.id));
        }
        if ('hasNext' in payload) assert.equal(payload.hasNext, active.size > 0);
      }
      if ('next' in stream) {
        try {
          for (let i = 0; ; i++) {
            assert.ok(i <= 3 * count + 2, 'Nonterminating stream');
            const read = await byNextTurn(stream.next());
            assert.notEqual(read, pending);
            if (read.done) break;
            receive(read.value);
          }
        } finally {
          await closeQuietly(stream);
        }
      } else receive(stream);
      observe('assembled', delivered);
      assert.equal(active.size, 0);
      assert.deepEqual(delivered, expected);
      if (maxPending === 0) assert.equal(announced.size, 0);
      if (maxPending === Infinity) assert.equal(announced.size, 2 * count + Number(count > first));
    },
  });

  // @ref LLP 0018#execution-and-delivery
  const staged = api.schemaFromSDL(`
    type Query { blocked: Item rows: [Item] numbers: [Int] strict: [Item!] }
    type Item { id: Int late: Int required: Int! nested: Item }
  `);
  const folds = matrix({
    stage: ['initial', 'defer', 'stream'],
    required: [false, true],
    nested: [true, false],
  });
  property({
    name: 'incremental unpublished deadline',
    states: ['blocked', 'frames', 'fold', 'skipped'],
    ...folds,
    draws: 0,
    async predicate({ stage, required, nested }, observe) {
      const field = required ? 'required' : 'late';
      const groups = '... @defer { ' + field + ' } ... @defer { other:late }';
      const selection = nested ? 'nested { ' + groups + ' }' : groups;
      const rows = 'rows ' + (stage === 'stream' ? '@stream' : '') + ' { id ' + selection + ' }';
      const query =
        stage === 'initial'
          ? '{ blocked { id } ' + rows + ' }'
          : '{ blocked { ... @defer { id } } ' +
            (stage === 'defer' ? '... @defer { ' + rows + ' }' : rows) +
            ' }';
      const gate = deferredPromise();
      const controller = new AbortController();
      let waiting = 0,
        skipped = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const runner = api.createRunner({
          schema: staged,
          incremental: { flushWindowMs: 500 },
          security: { deadlines: { queryMs: 10 } },
          root: { blocked: { wait: true }, rows: [{ id: 7, nested: {} }] },
          plainResolvers: {
            'Item.id': row => {
              if (!row.wait) return Promise.resolve(row.id);
              waiting++;
              return gate.promise;
            },
            'Item.late': () => ++skipped,
            'Item.required': () => ++skipped,
          },
        });
        const text = createFetchHandler(runner)(
          post({ query }, 'text/event-stream', controller.signal),
        ).then(response => response.text());
        const before = await byNextTurn(text);
        observe('blocked', waiting);
        assert.equal(before, pending);
        assert.equal(waiting, 1);
        await vi.advanceTimersByTimeAsync(10);
        const result = await byNextTurn(text);
        assert.notEqual(result, pending);
        const frames = events(result);
        observe('frames', frames);
        assert.equal(frames.length, stage === 'initial' ? 1 : 2);
        const last = frames.at(-1);
        let row, errors;
        if (stage === 'initial') {
          assert.deepEqual(last.data.blocked, { id: null });
          row = last.data.rows[0];
          errors = last.errors;
        } else {
          assert.equal(last.hasNext, false);
          assert.equal(last.pending, undefined);
          const ids = frames[0].pending.map(p => p.id);
          assert.equal(ids.length, 2);
          assert.deepEqual(
            last.completed,
            ids.map(id => ({ id })),
          );
          const blocked = last.incremental.find(p => p.data?.id === null);
          assert.ok(blocked);
          const patch = last.incremental.find(p => p !== blocked);
          row = stage === 'stream' ? patch.items[0] : patch.data.rows[0];
          errors = [...blocked.errors, ...patch.errors];
        }
        observe('fold', row);
        const value = required ? null : { late: null, other: null };
        assert.deepEqual(
          row,
          nested ? { id: 7, nested: value } : required ? null : { id: 7, ...value },
        );
        const path = nested ? ['rows', 0, 'nested'] : ['rows', 0];
        assert.deepEqual(
          errors.map(e => e.path),
          [['blocked', 'id'], [...path, field], ...(required ? [] : [[...path, 'other']])],
        );
        assert.ok(errors.every(e => e.extensions.code === 'OPERATION_TIMEOUT'));
        observe('skipped', skipped);
        assert.equal(skipped, 0);
      } finally {
        controller.abort();
        gate.resolve(1);
        vi.useRealTimers();
      }
    },
  });

  const budgets = matrix({
    bound: ['maxFieldErrors', 'maxResponseNodes'],
    initial: [false, true],
    source: ['array', 'iterator', 'async'],
  });
  property({
    name: 'incremental shared limit',
    states: ['request', 'abort', 'close'],
    ...budgets,
    draws: 0,
    async predicate({ bound, initial, source }, observe) {
      const field = bound === 'maxFieldErrors';
      const values = field ? ['bad', 'bad', 3, 4] : [1, 2, 3, 4];
      let closes = 0;
      const numbers =
        source === 'array'
          ? values
          : {
              [source === 'async' ? Symbol.asyncIterator : Symbol.iterator]() {
                const iterator = values.values();
                return {
                  next: () =>
                    source === 'async' ? Promise.resolve(iterator.next()) : iterator.next(),
                  return() {
                    closes++;
                    return { done: true };
                  },
                };
              },
            };
      const runner = api.createRunner({
        schema: staged,
        root: { numbers, blocked: { id: 1 } },
        security: { limits: { [bound]: field ? 1 : 4 } },
        incremental: { flushWindowMs: 500 },
      });
      const query =
        '{ numbers @stream(initialCount:' + (initial ? 3 : 1) + ') blocked { ... @defer { id } } }';
      const controller = new AbortController();
      try {
        const text = await byNextTurn(
          createFetchHandler(runner)(post({ query }, 'text/event-stream', controller.signal)).then(
            response => response.text(),
          ),
        );
        assert.notEqual(text, pending);
        const frames = events(text);
        observe('request', frames);
        const error = {
          message: 'GraphQL operation exceeds ' + bound + '.',
          extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
        };
        observe('abort', frames.at(-1));
        if (initial) {
          assert.deepEqual(frames, [{ data: null, errors: [error] }]);
        } else {
          assert.equal(frames.length, 2);
          const [first, last] = frames;
          assert.deepEqual(first.data, { numbers: [field ? null : 1], blocked: {} });
          assert.equal(first.pending.length, 2);
          assert.deepEqual(last, {
            hasNext: false,
            completed: first.pending.map(({ id }) => ({ id, errors: [error] })),
          });
        }
        observe('close', closes);
        assert.equal(closes, Number(source !== 'array'));
      } finally {
        controller.abort();
      }
    },
  });

  const tails = matrix({ fault: ['source', 'item', 'none'], earlyReturn: [true, false] });
  property({
    name: 'incremental asynchronous lookahead',
    states: ['first', 'buffered', 'suffix', 'terminal', 'closed'],
    examples: tails.examples.flatMap(route => [
      [route, 3],
      [route, 65],
      [route, 66],
    ]),
    arbitrary: fc.tuple(tails.arbitrary, fc.integer({ min: 2, max: 76 })),
    axes: ([{ fault, earlyReturn }, count]) => ({
      fault,
      earlyReturn,
      band: count < 64 ? 'under' : count <= 66 ? String(count) : 'over',
    }),
    draws: 6,
    async predicate([{ fault, earlyReturn }, count], observe) {
      let pulls = 0,
        closed = 0;
      const strict = {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          const i = pulls++;
          if (i < count) return { value: { required: Promise.resolve(i) } };
          if (fault === 'source') throw new Error('read failed');
          if (fault === 'item') return { value: { required: Promise.resolve(null) } };
          return { done: true };
        },
        async return() {
          closed++;
          throw new Error('cleanup failed');
        },
      };
      const output = await api.executeIncrementally({
        schema: staged,
        document: api.parse('{ list:strict @stream { required } }'),
        root: { strict },
      });
      try {
        const initial = (await byNextTurn(output.next())).value;
        const [{ id }] = initial.pending;
        assert.deepEqual(initial.data.list, []);
        assert.equal(pulls, 0);
        const first = (await byNextTurn(output.next())).value;
        observe('first', first);
        assert.equal(first.hasNext, true);
        assert.equal(first.incremental[0].items[0].required, 0);
        assert.equal(pulls, 1);
        await turn();
        await turn();
        observe('buffered', pulls);
        assert.equal(pulls, Math.min(count + 1, 65));
        if (earlyReturn) {
          if (fault === 'none' && pulls > count) {
            assert.equal((await byNextTurn(output.return())).done, true);
          } else await assert.rejects(byNextTurn(output.return()), /^Error: cleanup failed$/);
        } else {
          let offset = 1;
          for (let batch = 0; ; batch++) {
            assert.ok(batch < 2, 'Missing final completion');
            const frame = (await byNextTurn(output.next())).value;
            observe('suffix', frame);
            const patch = frame.incremental?.[0];
            if (patch) {
              assert.equal(patch.id, id);
              assert.deepEqual(patch.subPath, [offset]);
              assert.equal(patch.errors, undefined);
              assert.deepEqual(
                patch.items.map(x => x.required),
                Array.from({ length: Math.min(64, count - offset) }, (_, i) => offset + i),
              );
              offset += patch.items.length;
            }
            if (!frame.hasNext) {
              observe('terminal', frame.completed);
              assert.equal(offset, count);
              const errorPath = fault === 'source' ? ['list'] : ['list', count, 'required'];
              assert.equal(frame.completed.length, 1);
              assert.equal(frame.completed[0].id, id);
              assert.deepEqual(
                frame.completed[0].errors?.map(e => e.path),
                fault === 'none' ? undefined : [errorPath],
              );
              break;
            }
            await turn();
            await turn();
          }
          assert.equal(pulls, count + 1);
        }
        assert.equal((await byNextTurn(output.next())).done, true);
        observe('closed', closed);
        assert.equal(closed, Number(fault !== 'none' || pulls <= count));
      } finally {
        await closeQuietly(output);
      }
    },
  });

  const eventLists = matrix({
    failure: ['read', 'item'],
    count: [0, 2],
    stream: ['none', 'false', 'variable'],
  });
  property({
    name: 'incremental subscription list isolation',
    states: ['event', 'next', 'cleanup'],
    ...eventLists,
    draws: 0,
    async predicate({ failure, count, stream }, observe) {
      let closed = 0;
      const more = {
        [Symbol.iterator]() {
          throw new Error('wrong protocol');
        },
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            async next() {
              if (i < count) return { value: i++ };
              if (failure === 'read') throw new Error('read failed');
              return { value: null };
            },
            async return() {
              closed++;
              throw new Error('cleanup failed');
            },
          };
        },
      };
      async function* source() {
        yield { event: { more } };
        yield { event: { more: [1, 2] } };
      }
      const query =
        stream === 'none'
          ? 'subscription { event { more } }'
          : stream === 'false'
            ? 'subscription { event { more @stream(if: false) } }'
            : 'subscription ($on: Boolean! = false) { event { more @stream(if: $on) } }';
      const document = api.parse(query);
      assert.deepEqual(api.validate(schema, document), []);
      const output = await api.subscribe({
        schema,
        document,
        variables: stream === 'variable' ? { on: false } : undefined,
        subscribeResolvers: { 'Subscription.event': source },
      });
      try {
        const first = (await byNextTurn(output.next())).value;
        observe('event', first);
        assert.equal(first.data.event, null);
        assert.deepEqual(
          first.errors.map(e => e.path),
          [failure === 'read' ? ['event', 'more'] : ['event', 'more', count]],
        );
        const second = (await byNextTurn(output.next())).value;
        observe('next', second);
        assert.deepEqual(second.data.event.more, [1, 2]);
        assert.equal(second.errors, undefined);
        assert.equal((await byNextTurn(output.next())).done, true);
        observe('cleanup', closed);
        assert.equal(closed, 1);
      } finally {
        await closeQuietly(output);
      }
    },
  });
}

function events(text) {
  return text
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
}
