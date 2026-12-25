import { createRequest, makeOperation } from '@urql/core';
import { makeFetchSource } from '@urql/core/internal';
import { expect, test } from 'vitest';
import { toAsyncIterable } from 'wonka';
import type { IncrementalPayload } from '@gqqql/execution';
import {
  encodeIncrementalEventStream,
  encodeMultipart,
  encodeSubscriptionEventStream,
} from '../response';

const initialData = {
  viewer: { friends: [{ name: 'Zoë', profile: { handle: 'zoe' } }] },
};
const deferredData = {
  viewer: { friends: [{ name: 'Zoë', profile: { handle: 'zoe', bio: 'First\nline' } }] },
};
const finalData = {
  viewer: { friends: [...deferredData.viewer.friends, { name: 'Inez', profile: null }] },
};

const payloads: readonly IncrementalPayload[] = [
  {
    data: initialData,
    pending: [{ id: 'profile', path: ['viewer', 'friends', 0], label: 'Profile' }],
    hasNext: true,
  },
  {
    pending: [{ id: 'friends', path: ['viewer', 'friends'], label: 'Friends' }],
    incremental: [{ id: 'profile', subPath: ['profile'], data: { bio: 'First\nline' } }],
    completed: [{ id: 'profile' }],
    hasNext: true,
  },
  {
    incremental: [{ id: 'friends', subPath: [1], items: [{ name: 'Inez', profile: null }] }],
    completed: [{ id: 'friends' }],
    extensions: { delivered: true },
    hasNext: false,
  },
];

const transports = [
  {
    contentType: 'multipart/mixed; boundary="graphql-part"',
    encode: (source: AsyncIterable<IncrementalPayload>) => encodeMultipart(source, 'graphql-part'),
  },
  { contentType: 'text/event-stream', encode: encodeIncrementalEventStream },
];

function bodyFrom(chunks: AsyncIterable<Uint8Array<ArrayBuffer>>) {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() {
        await iterator.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

test.each(transports)(
  'urql assembles incremental $contentType responses',
  async ({ contentType, encode }) => {
    let pulls = 0;
    async function* source() {
      for (const payload of payloads) {
        pulls++;
        yield payload;
      }
    }

    const url = 'https://example.test/graphql';
    const request = createRequest('{ viewer { friends { name profile { handle bio } } } }', {});
    const operation = makeOperation('query', request, {
      url,
      requestPolicy: 'network-only',
      fetch: async () =>
        new Response(bodyFrom(encode(source())), {
          headers: { 'Content-Type': contentType },
        }),
    });
    const results = toAsyncIterable(makeFetchSource(operation, url, {}));
    const snapshots = [];
    for await (const { data, hasNext, extensions, error } of results) {
      expect(error).toBeUndefined();
      snapshots.push({ data, hasNext, extensions });
      expect(pulls).toBe(snapshots.length);
    }
    expect(snapshots).toEqual([
      { data: initialData, hasNext: true, extensions: undefined },
      { data: deferredData, hasNext: true, extensions: undefined },
      { data: finalData, hasNext: false, extensions: { delivered: true } },
    ]);
  },
);

test.each(transports)(
  'allows cancellation before the next $contentType pull',
  async ({ encode }) => {
    for (const stage of ['initial', 'queued', 'sequential']) {
      let pulls = 0;
      async function* source() {
        for (const payload of payloads) {
          pulls++;
          yield payload;
        }
      }
      const output = encode(source());
      const pending = output.next();
      if (stage === 'sequential') await pending;
      const queued = output.next();
      if (stage === 'queued') await pending;
      await output.return!();
      expect((await queued).done).toBe(true);
      expect(pulls).toBe(stage === 'initial' ? 0 : 1);
    }
  },
);

test.each(transports)('cancelling $contentType returns its source iterator', async ({ encode }) => {
  let returned = false;
  async function* source() {
    try {
      yield* payloads;
    } finally {
      returned = true;
    }
  }

  const reader = bodyFrom(encode(source())).getReader();
  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  expect(returned).toBe(true);
});

test.each(transports)(
  'cancelling $contentType interrupts a blocked payload read',
  async ({ encode }) => {
    let started!: () => void;
    const reading = new Promise<void>(resolve => {
      started = resolve;
    });
    let returned = 0;
    const source: AsyncIterable<IncrementalPayload> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            started();
            return new Promise(() => {});
          },
          async return() {
            returned++;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const output = encode(source);
    const pending = Promise.all([output.next(), output.next()]);
    await reading;
    expect(await output.return!()).toEqual({ done: true, value: undefined });
    expect(await pending).toEqual([{ done: true }, { done: true }]);
    await output.return!();
    expect(returned).toBe(1);
  },
);

test('serialises concurrent SSE reads and preserves frame order', async () => {
  let reads = 0;
  let release!: (result: IteratorResult<IncrementalPayload>) => void;
  let start!: () => void;
  const started = new Promise<void>(resolve => {
    start = resolve;
  });
  const first = new Promise<IteratorResult<IncrementalPayload>>(resolve => {
    release = resolve;
  });
  const output = encodeIncrementalEventStream({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          reads++;
          if (reads === 1) {
            start();
            return first;
          }
          return reads === 2
            ? { value: payloads[1], done: false }
            : { value: undefined, done: true };
        },
      };
    },
  });

  const results = Promise.all([output.next(), output.next(), output.next()]);
  await started;
  expect(reads).toBe(1);
  release({ value: payloads[0], done: false });
  expect(await results).toEqual([
    { value: new TextEncoder().encode(`data: ${JSON.stringify(payloads[0])}\n\n`), done: false },
    { value: new TextEncoder().encode(`data: ${JSON.stringify(payloads[1])}\n\n`), done: false },
    { value: undefined, done: true },
  ]);
});

