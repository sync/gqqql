// @ref LLP 0010#scope
import type { GraphQLResult, IncrementalPayload } from '@gqqql/execution';
import { maskDelivery } from './masking';
import { encodeChunk, subscriptionEvents } from './stream';

type Chunk = Uint8Array<ArrayBuffer>;
const done = { done: true, value: undefined } as const;
type Resolve = (result: IteratorResult<Chunk>) => void;
type Reject = (error: unknown) => void;

const invalidBoundary = /[^a-zA-Z0-9'()+_,.\/:? -]/;
const headers = '\r\nContent-Type: application/json; charset=utf-8\r\n\r\n';

/** Encodes GraphQL results or incremental payloads as multipart response bytes. */
export function encodeMultipart(
  payloads: AsyncIterable<GraphQLResult | IncrementalPayload>,
  boundary = '-',
): AsyncIterableIterator<Chunk> {
  return encodeFrames(payloads, false, boundary);
}

/** Encodes incremental payloads as a stream of server-sent events. */
export function encodeIncrementalEventStream(
  payloads: AsyncIterable<IncrementalPayload>,
): AsyncIterableIterator<Chunk> {
  return encodeFrames(payloads, false);
}

/** Streams subscription results as server-sent events named `next` and `complete`. */
export function encodeSubscriptionEventStream(
  results: AsyncIterable<GraphQLResult>,
): AsyncIterableIterator<Chunk> {
  return queuedFrames(
    subscriptionEvents(results[Symbol.asyncIterator](), undefined, 'execution'),
    chunk => chunk,
  );
}

export function encodeFrames(
  payloads: AsyncIterable<GraphQLResult | IncrementalPayload>,
  mask: boolean,
  boundary?: string,
): AsyncIterableIterator<Chunk> {
  return queuedFrames(
    payloads[Symbol.asyncIterator](),
    (payload, delimiter, started, last) => {
      const json = JSON.stringify(mask ? maskDelivery(payload) : payload);
      // NOTE(@kitten): Emit the next boundary with the current part.
      return encodeChunk(
        delimiter === undefined
          ? `data: ${json}\n\n`
          : `${started ? '' : delimiter}${headers}${json}\r\n${delimiter}${last ? '--\r\n' : ''}`,
      );
    },
    boundary,
  );
}

function queuedFrames<Payload extends object>(
  input: AsyncIterator<Payload>,
  encode: (
    payload: Payload,
    delimiter: string | undefined,
    started: boolean,
    last: boolean,
  ) => Chunk,
  boundary?: string,
): AsyncIterableIterator<Chunk> {
  let delimiter: string | undefined;
  let last = false;
  let stopped = false;
  let active: Resolve | undefined;
  let failure: Reject | undefined;
  let waiting: { resolve: Resolve; reject: Reject }[] | undefined;

  function finish() {
    stopped = true;
    active = failure = undefined;
    if (waiting) for (const waiter of waiting) waiter.resolve(done);
    waiting = undefined;
  }

  async function closeInput() {
    try {
      await input.return?.();
    } catch {}
  }

  async function read() {
    if (stopped) return;

    const resolve = active!;
    const reject = failure!;
    const started = delimiter !== undefined;
    let pulling = false;
    try {
      if (last) {
        stopped = true;
        // NOTE(@kitten): The response is complete, so cleanup can neither delay nor fail it.
        void closeInput();
        resolve(done);
        finish();
        return;
      }
      if (!started && boundary !== undefined) {
        if (
          !boundary ||
          boundary.length > 70 ||
          invalidBoundary.test(boundary) ||
          boundary.endsWith(' ')
        ) {
          throw new TypeError('Invalid multipart boundary');
        }
        delimiter = '--' + boundary;
      }
      pulling = true;
      const result = await input.next();
      pulling = false;
      if (stopped) return;
      if (result.done) {
        resolve(started ? { value: encodeChunk('--\r\n'), done: false } : done);
        finish();
        return;
      }
      const payload = result.value;
      last = delimiter !== undefined && (!('hasNext' in payload) || !payload.hasNext);
      resolve({ value: encode(payload, delimiter, started, last), done: false });
    } catch (error) {
      if (!stopped) {
        stopped = true;
        try {
          const closing = input.return?.();
          // NOTE(@kitten): A blocked return can outlive a rejected pull.
          if (pulling) void closing?.catch(() => undefined);
          else await closing;
        } catch {}
      }
      reject(error);
      finish();
      return;
    }
    active = failure = undefined;
    const next = waiting?.shift();
    if (next) request(next.resolve, next.reject);
  }

  function request(resolve: Resolve, reject: Reject) {
    if (active) {
      (waiting ??= []).push({ resolve, reject });
      return;
    }
    active = resolve;
    failure = reject;
    // NOTE(@kitten): Let the consumer cancel before entering a blocked generator.
    queueMicrotask(read);
  }

  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return stopped ? Promise.resolve(done) : new Promise<IteratorResult<Chunk>>(request);
    },
    async return() {
      if (!stopped) {
        active?.(done);
        finish();
        await input.return?.();
      }
      return done;
    },
  };
}
