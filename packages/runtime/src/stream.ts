// @ref LLP 0016#scope
import type { GraphQLResult } from '@gqqql/execution';
import { formatError } from '@gqqql/errors';
import type { ResultFormatter } from './format';
import { framesPerTurn, yieldToHost } from './transport';
import { maskResult } from './masking';

type Chunk = Uint8Array<ArrayBuffer>;
const done = { done: true, value: undefined } as const;
let encoder: TextEncoder | undefined;

export function encodeChunk(text: string): Chunk {
  return (encoder ??= new TextEncoder()).encode(text);
}

export function streamBody(
  chunks: AsyncIterable<Chunk>,
  signal: AbortSignal,
): ReadableStream<Chunk> {
  const iterator = chunks[Symbol.asyncIterator]();
  let frames = 0;
  let closed = false;
  let abort: () => void;

  function stop(): boolean {
    if (closed) return false;
    closed = true;
    signal.removeEventListener('abort', abort);
    return true;
  }

  return new ReadableStream<Chunk>(
    {
      start(controller) {
        abort = () => {
          if (!stop()) return;
          controller.close();
          void iterator.return?.().catch(() => undefined);
        };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      },
      async pull(controller) {
        try {
          const chunk = await iterator.next();
          if (closed) return;
          if (chunk.done) {
            stop();
            controller.close();
          } else {
            controller.enqueue(chunk.value);
            if (++frames === framesPerTurn) {
              frames = 0;
              await yieldToHost();
            }
          }
        } catch (error) {
          if (stop()) {
            controller.error(error);
            void iterator.return?.().catch(() => undefined);
          }
        }
      },
      async cancel() {
        if (stop()) await iterator.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

// @ref LLP 0018#execution-and-delivery
export function detach(source: AsyncIterator<unknown>): void {
  void source.return?.().catch(() => undefined);
}

export function prepend<T>(initial: T, source?: AsyncIterator<T>): AsyncIterableIterator<T> {
  let first = true;
  let closed = false;
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (closed) return Promise.resolve(done);
      if (first) {
        first = false;
        return Promise.resolve({ done: false, value: initial });
      }
      return source?.next() ?? Promise.resolve(done);
    },
    async return() {
      if (!closed) {
        closed = true;
        if (source) detach(source);
      }
      return done;
    },
  };
}

export function subscriptionEvents(
  source: AsyncIterator<GraphQLResult>,
  format?: ResultFormatter,
  maskPhase?: string,
  abort?: () => void,
): AsyncIterableIterator<Chunk> {
  let closed = false;
  let complete = false;

  function cleanup() {
    if (!abort) return source.return?.();
    abort();
    detach(source);
  }

  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (closed) return done;
      if (complete) {
        closed = true;
        // NOTE(@kitten): The empty data line dispatches the named EventSource event.
        return { done: false, value: encodeChunk('event: complete\ndata:\n\n') };
      }
      let result: IteratorResult<GraphQLResult>;
      try {
        result = await source.next();
      } catch (cause) {
        if (closed) return done;
        complete = true;
        try {
          void cleanup()?.catch(() => undefined);
        } catch {}
        const failure = {
          errors: [formatError({ message: 'The subscription source failed.', cause })],
        };
        return {
          done: false,
          value: nextEvent(format ? format(failure) : maskPhase ? maskResult(failure) : failure),
        };
      }
      if (closed) return done;
      if (result.done) {
        closed = true;
        return { done: false, value: encodeChunk('event: complete\ndata:\n\n') };
      }
      const value = result.value;
      return {
        done: false,
        value: nextEvent(
          format
            ? format(value)
            : maskPhase && value.errors?.length
              ? maskResult(value, maskPhase)
              : value,
        ),
      };
    },
    async return() {
      if (!closed) {
        closed = true;
        // NOTE(@kitten): Abort before a generator can queue return behind a blocked pull.
        if (!complete) await cleanup();
      }
      return done;
    },
  };
}

function nextEvent(result: GraphQLResult): Chunk {
  return encodeChunk('event: next\ndata: ' + JSON.stringify(result) + '\n\n');
}