test('queued multipart reads close the source after the terminal part without another pull', async () => {
  let closed = 0;
  async function* source() {
    try {
      yield payloads[0];
      yield payloads[2];
      throw new Error('Read past terminal part');
    } finally {
      closed++;
    }
  }
  const output = encodeMultipart(source(), 'part');
  const [first, last, done] = await Promise.all([output.next(), output.next(), output.next()]);
  const decoder = new TextDecoder();
  expect(decoder.decode(first.value)).toMatch(/^--part\r\n/);
  expect(decoder.decode(last.value)).toMatch(/\r\n--part--\r\n$/);
  expect(done.done).toBe(true);
  expect(closed).toBe(1);
});

test('multipart closes a truncated sequence once and propagates source failures', async () => {
  async function* source(fail: boolean) {
    yield payloads[0];
    if (fail) throw new Error('Failed');
  }
  const truncated = encodeMultipart(source(false));
  await truncated.next();
  expect(new TextDecoder().decode((await truncated.next()).value)).toBe('--\r\n');
  expect((await truncated.next()).done).toBe(true);
  const failed = encodeMultipart(source(true));
  await failed.next();
  await expect(failed.next()).rejects.toThrow('Failed');
  expect((await failed.next()).done).toBe(true);
});

test('invalid multipart boundaries close the source without a pull', async () => {
  let closed = 0;
  const output = encodeMultipart(
    {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            throw new Error('Unexpected pull');
          },
          async return() {
            closed++;
            return { done: true, value: undefined };
          },
        };
      },
    },
    'bad\r\nboundary',
  );
  await expect(output.next()).rejects.toThrow('Invalid multipart boundary');
  expect((await output.next()).done).toBe(true);
  expect(closed).toBe(1);
});

test('a failed pull rejects only the active read even when cleanup fails', async () => {
  let closed = 0;
  const frames = encodeIncrementalEventStream({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          throw new Error('pull');
        },
        async return() {
          closed++;
          throw new Error('cleanup');
        },
      };
    },
  });
  const active = frames.next();
  const waiting = frames.next();
  await expect(active).rejects.toThrow('pull');
  expect((await waiting).done).toBe(true);
  expect(closed).toBe(1);
});

