import { bench } from 'vitest';
import { matrixOptions, preflight } from './execution-preflight.js';
import { ExecutionDeadline, operationDeadline } from '@gqqql/execution/internal';
import { createGraphQL } from '@gqqql/runtime';

const timeoutModes = ['empty', 'disjoint', 'overlap', 'ordinary'] as const;

function timeoutWorkload(count: number, mode: typeof timeoutModes[number]) {
  const runtime = createGraphQL({ features: { incrementalDelivery: true } });
  const schema = runtime.schemaFromSDL('type Query { rows: [Row] } type Row { id: Int! a: Int! b: Int }');
  const field = mode === 'empty' ? 'b' : 'a';
  const sibling = mode === 'overlap' ? '... @defer { b }' : '';
  const document = runtime.parse('{ rows { id ... @defer { ' + field + ' } ' + sibling + ' } }');
  if (runtime.validate(schema, document).length) throw new Error('Invalid timeout workload.');
  const rows = Array.from({ length: count }, (_, id) => ({ id, a: id + 1, b: id + 2 }));
  const request = { schema, document, root: { rows }, validate: false };
  const run = async () => {
    const deadline = new ExecutionDeadline(undefined, Infinity);
    void deadline.signal;
    const timed = { ...request, [operationDeadline]: deadline };
    const stream = await runtime.executeIncrementally(timed);
    if (!('next' in stream)) throw new Error('Expected staged rows.');
    const initial = await stream.next();
    if (mode !== 'ordinary') deadline.expire();
    const results = [initial.value];
    for await (const payload of stream) results.push(payload);
    return results;
  };
  const pending = Array.from({ length: mode === 'overlap' ? count * 2 : count },
    (_, i) => ({ id: String(i), path: ['rows', i % count] }));
  const initial = { data: { rows: rows.map(({ id }) => ({ id })) }, pending, hasNext: true };
  const errors = (index: number, name = field) => [{
    message: 'The GraphQL operation deadline was exceeded.',
    extensions: { code: 'OPERATION_TIMEOUT' },
    path: ['rows', index, name],
  }];
  const completed = pending.map(({ id }, i) => (
    i >= count || mode === 'empty' ? { id } : { id, errors: errors(i) }
  ));
  const nullable = mode === 'empty' ? pending : pending.slice(count);
  const terminal = nullable.length
    ? { hasNext: false, incremental: nullable.map(({ id }, i) => ({ id, data: { b: null }, errors: errors(i, 'b') })), completed }
    : { hasNext: false, completed };
  const updates = mode === 'ordinary'
    ? [{
      hasNext: false,
      incremental: rows.map(({ id, a }) => ({ id: String(id), data: { a } })),
      completed: rows.map(({ id }) => ({ id: String(id) })),
    }]
    : [terminal];
  return { name: 'defer ' + mode + ' / ' + count, run, expected: [initial, ...updates] };
}

for (const mode of timeoutModes) {
  for (const count of [1, 512]) {
    const { name, run, expected } = timeoutWorkload(count, mode);
    await preflight(name, run, expected, true);
    bench(name, async () => { await run(); }, matrixOptions);
  }
}
