// @ref LLP 0009#executor
import type { ExecutionResult } from './response';
import { pending, type PromiseOrValue } from './resolvers';
import { hasTimeout } from './deadline';

const done = { done: true, value: undefined } as const;

export function isSourceStream(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === 'function'
  );
}

export type CleanupListener = (cleanup: Promise<unknown>) => void;

// @ref LLP 0010#execution-and-validation-decisions
export function closeIterator(
  iterator: Iterator<unknown> | AsyncIterator<unknown>,
  onCleanup?: CleanupListener,
): void {
  let cleanup: Promise<unknown>;
  try {
    const result = iterator.return?.();
    if (!pending(result)) return;
    cleanup = Promise.resolve(result);
  } catch (cause) {
    cleanup = Promise.reject(cause);
  }
  void cleanup.catch(() => undefined);
  onCleanup?.(cleanup);
}

export interface AbortSource {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: 'abort', abort: () => void, options: { once: true }): void;
  removeEventListener(type: 'abort', abort: () => void): void;
}

export function onAbort(source: AbortSource | undefined, abort: () => void): void {
  if (source?.aborted) abort();
  else source?.addEventListener('abort', abort, { once: true });
}

export class StreamCancellation implements AbortSource {
  #active?: (() => void) | Set<() => void>;
  #controller?: AbortController;
  #aborted = false;
  #reason?: unknown;

  get aborted(): boolean {
    return this.#aborted;
  }
  get reason(): unknown {
    return this.#aborted && this.#reason === undefined ? this.signal.reason : this.#reason;
  }

  get signal(): AbortSignal {
    if (!this.#controller) {
      this.#controller = new AbortController();
      if (this.aborted) this.#controller.abort(this.#reason);
    }
    return this.#controller.signal;
  }

  addEventListener(_type: 'abort', abort: () => void): void {
    const active = this.#active;
    if (!active) this.#active = abort;
    else if (typeof active !== 'function') active.add(abort);
    else if (active !== abort) this.#active = new Set([active, abort]);
  }

  removeEventListener(_type: 'abort', abort: () => void): void {
    const active = this.#active;
    if (active === abort) this.#active = undefined;
    else if (active && typeof active !== 'function') active.delete(abort);
  }

  abort(reason?: unknown): void {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#reason = reason;
    const active = this.#active;
    this.#active = undefined;
    this.#controller?.abort(reason);
    if (typeof active === 'function') active();
    else if (active) for (const abort of active) abort();
  }
}

export interface StageSignalHolder {
  stageSignal?: StreamCancellation;
  stageAborted?: boolean;
  stageReason?: unknown;
  readonly deliverySignal?: StreamCancellation;
}

export function abortStageHolder(holder: StageSignalHolder | undefined, reason?: unknown): void {
  if (!holder || holder.stageAborted) return;
  holder.stageAborted = true;
  const { deliverySignal } = holder;
  holder.stageReason = deliverySignal?.aborted ? deliverySignal.reason : reason;
  holder.stageSignal?.abort(reason);
}

type Result = IteratorResult<ExecutionResult>;
interface Read {
  resolve(result: Result): void;
  reject(error: unknown): void;
  next: Read | undefined;
  outcome: undefined | Result | { error: unknown };
}

export function responseStream(
  source: AsyncIterable<unknown>,
  execute: (
    event: unknown,
    cancellation: StreamCancellation,
    deadline?: number,
  ) => PromiseOrValue<ExecutionResult>,
  parent?: AbortSignal,
  deadlineMs = Infinity,
): AsyncIterableIterator<ExecutionResult> {
  const iterator = source[Symbol.asyncIterator]();
  const signal = parent && AbortSignal.any([parent]);
  const cancellation = new StreamCancellation();
  let exhausted = false;
  let yielding = false;
  let head: Read | undefined;
  let tail: Read | undefined;
  let pulling: Read | undefined;

  let closing: Promise<typeof done> | undefined;

  function close(): Promise<typeof done> {
    if (!closing) {
      let settle!: (outcome: Promise<typeof done>) => void;
      // NOTE(@kitten): Closing the source can close this stream again.
      closing = new Promise(resolve => (settle = resolve));
      settle(stop());
    }
    return closing;
  }

  async function stop(): Promise<typeof done> {
    signal?.removeEventListener('abort', abort);
    cancellation.abort(signal?.reason);
    while (head) {
      head.resolve(done);
      const current = head;
      head = current.next;
      current.next = undefined;
    }

    tail = pulling = undefined;
    if (!exhausted) await iterator.return?.();
    return done;
  }

  function abort(): void {
    void close().catch(() => undefined);
  }

  function publish(): void {
    yielding = false;
    if (!head?.outcome || cancellation.aborted) return;

    const current = head;
    const result = head.outcome;
    head = current.next;
    if (!head) tail = undefined;
    if ('error' in result) {
      try {
        current.reject(result.error);
      } finally {
        abort();
      }
      return;
    }
    current.resolve(result);
    if (result.done || hasTimeout(result.value)) abort();
    else if (head) {
      // NOTE(@kitten): The consumer may return before the next buffered delivery.
      yielding = true;
      queueMicrotask(publish);
    }
  }

  function finish(read: Read, outcome: Read['outcome']): void {
    read.outcome = outcome;
    if (read === head && !yielding) publish();
  }

  function receive(result: IteratorResult<unknown>): void {
    const read = pulling;
    if (!read) return;
    try {
      if (result.done) {
        exhausted = true;
        finish(read, done);
        return;
      }
      pulling = read.next;
      if (pulling) queueMicrotask(pull);
      const deadline = deadlineMs === Infinity ? undefined : performance.now() + deadlineMs;
      const value = execute(result.value, cancellation, deadline);
      if (pending(value)) {
        Promise.resolve(value).then(
          value => finish(read, { done: false, value }),
          error => finish(read, { error }),
        );
      } else finish(read, { done: false, value });
    } catch (error) {
      finish(read, { error });
    }
  }

  function failed(error: unknown): void {
    if (pulling) finish(pulling, { error });
  }

  function pull(): void {
    if (!pulling) return;
    try {
      Promise.resolve(iterator.next()).then(receive, failed);
    } catch (error) {
      failed(error);
    }
  }

  onAbort(signal, abort);

  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (cancellation.aborted) return Promise.resolve(done);
      return new Promise<Result>((resolve, reject) => {
        const read: Read = { resolve, reject, next: undefined, outcome: undefined };
        if (tail) tail.next = read;
        else head = read;
        tail = read;
        if (!pulling) {
          pulling = read;
          queueMicrotask(pull);
        }
      });
    },
    return: close,
    async throw(cause) {
      await close().catch(() => undefined);
      throw cause;
    },
  };
}
