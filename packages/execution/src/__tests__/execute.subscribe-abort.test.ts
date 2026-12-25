// @ref LLP 0009#subscription-source-failures
import { buildTestSchema } from '../../../../verification/helpers/schema';
import { parse } from '@gqqql/query-parser';
import { setImmediate as turn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { subscribe } from '../index';

const schema = buildTestSchema('type Query { a: Int } type Subscription { tick: Int }');
const document = parse('subscription { tick }');

it('settles on an abort while the source is opening and closes it if it opens later', async () => {
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
  const late = {
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: close }),
  };
  let open!: (source: typeof late) => void;
  const opening = new Promise<typeof late>(resolve => (open = resolve));
  const controller = new AbortController();
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());

  const result = subscribe({
    schema,
    document,
    signal: controller.signal,
    subscribeResolvers: { 'Subscription.tick': () => opening },
  });
  controller.abort();
  expect(await result).toEqual({ errors: [{ message: 'Subscription was aborted.' }] });

  open(late);
  await turn();
  expect(close).toHaveBeenCalledOnce();
});