test('subscription SSE serializes pulls, masks source failures and sends complete once', async () => {
  let pulls = 0;
  let closes = 0;
  const output = encodeSubscriptionEventStream({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (++pulls === 1) return { value: { data: { name: 'hello' } }, done: false };
          throw new Error('private');
        },
        async return() {
          closes++;
          throw new Error('cleanup');
        },
      };
    },
  });
  const frames = await Promise.all([output.next(), output.next(), output.next(), output.next()]);
  const decoder = new TextDecoder();
  expect(frames.map(frame => (frame.done ? null : decoder.decode(frame.value)))).toEqual([
    'event: next\ndata: {"data":{"name":"hello"}}\n\n',
    'event: next\ndata: {"errors":[{"message":"Internal server error.","extensions":{"code":"INTERNAL_SERVER_ERROR"}}]}\n\n',
    'event: complete\ndata:\n\n',
    null,
  ]);
  expect(pulls).toBe(2);
  expect(closes).toBe(1);
});

test('subscription SSE cancellation interrupts pending reads and closes the source once', async () => {
  let start!: () => void;
  const started = new Promise<void>(resolve => {
    start = resolve;
  });
  let closes = 0;
  const output = encodeSubscriptionEventStream({
    [Symbol.asyncIterator]() {
      return {
        next() {
          start();
          return new Promise(() => {});
        },
        async return() {
          closes++;
          return { done: true, value: undefined };
        },
      };
    },
  });
  const pending = Promise.all([output.next(), output.next()]);
  await started;
  await output.return!();
  expect(await pending).toEqual([{ done: true }, { done: true }]);
  await output.return!();
  expect(closes).toBe(1);
});

test('subscription SSE finishes an empty stream and closes a producer on encoding failure', async () => {
  async function* empty() {}
  const events = encodeSubscriptionEventStream(empty());
  expect(new TextDecoder().decode((await events.next()).value)).toBe('event: complete\ndata:\n\n');
  expect((await events.next()).done).toBe(true);

  let closed = false;
  async function* invalid() {
    try {
      yield { data: { id: BigInt(1) } };
    } finally {
      closed = true;
    }
  }
  const failed = encodeSubscriptionEventStream(invalid());
  const first = failed.next();
  const second = failed.next();
  await expect(first).rejects.toBeInstanceOf(TypeError);
  expect((await second).done).toBe(true);
  expect(closed).toBe(true);
});

test.each(transports)(
  'urql requires explicit subPath to place multi-item stream patches over $contentType',
  async ({ contentType, encode }) => {
    const withSubPath: readonly IncrementalPayload[] = [
      {
        data: { numbers: [1] },
        pending: [{ id: '0', path: ['numbers'] }],
        hasNext: true,
      },
      {
        incremental: [{ id: '0', subPath: [1], items: [2, 3] }],
        hasNext: true,
      },
      {
        incremental: [{ id: '0', subPath: [3], items: [4, 5] }],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ];
    const withoutSubPath: readonly IncrementalPayload[] = [
      {
        data: { numbers: [1] },
        pending: [{ id: '0', path: ['numbers'] }],
        hasNext: true,
      },
      {
        incremental: [{ id: '0', items: [2, 3] }],
        completed: [{ id: '0' }],
        hasNext: false,
      },
    ];

    async function collect(sourcePayloads: readonly IncrementalPayload[]) {
      async function* source() {
        for (const payload of sourcePayloads) yield payload;
      }
      const url = 'https://example.test/graphql';
      const operation = makeOperation('query', createRequest('{ numbers }', {}), {
        url,
        requestPolicy: 'network-only',
        fetch: async () =>
          new Response(bodyFrom(encode(source())), {
            headers: { 'Content-Type': contentType },
          }),
      });
      const out = [];
      for await (const { data, hasNext, error } of toAsyncIterable(
        makeFetchSource(operation, url, {}),
      )) {
        expect(error).toBeUndefined();
        out.push({ data, hasNext });
      }
      return out;
    }

    expect(await collect(withSubPath)).toEqual([
      { data: { numbers: [1] }, hasNext: true },
      { data: { numbers: [1, 2, 3] }, hasNext: true },
      { data: { numbers: [1, 2, 3, 4, 5] }, hasNext: false },
    ]);
    // NOTE(@kitten): urql does not implicitly append omitted-subPath stream items.
    expect(await collect(withoutSubPath)).toEqual([
      { data: { numbers: [1] }, hasNext: true },
      { data: { 0: 2, 1: 3, numbers: [1] }, hasNext: false },
    ]);
  },
);
