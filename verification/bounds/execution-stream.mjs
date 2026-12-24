// @ref LLP 0010#execution-and-validation-decisions
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { vi } from 'vitest';
import { createGraphQL } from '@gqqql/runtime';
import { createFetchHandler } from '@gqqql/runtime/fetch';
import { deferredPromise } from '../helpers/deferred';
import { byNextTurn, closeQuietly, pending } from './execution-turn.mjs';

export function executionStreamProperties({ property }) {
  const api = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = api.schemaFromSDL(
    'scalar Key type Query { before: Int kept: Int lookup(id: Key!): Int items: [Int] }',
  );

  property({
    name: 'execution deferred deadline',
    states: ['initial', 'expiry', 'publication', 'cleanup'],
    arbitrary: fc.tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 10 })),
    examples: [
      [0, 0],
      [1, 1],
      [2, 0],
    ],
    async predicate([prefix, overrun], observe) {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      const calls = [];
      let pulls = 0;
      let closed = 0;
      const items = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          return pulls > prefix ? { done: true } : { done: false, value: ++pulls };
        },
        return() {
          closed++;
          return { done: true };
        },
      };
      const controller = new AbortController();
      try {
        const run = createFetchHandler(
          api.createRunner({
            schema,
            root: { before: 1, kept: 2, items },
            security: { deadlines: { queryMs: 10 } },
            plainResolvers: {
              'Query.lookup': () => {
                calls.push('lookup');
                return 3;
              },
            },
            scalars: new Map([
              [
                'Key',
                {
                  coerceLiteral(_, variables) {
                    calls.push('coerce');
                    clock.mockReturnValue(10 + overrun);
                    return variables.key;
                  },
                },
              ],
            ]),
          }),
        );
        const query =
          'query($key: Int! = 7) { before ... @defer { kept late:lookup(id:{key:$key}) } items @stream(initialCount:' +
          prefix +
          ') }';
        const response = await run(
          new Request('https://example.invalid', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
            body: JSON.stringify({ query }),
            signal: controller.signal,
          }),
        );
        assert.equal(response.status, 200);
        const text = await byNextTurn(response.text());
        assert.notEqual(text, pending);
        const frames = text
          .trim()
          .split('\n\n')
          .map(event => JSON.parse(event.slice(6)));
        const [initial] = frames;
        observe('initial', initial);
        assert.deepEqual(initial.data, {
          before: 1,
          items: Array.from({ length: prefix }, (_, i) => i + 1),
        });
        assert.equal(initial.hasNext, true);
        assert.equal(initial.errors, undefined);
        assert.deepEqual(
          initial.pending.map(entry => entry.path),
          [[], ['items']],
        );
        const [{ id: defer }, { id: stream }] = initial.pending;
        assert.notEqual(defer, stream);
        observe('expiry', calls);
        assert.deepEqual(calls, ['coerce']);
        observe('publication', frames.slice(1));
        const timeout = path => ({
          message: 'The GraphQL operation deadline was exceeded.',
          extensions: { code: 'OPERATION_TIMEOUT' },
          path,
        });
        assert.deepEqual(frames.slice(1), [
          {
            hasNext: false,
            incremental: [
              { id: defer, data: { kept: 2, late: null }, errors: [timeout(['late'])] },
            ],
            completed: [{ id: defer }, { id: stream, errors: [timeout(['items', prefix])] }],
          },
        ]);
        observe('cleanup', { pulls, closed });
        assert.equal(pulls, prefix);
        assert.equal(closed, 1);
      } finally {
        controller.abort();
        clock.mockRestore();
      }
    },
  });

  const listSchema = api.schemaFromSDL('type Query { loose: [Int] strict: [Int!] }');
  const stops = ['exhausted', 'source', 'nullable', 'required'];
  property({
    name: 'execution stream boundaries',
    states: ['announced', 'patch', 'completion', 'closed'],
    arbitrary: fc.tuple(
      fc.constantFrom(...stops),
      fc.integer({ min: 0, max: 70 }),
      fc.integer({ min: 0, max: 4 }),
    ),
    axes: ([stop, length, prefix]) => ({
      stop,
      band: length === 0 ? '0' : length < 63 ? 'under' : length <= 64 ? String(length) : 'over',
      prefix: prefix === 0 ? '0' : prefix === 1 ? '1' : 'multi',
    }),
    examples: stops.flatMap(stop => [
      [stop, 0, 0],
      [stop, 63, 1],
      [stop, 64, 2],
      [stop, 65, 0],
    ]),
    async predicate([stop, length, prefix], observe) {
      const field = stop === 'required' ? 'strict' : 'loose';
      const index = prefix + length;
      const values = Array.from({ length: index }, (_, i) => i);
      let calls = 0;
      let closed = 0;
      const source = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          const i = calls++;
          if (i < index) return { done: false, value: i };
          if (i === index) {
            if (stop === 'source') throw new Error('source failed');
            if (stop !== 'exhausted') return { done: false, value: 2147483648 };
          }
          if (i === index + 1) return { done: false, value: i };
          return { done: true };
        },
        return() {
          closed++;
          throw new Error('cleanup failed');
        },
      };
      const output = await api.executeIncrementally({
        schema: listSchema,
        document: api.parse('{ list:' + field + ' @stream(initialCount:' + prefix + ') }'),
        root: { [field]: source },
      });
      try {
        const first = await byNextTurn(output.next());
        const initial = first?.value;
        observe('announced', { pending: initial?.pending, calls });
        assert.equal(initial?.hasNext, true);
        assert.equal(initial.errors, undefined);
        assert.deepEqual(initial.data.list, values.slice(0, prefix));
        assert.equal(initial.pending.length, 1);
        const [{ id, path }] = initial.pending;
        assert.deepEqual(path, ['list']);
        assert.equal(calls, prefix);
        const invalid = ['Expected a result value of type "Int".', ['list', index]];
        if (stop === 'nullable') values.push(null, index + 1);
        const errors = entry => (entry.errors ?? []).map(({ message, path }) => [message, path]);
        for (let start = prefix; ; start += 64) {
          const frame = (await byNextTurn(output.next()))?.value;
          const items = values.slice(start, start + 64);
          const final = items.length < 64;
          observe('patch', frame);
          assert.equal(frame?.hasNext, !final);
          assert.equal(frame.pending, undefined);
          assert.equal(frame.incremental?.length ?? 0, Number(items.length > 0));
          if (items.length) {
            const [patch] = frame.incremental;
            assert.equal(patch.id, id);
            assert.deepEqual(patch.subPath, [start]);
            assert.deepEqual(patch.items, items);
            assert.deepEqual(errors(patch), items.includes(null) ? [invalid] : []);
          }
          if (final) {
            observe('completion', frame.completed);
            assert.equal(frame.completed?.length, 1);
            assert.equal(frame.completed[0].id, id);
            assert.deepEqual(
              errors(frame.completed[0]),
              stop === 'required'
                ? [invalid]
                : stop === 'source'
                  ? [['source failed', ['list']]]
                  : [],
            );
            break;
          }
          assert.equal(frame.completed, undefined);
        }
        assert.equal((await byNextTurn(output.next()))?.done, true);
        if (stop === 'required' || stop === 'source') {
          await assert.rejects(byNextTurn(output.return()), /^Error: cleanup failed$/);
        } else assert.equal((await byNextTurn(output.return()))?.done, true);
        observe('closed', { calls, closed });
        assert.equal(calls, values.length + 1);
        assert.equal(closed, Number(stop === 'required' || stop === 'source'));
      } finally {
        await closeQuietly(output);
      }
    },
  });

  const parentSchema = api.schemaFromSDL('type Query { box: Box } type Box { n:Int! items:[Int] }');
  property({
    name: 'execution streams beside a failed defer',
    states: ['pending', 'streamed', 'failed', 'closed'],
    arbitrary: fc.tuple(
      fc.integer({ min: 1, max: 6 }),
      fc.integer({ min: 0, max: 4 }),
      fc.boolean(),
    ),
    examples: [
      [1, 0, false],
      [2, 1, true],
      [3, 0, true],
      [3, 0, false],
    ],
    async predicate([width, prefix, failFirst], observe) {
      const gate = deferredPromise();
      const keys = Array.from({ length: width }, (_, i) => 's' + i);
      const pulls = [];
      let closed = 0;
      let started = 0;
      const items = {
        [Symbol.asyncIterator]() {
          const id = pulls.length;
          pulls.push(0);
          return {
            async next() {
              const i = pulls[id]++;
              return i <= prefix ? { done: false, value: i } : { done: true };
            },
            async return() {
              closed++;
              return { done: true, value: undefined };
            },
          };
        },
      };
      const fields = keys.map(key => key + ':items @stream(initialCount:' + prefix + ')');
      const output = await api.executeIncrementally({
        schema: parentSchema,
        document: api.parse('{ box { ... @defer { n } ' + fields.join(' ') + ' } }'),
        root: {
          box: {
            items,
            n() {
              started++;
              return gate.promise;
            },
          },
        },
      });
      try {
        const initial = (await byNextTurn(output.next()))?.value;
        observe('pending', initial);
        assert.equal(initial?.hasNext, true);
        assert.equal(started, 0);
        assert.equal(initial.errors, undefined);
        const published = Object.fromEntries(
          keys.map(key => [key, Array.from({ length: prefix }, (_, i) => i)]),
        );
        assert.deepEqual({ ...initial.data.box }, published);
        assert.deepEqual(
          initial.pending.map(entry => entry.path),
          [['box'], ...keys.map(key => ['box', key])],
        );
        const ids = initial.pending.map(entry => entry.id);
        assert.equal(new Set(ids).size, width + 1);

        if (failFirst) gate.resolve(null);
        const frames = [];
        let read = output.next();
        for (;;) {
          const step = await byNextTurn(read);
          if (step === pending) {
            assert.equal(failFirst, false);
            observe('streamed', frames);
            const completed = frames.flatMap(frame => frame.completed ?? []);
            assert.deepEqual(completed.map(entry => entry.id).toSorted(), ids.slice(1).toSorted());
            gate.resolve(null);
            continue;
          }
          if (step.done) break;
          frames.push(step.value);
          read = output.next();
        }
        assert.equal(started, 1);
        assert.equal(frames.at(-1).hasNext, false);
        const completed = frames.flatMap(frame => frame.completed ?? []);
        observe('failed', completed);
        assert.deepEqual(
          completed
            .map(entry => [entry.id, entry.errors?.map(error => error.path)])
            .toSorted(([a], [b]) => a - b),
          ids.map((id, i) => [id, i === 0 ? [['box', 'n']] : undefined]),
        );
        assert.deepEqual(
          frames
            .flatMap(frame => frame.incremental ?? [])
            .map(entry => [entry.id, entry.items])
            .toSorted(([a], [b]) => a - b),
          ids.slice(1).map(id => [id, [prefix]]),
        );
        observe('closed', { pulls });
        assert.deepEqual(pulls, Array(width).fill(prefix + 2));
        assert.equal(closed, 0, 'a failed defer must not close a stream beside it');
      } finally {
        gate.resolve(null);
        await closeQuietly(output);
      }
    },
  });
}
