// @ref LLP 0010#scope
import { Kind, type Directive, type TypeRef } from '@gqqql/ast';
import { formatError, type ErrorRecord, type ResponseError } from '@gqqql/errors';
import type { Object as ObjectType, Schema } from '@gqqql/schema/internal';
import type { ArgumentCoercionPlan } from '@gqqql/values';
import { builtinArguments, compileArgumentCoercion } from '@gqqql/values/internal';
import { onAbort, StreamCancellation, type AbortSource } from './stream';
import {
  Engine,
  fieldErrorLimitError,
  isAlive,
  quietCursorStep,
  readCursorValue,
  type CursorStep,
  type ListCursor,
  type Coercion,
  type Position,
} from './engine';
import { expansionBudget, isList, type ExpansionBudget } from './expansion';
import type { ExecutionIntegrationOptions } from './integration';
import { RequestFields, type CollectedFields } from './selection';
import { RecipeScope } from './operation-recipe';
import {
  collectIncrementalFields,
  guardedInputs,
  scopedVariables,
  streamSuppressed,
  type CollectionStop,
  type DeferredSelection,
  type FieldPlan,
  type OperationPlan,
  type SelectionScope,
} from './plan';
import {
  fieldFailure,
  message,
  pending,
  quiet,
  type Arguments,
  type PromiseOrValue,
  type ResolverOptions,
  type ResponsePath,
} from './resolvers';
import type {
  CompletedResult,
  ExecutionResult,
  GraphQLResult,
  IncrementalPatch,
  IncrementalPayload,
  PendingResult,
  SubsequentIncrementalPayload,
} from './response';
import {
  deadlineError,
  deadlineExceeded,
  fieldTimeout,
  hasTimeout,
  operationDeadline,
  type DeadlineOptions,
  ExecutionDeadline,
} from './deadline';
import { FlushSchedule } from './turn';

type Read = CursorStep;
function noop(): void {}
type SourceScope = ListCursor['scope'];
type Selection = ReturnType<typeof collectIncrementalFields>;

const noDeferred: Selection['deferred'] = [];
const defaultMaxPending = Infinity;
const streamBatchSize = 64;
const maxConcurrentStages = 64;
const maxPayloadEntries = 1024;

/** Options controlling incremental delivery inlining, pending ceilings and flush batching. */
export interface IncrementalDeliveryOptions {
  readonly inline?: boolean;
  readonly maxPending?: number;
  readonly flushWindowMs?: number;
}

export interface NormalizedIncrementalOptions {
  readonly inline: boolean;
  readonly maxPending: number;
  readonly flushWindowMs: number | undefined;
}

export function normalizeIncrementalOptions(
  options?: IncrementalDeliveryOptions,
): NormalizedIncrementalOptions {
  const inline = options?.inline === true;
  const maxPending = options?.maxPending ?? defaultMaxPending;
  if (
    typeof maxPending !== 'number' ||
    (maxPending !== Infinity && (!Number.isSafeInteger(maxPending) || maxPending < 0))
  ) {
    throw new RangeError('maxPending must be a non-negative safe integer or Infinity.');
  }

  const flushWindowMs = options?.flushWindowMs;
  if (
    flushWindowMs !== undefined &&
    (typeof flushWindowMs !== 'number' || !Number.isFinite(flushWindowMs) || flushWindowMs < 0)
  ) {
    throw new RangeError('flushWindowMs must be a non-negative finite number.');
  }
  return { inline, maxPending, flushWindowMs };
}

export interface StageSignalHolder {
  stageSignal?: StreamCancellation;
  stageAborted?: boolean;
}

function abortStageHolder(holder: StageSignalHolder | undefined, reason?: unknown): void {
  if (!holder) return;
  holder.stageAborted = true;
  holder.stageSignal?.abort(reason);
}

export interface StageCollector {
  firstWork?: Work;
  works?: Work[];
  signalHolder?: StageSignalHolder;
  boundaryFailed?: ResponsePath;
  owner?: StreamWork<any>;
}

function stagePushWork(stage: StageCollector, work: Work): void {
  if (!stage.firstWork) stage.firstWork = work;
  else (stage.works ??= []).push(work);
}

function discardRead(item: Read): void {
  try {
    if (!item.done) quiet(readCursorValue(item));
  } catch {}
}

interface PayloadRead {
  resolve(result: IteratorResult<IncrementalPayload>): void;
  reject(error: unknown): void;
  next?: PayloadRead;
}

interface WorkResult {
  readonly patch?: IncrementalPatch;
  readonly complete: boolean;
  readonly errors?: readonly ResponseError[];
  readonly invalidate?: ResponsePath;
  readonly timedOut?: boolean;
}

function streamPatch(
  id: string,
  start: number,
  items: unknown[],
  errors?: readonly ResponseError[],
): IncrementalPatch {
  return errors?.length ? { id, subPath: [start], items, errors } : { id, subPath: [start], items };
}

function isPrefix(prefix: ResponsePath, path: ResponsePath): boolean {
  if (prefix.length > path.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== path[i]) return false;
  }
  return true;
}

interface Work {
  readonly kind: 'defer' | 'stream';
  id: string;
  queueOrder: number;
  readonly path: ResponsePath;
  readonly label: string | undefined;
  readonly boundary: ResponsePath;
  readonly cursor?: ListCursor;
  inFlight: boolean;
  pruned: boolean;
  alive(): boolean;
  isSettledComplete(): boolean;
  cancelStage(): void;
  timeout(id: string): WorkResult;
}

class DeferWork<Context> implements Work, StageCollector {
  readonly kind = 'defer';
  id = '';
  queueOrder = 0;
  inFlight = false;
  pruned = false;
  stagedIndexed = false;
  settled = false;
  result?: ExecutionResult;
  firstWork?: Work;
  works?: Work[];
  signalHolder?: StageSignalHolder;
  boundaryFailed?: ResponsePath;
  readonly cursor = undefined;
  activeEngine?: Engine<Context>;

  constructor(
    private readonly delivery: IncrementalDelivery<Context>,
    readonly path: ResponsePath,
    readonly label: string | undefined,
    private readonly selection: DeferredSelection,
    private readonly type: ObjectType,
    private readonly value: unknown,
    private readonly position: Position,
    readonly boundary: ResponsePath,
  ) {}

  alive(): boolean {
    return isAlive(this.position);
  }

  isSettledComplete(): boolean {
    return this.settled;
  }

  finishStage(): void {
    this.activeEngine = undefined;
  }

  cancelStage(): void {
    const engine = this.activeEngine;
    this.activeEngine = undefined;
    abortStageHolder(this.signalHolder, this.delivery.deadlineReason());
    engine?.cancelStage();
  }

  start(): PromiseOrValue<ExecutionResult> {
    return this.delivery.runDeferred(
      this.path,
      this.boundary,
      this.value,
      this.selection.scope,
      this.type,
      this,
    );
  }

  timeout(id: string): WorkResult {
    const fields = this.delivery.collect(this.selection.scope, this.type).fields;
    const errors = fields.map(field => fieldTimeout([...this.path, field.responseKey]));
    if (fields.some(field => !field.nullable)) {
      return { complete: true, errors, invalidate: this.boundary };
    }

    const data: Record<string, unknown> = Object.create(null);
    for (const field of fields) data[field.responseKey] = null;
    return { complete: true, patch: { id, data, errors } };
  }
}

class StreamWork<Context> implements Work {
  readonly kind = 'stream';
  id = '';
  queueOrder = 0;
  inFlight = false;
  queued = false;
  index: number;
  bufferedStart: number;
  bufferedItems: unknown[] = [];
  bufferedErrors?: ResponseError[];
  bufferedStages?: StageCollector[];
  bufferedComplete = false;
  bufferedTerminalErrors?: readonly ResponseError[];
  bufferedInvalidate?: ResponsePath;
  bufferedTimedOut = false;
  pruned = false;
  streamIndexed = false;
  stagedIndexed = false;
  private selfFailed = false;
  timedOut = false;
  pendingRead?: PromiseLike<Read>;
  private activeEngine?: Engine<Context>;
  inFlightStage?: StageCollector;
  private readonly leaf;

  private readonly discardWait = (item: Read, timedOut?: boolean): void => {
    if (
      timedOut &&
      !this.delivery.limitError &&
      (this.timedOut ||
        (!this.pruned && (!this.delivery.cancellation.aborted || this.delivery.deadlineWon)))
    ) {
      discardRead(item);
    } else {
      quietCursorStep(item);
    }
  };

  constructor(
    private readonly delivery: IncrementalDelivery<Context>,
    private readonly field: FieldPlan,
    private readonly type: TypeRef,
    private readonly args: Arguments,
    readonly cursor: ListCursor,
    start: number,
    readonly label: string | undefined,
    readonly path: ResponsePath,
    readonly boundary: ResponsePath,
  ) {
    this.index = start;
    this.bufferedStart = start;
    const named =
      (type.kind === Kind.NonNullType ? type.type : type).kind === Kind.NamedType
        ? field.namedReturnType
        : undefined;
    this.leaf =
      named?.kind === Kind.ScalarType || named?.kind === Kind.EnumType ? named : undefined;
  }

  alive(): boolean {
    return this.selfFailed ? !this.pruned : this.cursor.alive();
  }

  isSettledComplete(): boolean {
    return this.bufferedComplete;
  }

  private finishStage(): void {
    this.activeEngine = undefined;
    this.inFlightStage = undefined;
  }

  cancelStage(): void {
    const engine = this.activeEngine;
    const stage = this.inFlightStage;
    this.activeEngine = undefined;
    this.inFlightStage = undefined;
    abortStageHolder(stage?.signalHolder, this.delivery.deadlineReason());
    engine?.cancelStage();
    if (stage) this.delivery.discardStage(stage);
    this.discardBufferedStages();
  }

  discardBufferedStages(indexed = true): void {
    const stages = this.bufferedStages;
    if (!stages) return;
    this.bufferedStages = undefined;
    if (indexed) this.delivery.deleteStaged(this);
    for (let i = 0; i < stages.length; i++) this.delivery.discardStage(stages[i], false);
  }

  cancelOuterCursor(boundary: ResponsePath): void {
    this.discardBufferedStages();
    if (this.selfFailed) return;
    this.selfFailed = true;
    this.delivery.deleteStream(this);
    this.delivery.release(this.cursor, true, boundary);
  }

  private failSelf(boundary: ResponsePath): void {
    this.cancelOuterCursor(boundary);
    this.delivery.onStreamFailed(boundary, this);
  }

  canReadMore(): boolean {
    return (
      !this.pruned &&
      !this.inFlight &&
      !this.bufferedComplete &&
      !this.delivery.limitError &&
      this.bufferedItems.length < streamBatchSize
    );
  }

  hasBuffered(): boolean {
    return this.bufferedItems.length > 0 || this.bufferedComplete;
  }

  private pushItem(
    value: unknown,
    errors?: readonly ResponseError[],
    stage?: StageCollector,
  ): void {
    if (this.bufferedItems.length === 0) this.bufferedStart = this.index;
    this.bufferedItems.push(value);
    this.index++;
    if (errors?.length) (this.bufferedErrors ??= []).push(...errors);
    if (stage?.firstWork || stage?.signalHolder) {
      if (!this.bufferedStages) {
        this.bufferedStages = [stage];
        this.delivery.addStaged(this);
      } else {
        this.bufferedStages.push(stage);
      }
    }
  }

  private recordSourceFailure(cause: unknown): void {
    this.bufferedComplete = true;
    if (cause === deadlineExceeded || this.delivery.deadline?.expired()) {
      this.timedOut = true;
      this.bufferedTimedOut = true;
      this.bufferedTerminalErrors = [fieldTimeout([...this.path, this.index])];
      return;
    }
    if (!this.delivery.recordFieldError()) {
      this.delivery.onLimit(fieldErrorLimitError);
      this.bufferedTerminalErrors = [this.delivery.limitError!];
      return;
    }
    this.bufferedInvalidate = this.boundary;
    this.bufferedTerminalErrors = [
      formatError({
        message: message(cause),
        coordinate: this.field.coordinate,
        path: this.path,
        cause,
      }),
    ];
    this.failSelf(this.boundary);
  }

  private applySingleResult(result: ExecutionResult, stage: StageCollector): boolean {
    if (this.pruned) {
      this.delivery.discardStage(stage);
      this.clearPendingRead();
      return true;
    }
    if (this.delivery.limitError) {
      this.delivery.discardStage(stage);
      this.bufferedComplete = true;
      this.bufferedTerminalErrors = [this.delivery.limitError];
      return true;
    }
    const { data, errors } = result;
    const timedOut = hasTimeout(result);
    if (data === null) {
      this.delivery.discardStage(stage);
      this.bufferedComplete = true;
      this.bufferedTerminalErrors = errors;
      this.bufferedInvalidate = this.boundary;
      this.bufferedTimedOut = timedOut;
      if (!timedOut) this.failSelf(this.boundary);
      return true;
    }
    this.pushItem(data.item, errors, stage);
    if (timedOut) {
      this.timedOut = true;
      this.bufferedComplete = true;
      this.bufferedTimedOut = true;
      return true;
    }
    return false;
  }

  private applyBatchResult(
    batchStart: number,
    batch: {
      readonly items: unknown[];
      readonly positions: readonly Position[];
      readonly result: ExecutionResult;
    },
    stage: StageCollector,
    exhausted: boolean,
    sourceError: unknown,
    hasSourceError: boolean,
  ): void {
    if (this.pruned) {
      this.delivery.discardStage(stage);
      this.clearPendingRead();
      return;
    }
    if (this.delivery.limitError) {
      this.delivery.discardStage(stage);
      this.clearPendingRead();
      this.bufferedComplete = true;
      this.bufferedTerminalErrors = [this.delivery.limitError];
      return;
    }
    const required = this.type.kind === Kind.NonNullType;
    const { items, positions, result } = batch;
    const pathLen = this.path.length;
    let failedAt = -1;
    if (required) {
      for (let i = 0; i < positions.length; i++) {
        if (positions[i].dead) {
          failedAt = i;
          break;
        }
      }
    }

    if (failedAt >= 0) {
      const cutoff = batchStart + failedAt;
      let patchErrors: ResponseError[] | undefined;
      let terminalErrors: ResponseError[] | undefined;
      let timedOut = false;
      if (result.errors) {
        for (const error of result.errors) {
          const itemIdx = error.path?.[pathLen];
          if (typeof itemIdx === 'number') {
            if (itemIdx < cutoff) {
              (patchErrors ??= []).push(error);
              if (error.extensions === deadlineError.extensions) timedOut = true;
            } else if (itemIdx === cutoff) {
              (terminalErrors ??= []).push(error);
              if (error.extensions === deadlineError.extensions) timedOut = true;
            }
          } else {
            (terminalErrors ??= []).push(error);
            if (error.extensions === deadlineError.extensions) timedOut = true;
          }
        }
      }
      this.delivery.discardStage(stage);
      if (failedAt > 0) {
        if (this.bufferedItems.length === 0) this.bufferedStart = batchStart;
        for (let i = 0; i < failedAt; i++) this.bufferedItems.push(items[i]);
        if (patchErrors?.length) (this.bufferedErrors ??= []).push(...patchErrors);
      }
      this.clearPendingRead();
      this.index = cutoff;
      this.bufferedComplete = true;
      this.bufferedTerminalErrors = terminalErrors;
      this.bufferedInvalidate = this.boundary;
      this.bufferedTimedOut = timedOut;
      if (timedOut) this.timedOut = true;
      else this.failSelf(this.boundary);
      return;
    }

    const timedOut = hasTimeout(result);
    if (this.bufferedItems.length === 0) this.bufferedStart = batchStart;
    for (let i = 0; i < items.length; i++) this.bufferedItems.push(items[i]);
    if (result.errors?.length) (this.bufferedErrors ??= []).push(...result.errors);
    if (stage.firstWork || stage.signalHolder) {
      if (!this.bufferedStages) {
        this.bufferedStages = [stage];
        this.delivery.addStaged(this);
      } else {
        this.bufferedStages.push(stage);
      }
    }
    this.index = batchStart + items.length;

    if (timedOut) {
      this.timedOut = true;
      this.bufferedComplete = true;
      this.bufferedTimedOut = true;
    } else if (hasSourceError) {
      this.recordSourceFailure(sourceError);
    } else if (exhausted) {
      this.bufferedComplete = true;
    }
  }

  private reserveItem(): boolean {
    if (this.delivery.limitError) return false;

    const budget = this.delivery.expansion;
    if (!budget) return true;

    const nested = this.cursor.scope.listDepth > 0 || isList(this.type);
    const error = budget.reserve(this.field, 1, nested ? 1 : 0);
    if (!error) return true;
    this.bufferedComplete = true;
    this.delivery.onLimit(error);
    return false;
  }

  private completeItem(item: Read): PromiseOrValue<boolean> {
    if (this.pruned || this.delivery.cancellation.aborted) {
      quietCursorStep(item);
      this.bufferedComplete = true;
      return true;
    }

    if (item.done) {
      this.bufferedComplete = true;
      return true;
    }

    let value: unknown;
    try {
      value = readCursorValue(item);
    } catch (cause) {
      if (!this.pruned && !this.delivery.cancellation.aborted) {
        this.recordSourceFailure(cause);
      } else {
        this.bufferedComplete = true;
      }
      return true;
    }
    if (this.pruned || this.delivery.cancellation.aborted || !this.reserveItem()) {
      quiet(value);
      this.bufferedComplete = true;
      return true;
    }

    const deadline = this.delivery.deadline;
    if (this.leaf && value == null && this.type.kind !== Kind.NonNullType && !deadline?.expired()) {
      this.pushItem(null);
      return false;
    }
    if (
      this.leaf &&
      value != null &&
      typeof value !== 'object' &&
      typeof value !== 'function' &&
      !deadline?.expired()
    ) {
      try {
        const output = this.delivery.coercion.leaf(this.leaf, value);
        if (!deadline?.expired()) {
          // NOTE(@kitten): Expiry at publication preserves the completed item.
          if (deadline?.expired()) {
            this.pushItem(output, [deadlineError]);
            this.bufferedTimedOut = true;
            this.bufferedComplete = true;
            return true;
          }
          this.pushItem(output);
          return false;
        }
      } catch (cause) {
        value = fieldFailure(cause);
      }
    }

    const stage: StageCollector = { owner: this };
    const engine = this.delivery.createEngine(this.path, this.boundary, stage);
    this.inFlightStage = stage;
    let result: PromiseOrValue<ExecutionResult>;
    try {
      result = engine.runItem(this.field, this.type, this.args, this.index, value);
    } catch (cause) {
      this.inFlightStage = undefined;
      this.delivery.discardStage(stage);
      throw cause;
    }
    if (pending(result)) {
      this.activeEngine = engine;
      return Promise.resolve(result).then(
        settled => {
          this.finishStage();
          return this.applySingleResult(settled, stage);
        },
        cause => {
          this.finishStage();
          this.delivery.discardStage(stage);
          throw cause;
        },
      );
    }
    this.inFlightStage = undefined;
    return this.applySingleResult(result, stage);
  }

  private parkRead(read: PromiseLike<Read>): void {
    const parked = Promise.resolve(read);
    void parked.then(quietCursorStep, noop);
    this.pendingRead = parked;
  }

  private clearPendingRead(): void {
    this.pendingRead = undefined;
  }

  private settleRead(read: PromiseLike<Read>): Promise<void> {
    return Promise.resolve(read).then(
      item => {
        const done = this.completeItem(item);
        return pending(done) ? Promise.resolve(done).then(() => undefined) : undefined;
      },
      cause => {
        if (this.pruned || this.delivery.cancellation.aborted) return;
        this.recordSourceFailure(cause);
      },
    );
  }

  start(): PromiseOrValue<void> | undefined {
    if (!this.canReadMore()) return undefined;

    const deadline = this.delivery.deadline;
    if (this.pendingRead !== undefined) {
      const read = this.pendingRead;
      this.pendingRead = undefined;
      return this.settleRead(read);
    }

    if (!this.cursor.synchronous) {
      let item: PromiseOrValue<Read>;
      try {
        item = this.cursor.read();
        if (this.pruned || this.delivery.cancellation.aborted) {
          if (pending(item)) void Promise.resolve(item).then(quietCursorStep, noop);
          else quietCursorStep(item);
          this.bufferedComplete = true;
          return undefined;
        }
        if (deadline) item = deadline.wait(item, this.discardWait);
        if (pending(item)) return this.settleRead(item);
      } catch (cause) {
        if (this.pruned || this.delivery.cancellation.aborted) {
          this.bufferedComplete = true;
          return undefined;
        }
        this.recordSourceFailure(cause);
        return undefined;
      }
      const done = this.completeItem(item);
      return pending(done) ? Promise.resolve(done).then(() => undefined) : undefined;
    }

    if (this.leaf !== undefined || !this.cursor.bounded) {
      while (this.bufferedItems.length < streamBatchSize) {
        if (!this.cursor.hasRemainder()) {
          this.bufferedComplete = true;
          break;
        }
        let item: PromiseOrValue<Read>;
        try {
          item = this.cursor.read();
          if (this.pruned || this.delivery.cancellation.aborted) {
            if (pending(item)) void Promise.resolve(item).then(quietCursorStep, noop);
            else quietCursorStep(item);
            this.bufferedComplete = true;
            return undefined;
          }
          if (deadline) item = deadline.wait(item, this.discardWait);
          if (pending(item)) {
            if (this.bufferedItems.length > 0) {
              this.parkRead(item);
              return undefined;
            }
            return this.settleRead(item);
          }
        } catch (cause) {
          if (this.pruned || this.delivery.cancellation.aborted) {
            this.bufferedComplete = true;
            return undefined;
          }
          this.recordSourceFailure(cause);
          break;
        }
        const stopped = this.completeItem(item);
        if (pending(stopped)) {
          return Promise.resolve(stopped).then(() => {
            if (!this.bufferedComplete && !this.cursor.hasRemainder()) {
              this.bufferedComplete = true;
            }
          });
        }
        if (stopped) break;
      }
      if (!this.bufferedComplete && !this.pendingRead && !this.cursor.hasRemainder()) {
        this.bufferedComplete = true;
      }
      if (this.bufferedComplete) this.clearPendingRead();
      return undefined;
    }

    const capacity = streamBatchSize - this.bufferedItems.length;
    const rawValues: unknown[] = [];
    let exhausted = false;
    let sourceError: unknown;
    let hasSourceError = false;
    while (rawValues.length < capacity) {
      if (!this.cursor.hasRemainder()) {
        exhausted = true;
        break;
      }
      let item: PromiseOrValue<Read>;
      try {
        item = this.cursor.read();
        if (this.pruned || this.delivery.cancellation.aborted) {
          if (pending(item)) void Promise.resolve(item).then(quietCursorStep, noop);
          else quietCursorStep(item);
          for (const raw of rawValues) quiet(raw);
          this.bufferedComplete = true;
          return undefined;
        }
        if (deadline) item = deadline.wait(item, this.discardWait);
        if (pending(item)) {
          if (rawValues.length > 0) {
            this.parkRead(item);
            break;
          }
          return this.settleRead(item);
        }
      } catch (cause) {
        if (this.pruned || this.delivery.cancellation.aborted) {
          for (const raw of rawValues) quiet(raw);
          this.bufferedComplete = true;
          return undefined;
        }
        sourceError = cause;
        hasSourceError = true;
        exhausted = true;
        break;
      }
      if (this.delivery.cancellation.aborted) {
        quietCursorStep(item);
        for (const raw of rawValues) quiet(raw);
        return undefined;
      }
      if (item.done) {
        exhausted = true;
        break;
      }
      let value: unknown;
      try {
        value = readCursorValue(item);
      } catch (cause) {
        if (this.delivery.cancellation.aborted) {
          for (const raw of rawValues) quiet(raw);
          return undefined;
        }
        sourceError = cause;
        hasSourceError = true;
        exhausted = true;
        break;
      }
      if (this.delivery.cancellation.aborted) {
        quiet(value);
        for (const raw of rawValues) quiet(raw);
        return undefined;
      }
      if (!this.reserveItem()) {
        quiet(value);
        for (const raw of rawValues) quiet(raw);
        return;
      }
      rawValues.push(value);
      if (!this.cursor.hasRemainder()) {
        exhausted = true;
        break;
      }
    }

    if (rawValues.length === 0) {
      if (hasSourceError) this.recordSourceFailure(sourceError);
      else if (exhausted) this.bufferedComplete = true;
      if (this.bufferedComplete) this.clearPendingRead();
      return undefined;
    }

    const batchStart = this.index;
    const stage: StageCollector = { owner: this };
    const engine = this.delivery.createEngine(this.path, this.boundary, stage);
    this.inFlightStage = stage;
    if (hasSourceError && sourceError !== deadlineExceeded && !deadline?.expired()) {
      this.delivery.onBoundaryFailed(this.boundary, stage);
    }
    let run: PromiseOrValue<{
      readonly items: unknown[];
      readonly positions: readonly Position[];
      readonly result: ExecutionResult;
    }>;
    try {
      run = engine.runItems(this.field, this.type, this.args, batchStart, rawValues);
    } catch (cause) {
      this.inFlightStage = undefined;
      this.delivery.discardStage(stage);
      throw cause;
    }
    if (pending(run)) {
      this.activeEngine = engine;
      return Promise.resolve(run).then(
        settled => {
          this.finishStage();
          this.applyBatchResult(batchStart, settled, stage, exhausted, sourceError, hasSourceError);
        },
        cause => {
          this.finishStage();
          this.delivery.discardStage(stage);
          throw cause;
        },
      );
    }
    this.inFlightStage = undefined;
    this.applyBatchResult(batchStart, run, stage, exhausted, sourceError, hasSourceError);
    return undefined;
  }

  drain() {
    const start = this.bufferedStart;
    const items = this.bufferedItems;
    const errors = this.bufferedErrors;
    const stages = this.bufferedStages;
    const complete = this.bufferedComplete;
    const terminalErrors = this.bufferedTerminalErrors;
    const invalidate = this.bufferedInvalidate;
    const timedOut = this.bufferedTimedOut;

    this.queued = false;
    this.bufferedStart = this.index;
    this.bufferedItems = [];
    this.bufferedErrors = undefined;
    this.bufferedStages = undefined;
    if (stages) this.delivery.deleteStaged(this);
    this.bufferedComplete = false;
    this.bufferedTerminalErrors = undefined;
    this.bufferedInvalidate = undefined;
    this.bufferedTimedOut = false;

    return { start, items, errors, stages, complete, terminalErrors, invalidate, timedOut };
  }

  discardBuffered(): void {
    this.pruned = true;
    this.queued = false;
    this.bufferedItems.length = 0;
    this.bufferedErrors = undefined;
    this.bufferedComplete = false;
    this.bufferedTerminalErrors = undefined;
    this.bufferedInvalidate = undefined;
    this.bufferedTimedOut = false;
    this.clearPendingRead();
    this.discardBufferedStages();
  }

  timeout(): WorkResult {
    this.timedOut = true;
    return { complete: true, errors: [fieldTimeout([...this.path, this.index])] };
  }
}

class IncrementalIterator<Context> implements AsyncIterableIterator<IncrementalPayload> {
  private readonly onAdvance = (): void => this.advance();

  constructor(
    private readonly delivery: IncrementalDelivery<Context>,
    private initial: IncrementalPayload | undefined,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<IncrementalPayload> {
    return this;
  }

  next(): Promise<IteratorResult<IncrementalPayload>> {
    if (this.delivery.cancellation.aborted) {
      return this.delivery.hasFatalError()
        ? Promise.reject(this.delivery.takeFatalError())
        : Promise.resolve(end);
    }
    return new Promise<IteratorResult<IncrementalPayload>>((resolve, reject) => {
      this.delivery.enqueueRead({ resolve, reject }, this.onAdvance);
    });
  }

  async return(): Promise<IteratorResult<IncrementalPayload>> {
    this.initial = undefined;
    this.delivery.clearFatalError();
    this.delivery.abort();
    return end;
  }

  private advance(): void {
    if (!this.delivery.hasPendingRead()) return;
    if (this.initial) {
      const value = this.initial;
      this.initial = undefined;
      this.delivery.finishRead({ done: false, value }, this.onAdvance);
      return;
    }
    this.delivery.advanceNext(this.onAdvance);
  }
}

const end = { done: true, value: undefined } as const;

function byPath(prefix: ResponsePath, path: ResponsePath): boolean {
  return prefix.length <= path.length && prefix.every((key, index) => path[index] === key);
}

type Invalidations = true | Map<string | number, Invalidations>;

interface PathIndexNode<T> {
  works?: Set<T>;
  children?: Map<string | number, PathIndexNode<T>>;
}

function addPathIndexed<T extends { readonly path: ResponsePath }>(
  root: PathIndexNode<T>,
  work: T,
): void {
  let node = root;
  const { path } = work;
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    const children = (node.children ??= new Map());
    let next = children.get(key);
    if (!next) children.set(key, (next = {}));
    node = next;
  }

  (node.works ??= new Set()).add(work);
}

function deletePathIndexed<T extends { readonly path: ResponsePath }>(
  root: PathIndexNode<T> | undefined,
  work: T,
): PathIndexNode<T> | undefined {
  if (!root) return undefined;

  const { path } = work;
  const trail: PathIndexNode<T>[] = [root];
  let node = root;
  for (let i = 0; i < path.length; i++) {
    const next = node.children?.get(path[i]);
    if (!next) return root;
    trail.push(next);
    node = next;
  }

  if (!node.works?.delete(work)) return root;
  if (!node.works.size) node.works = undefined;

  for (let i = path.length - 1; i >= 0; i--) {
    const child = trail[i + 1];
    if (child.works || child.children?.size) break;
    const parent = trail[i];
    parent.children!.delete(path[i]);
    if (!parent.children!.size) parent.children = undefined;
  }

  return root.works || root.children ? root : undefined;
}

function visitPathNode<T>(
  node: PathIndexNode<T>,
  stack: PathIndexNode<T>[],
  source: unknown,
  matched: T[] | undefined,
  kept: T[] | undefined,
  skip?: (work: T) => boolean,
): { matched: T[] | undefined; kept: T[] | undefined } {
  if (node.works) {
    for (const work of node.works) {
      if (work === source || skip?.(work)) (kept ??= []).push(work);
      else (matched ??= []).push(work);
    }
  }
  if (node.children) {
    for (const child of node.children.values()) stack.push(child);
  }
  return { matched, kept };
}

function takePathUnder<T extends { readonly path: ResponsePath }>(
  root: PathIndexNode<T> | undefined,
  boundary: ResponsePath,
  source: unknown,
  skip?: (work: T) => boolean,
): { readonly root: PathIndexNode<T> | undefined; readonly matched: T[] | undefined } {
  if (!root) return { root: undefined, matched: undefined };

  const trail: PathIndexNode<T>[] = [root];
  let node = root;
  for (let i = 0; i < boundary.length; i++) {
    const next = node.children?.get(boundary[i]);
    if (!next) return { root, matched: undefined };
    trail.push(next);
    node = next;
  }

  let matched: T[] | undefined;
  let kept: T[] | undefined;
  const stack: PathIndexNode<T>[] = [node];
  while (stack.length) {
    ({ matched, kept } = visitPathNode(stack.pop()!, stack, source, matched, kept, skip));
  }

  if (!matched) return { root, matched: undefined };

  node.works = undefined;
  node.children = undefined;
  if (kept) {
    for (let i = 0; i < kept.length; i++) addPathIndexed(root, kept[i]);
  } else {
    for (let i = boundary.length - 1; i >= 0; i--) {
      const child = trail[i + 1];
      if (child.works || child.children?.size) break;
      const parent = trail[i];
      parent.children!.delete(boundary[i]);
      if (!parent.children!.size) parent.children = undefined;
    }
  }

  return { root: root.works || root.children ? root : undefined, matched };
}

function invalidatePath(root: Invalidations | undefined, path: ResponsePath): Invalidations {
  if (!path.length || root === true) return true;

  const index = root ?? new Map<string | number, Invalidations>();
  let node = index;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    let next = node.get(key);
    if (next === true) return index;
    if (!next) node.set(key, (next = new Map()));
    node = next;
  }

  node.set(path[path.length - 1], true);
  return index;
}

function invalidated(node: Invalidations, path: ResponsePath): boolean {
  if (node === true) return true;
  for (const key of path) {
    const next: Invalidations | undefined = node.get(key);
    if (next === true) return true;
    if (!next) return false;
    node = next;
  }
  return false;
}

const pendingLookahead: IncrementalDelivery<unknown>[] = [];
let lookaheadDraining = false;

function drainLookahead(): void {
  lookaheadDraining = false;
  try {
    for (let i = 0; i < pendingLookahead.length; i++) {
      pendingLookahead[i].armLookahead();
    }
  } finally {
    pendingLookahead.length = 0;
  }
}

export class IncrementalDelivery<Context> implements StageCollector {
  argumentsCache?: Map<FieldPlan, ReturnType<Coercion['arguments']>>;
  readonly cancellation = new StreamCancellation();
  readonly stageCancellation: StreamCancellation;
  readonly deadline: ExecutionDeadline | undefined;
  readonly maxFieldErrors: number;
  private fieldErrorCount = 0;
  limitError?: ResponseError;
  deadlineWon = false;
  readonly expansion: ExpansionBudget | undefined;
  firstWork?: Work;
  works?: Work[];
  private singleDefer?: DeferWork<Context>;
  private workById?: Map<string, DeferWork<Context> | StreamWork<Context>>;
  private settled?: (DeferWork<Context> | StreamWork<Context> | undefined)[];
  private settledHead = 0;
  private inFlightCount = 0;
  private activeWork?: Set<DeferWork<Context> | StreamWork<Context>>;
  private stagedIndex?: PathIndexNode<DeferWork<Context> | StreamWork<Context>>;
  private streamIndex?: PathIndexNode<StreamWork<Context>>;
  private activeSources?: Set<ListCursor>;
  private sourcesByBoundary?: Map<SourceScope, Set<ListCursor>>;
  private directivePlans?: WeakMap<Directive, ArgumentCoercionPlan>;
  private streamStop?: () => CollectionStop;
  private collection?: RequestFields;
  private nextId = 0;
  private queueSeq = 0;
  private reservedPending = 0;
  private unsettledDefers?: Set<DeferWork<Context>>;
  private hasSettledInvalidation = false;
  private hasActiveInvalidation = false;
  private started = false;
  private asyncActivity = false;
  private lookaheadArmed = false;
  private pumping = false;
  private fatal = false;
  private fatalError: unknown;
  private head?: PayloadRead;
  private tail?: PayloadRead;
  private onAdvance?: () => void;
  private flushTimer?: FlushSchedule;
  private lookaheadTimer?: FlushSchedule;
  readonly boundedPending: boolean;
  private readonly maxPending: number;
  private readonly flushWindowMs: number | undefined;
  private readonly onParentAbort: (() => void) | undefined;
  private onDeadlineAbort: (() => void) | undefined;

  constructor(
    private readonly plan: OperationPlan,
    private readonly options: ResolverOptions<Context>,
    private readonly variables: Arguments,
    readonly coercion: Coercion,
    private readonly inline: boolean,
    deadline: DeadlineOptions[typeof operationDeadline],
    private readonly parent: AbortSource | undefined = options.signal,
    incrementalOptions?: NormalizedIncrementalOptions,
    private readonly directiveSchema: Schema = plan.schema,
  ) {
    this.maxPending = incrementalOptions ? incrementalOptions.maxPending : defaultMaxPending;
    this.flushWindowMs = incrementalOptions ? incrementalOptions.flushWindowMs : undefined;
    this.boundedPending = this.maxPending !== Infinity;
    this.maxFieldErrors =
      (options as ExecutionIntegrationOptions<Context>).maxFieldErrors ?? Infinity;
    this.expansion = expansionBudget(options);
    this.stageCancellation =
      this.maxFieldErrors !== Infinity || this.expansion
        ? new StreamCancellation()
        : this.cancellation;
    if (this.flushWindowMs !== undefined) this.asyncActivity = true;
    this.deadline =
      typeof deadline === 'number' ? new ExecutionDeadline(options.signal, deadline) : deadline;
    if (parent) {
      if (parent instanceof AbortSignal) this.parent = AbortSignal.any([parent]);
      this.onParentAbort = () => this.abort();
      onAbort(this.parent, this.onParentAbort);
    }
  }

  get partition(): boolean {
    return !this.inline && this.plan.operation.operation === 'query';
  }

  hasFatalError(): boolean {
    return this.fatal;
  }

  takeFatalError(): unknown {
    const error = this.fatalError;
    this.fatal = false;
    this.fatalError = undefined;
    return error;
  }

  clearFatalError(): void {
    this.fatal = false;
    this.fatalError = undefined;
  }

  reservePending(): boolean {
    if (!this.boundedPending) return true;
    if (this.reservedPending >= this.maxPending) return false;
    this.reservedPending++;
    return true;
  }

  releasePending(): void {
    if (this.reservedPending > 0) this.reservedPending--;
  }

  requestFields(): RequestFields {
    return (this.collection ??= new RequestFields(this.plan, this.variables, this.partition));
  }

  private canReuseDeferred(): boolean {
    return !this.deadlineWon && this.deadline === undefined;
  }

  collect(
    scope: SelectionScope,
    type: ObjectType,
    initial = false,
    stopped?: (pollClock?: boolean) => CollectionStop,
  ): Selection {
    if (scope instanceof RecipeScope) {
      const prepared = scope.incremental(type);
      if (prepared && (prepared.deferred.length === 0 || this.canReuseDeferred())) {
        return prepared;
      }
      const fields = scope.fields(type);
      if (fields) return { fields, deferred: noDeferred };
    }
    const cached = this.collection?.partitionFor(scope, type);
    if (cached && (cached.deferred.length === 0 || this.canReuseDeferred())) return cached;

    let halted = false;
    const checkStop = (pollClock = true): CollectionStop => {
      const reason = stopped
        ? stopped(pollClock)
        : this.cancellation.aborted || this.limitError !== undefined
          ? 'abort'
          : this.deadlineWon || (pollClock && this.deadline?.expired())
            ? 'timeout'
            : undefined;
      if (reason !== undefined) halted = true;
      return reason;
    };
    const selection = collectIncrementalFields(this.plan, scope, type, this.variables, checkStop);
    if (!initial && !halted) this.requestFields().storePartition(scope, type, selection);
    return selection;
  }

  recordFieldError(): boolean {
    if (this.limitError) return false;
    if (this.maxFieldErrors === Infinity) return true;
    if (++this.fieldErrorCount > this.maxFieldErrors) {
      return false;
    }
    return true;
  }

  onLimit(error: ResponseError): void {
    if (this.limitError) return;
    this.limitError = error;
    this.lookaheadArmed = false;
    this.flushTimer?.cancel();
    this.lookaheadTimer?.cancel();
    if (this.stageCancellation !== this.cancellation) this.stageCancellation.abort();
    if (this.activeSources) {
      for (const cursor of this.activeSources) this.release(cursor, true);
    }
  }

  createEngine(
    basePath?: ResponsePath,
    boundary?: ResponsePath,
    stage?: StageCollector,
  ): Engine<Context> {
    return new Engine(
      this.plan,
      this.options,
      this.variables,
      this.coercion,
      this.deadline,
      this.stageCancellation,
      true,
      this,
      basePath,
      boundary,
      stage,
    );
  }

  runDeferred(
    basePath: ResponsePath,
    boundary: ResponsePath,
    value: unknown,
    scope: SelectionScope,
    type: ObjectType,
    stage: DeferWork<Context>,
  ): PromiseOrValue<ExecutionResult> {
    const engine = this.createEngine(basePath, boundary, stage);
    const outcome = engine.runScope(value, scope, type);
    if (pending(outcome)) stage.activeEngine = engine;
    return outcome;
  }

  run(root: unknown): PromiseOrValue<GraphQLResult | AsyncIterableIterator<IncrementalPayload>> {
    try {
      const result = this.createEngine(undefined, undefined, this).run(root);
      if (pending(result)) {
        this.asyncActivity = true;
        return Promise.resolve(result).then(
          value => this.finishInitial(value),
          cause => {
            this.abort();
            throw cause;
          },
        );
      }
      return this.finishInitial(result);
    } catch (cause) {
      this.abort();
      throw cause;
    }
  }

  runSubscriptionEvent(source: unknown, fields: CollectedFields): PromiseOrValue<ExecutionResult> {
    try {
      const result = this.createEngine().runSubscriptionEvent(source, fields);
      if (pending(result)) return Promise.resolve(result).finally(() => this.abort());
      this.abort();
      return result;
    } catch (cause) {
      this.abort();
      throw cause;
    }
  }

  streamOptions(
    field: FieldPlan,
    stopped?: () => CollectionStop,
  ):
    | { readonly initialCount: number; readonly label?: string }
    | { readonly error: ErrorRecord }
    | { readonly stopped: Exclude<CollectionStop, undefined> }
    | undefined {
    if (!field.node.directives.length || streamSuppressed(field)) return;

    const directive = field.node.directives.find(value => value.name === 'stream');
    if (!directive) return undefined;

    const definition = this.directiveSchema.directives.get('stream');
    if (!definition) return undefined;

    const custom = !builtinArguments(this.directiveSchema, definition.arguments);
    if (custom) {
      const before = stopped?.();
      if (before) return { stopped: before };
    }
    const plans = (this.directivePlans ??= new WeakMap());
    let plan = plans.get(directive);
    if (!plan) {
      const inputs = this.plan.bindings?.inputs ?? this.plan.inputs;
      plan = compileArgumentCoercion(
        this.directiveSchema,
        definition.arguments,
        directive.arguments,
        custom ? guardedInputs(inputs, () => this.streamStop?.()) : inputs,
      );
      plans.set(directive, plan);
    }
    const previousStop = this.streamStop;
    if (custom) this.streamStop = stopped;
    let result: ReturnType<ArgumentCoercionPlan['coerce']>;
    try {
      result = plan.coerce(scopedVariables(this.plan, field, this.variables));
    } finally {
      this.streamStop = previousStop;
    }
    if (custom) {
      const after = stopped?.();
      if (after) return { stopped: after };
    }
    if (!result.ok) return { error: result.error };
    if (result.value.if === false) return undefined;

    const initialCount = result.value.initialCount as number;
    if (initialCount < 0) {
      return { error: { message: 'The @stream initialCount must be non-negative.' } };
    }
    if (!this.partition) return undefined;
    return {
      initialCount,
      label: typeof result.value.label === 'string' ? result.value.label : undefined,
    };
  }

  private source(cursor: ListCursor): void {
    (this.activeSources ??= new Set()).add(cursor);
    const index = (this.sourcesByBoundary ??= new Map());
    for (
      let boundary: SourceScope | undefined = cursor.scope;
      boundary?.parent;
      boundary = boundary.parent
    ) {
      if (boundary.required) continue;
      let cursors = index.get(boundary);
      if (!cursors) index.set(boundary, (cursors = new Set()));
      cursors.add(cursor);
    }
  }

  private untrackSource(cursor: ListCursor): void {
    if (!this.activeSources?.delete(cursor)) return;
    const index = this.sourcesByBoundary!;
    for (
      let boundary: SourceScope | undefined = cursor.scope;
      boundary?.parent;
      boundary = boundary.parent
    ) {
      if (boundary.required) continue;
      const cursors = index.get(boundary);
      if (cursors?.delete(cursor) && !cursors.size) index.delete(boundary);
    }
  }

  deadlineReason(): unknown {
    return this.deadlineWon && !this.parent?.aborted ? deadlineExceeded : undefined;
  }

  release(cursor: ListCursor, cancel = false, boundaryPath?: ResponsePath, markDead = true): void {
    this.untrackSource(cursor);
    if (cancel) cursor.cancel(boundaryPath, markDead, this.deadlineReason());
    else cursor.close();
  }

  discardSources(boundary: SourceScope): void {
    const cursors = this.sourcesByBoundary?.get(boundary);
    if (cursors) for (const cursor of cursors) this.release(cursor, true);
  }

  discardDeadSources(): void {
    if (!this.activeSources) return;
    for (const source of this.activeSources) if (!source.alive()) this.release(source, true);
  }

  defer(
    selection: DeferredSelection,
    type: ObjectType,
    value: unknown,
    position: Position,
    path: ResponsePath,
    boundary: ResponsePath,
    stage: StageCollector,
  ): void {
    if (stage.boundaryFailed) {
      if (this.boundedPending) this.releasePending();
      return;
    }
    const work = new DeferWork(
      this,
      path,
      selection.label,
      selection,
      type,
      value,
      position,
      boundary,
    );
    stagePushWork(stage, work);
  }

  stream(
    field: FieldPlan,
    type: TypeRef,
    args: Arguments,
    cursor: ListCursor,
    start: number,
    label: string | undefined,
    path: ResponsePath,
    boundary: ResponsePath,
    stage: StageCollector,
  ): void {
    if (stage.boundaryFailed) {
      if (this.boundedPending) this.releasePending();
      cursor.cancel(stage.boundaryFailed, false);
      return;
    }
    this.source(cursor);
    if (!cursor.synchronous) this.asyncActivity = true;
    const work = new StreamWork(this, field, type, args, cursor, start, label, path, boundary);
    stagePushWork(stage, work);
  }

  discardStagedWork(work: Work, markDead = true, boundaryPath?: ResponsePath): void {
    if (this.boundedPending) this.releasePending();
    if (work.cursor) this.release(work.cursor, true, boundaryPath, markDead);
  }

  addStaged(work: DeferWork<Context> | StreamWork<Context>): void {
    if (work.stagedIndexed) return;
    work.stagedIndexed = true;
    addPathIndexed((this.stagedIndex ??= {}), work);
  }

  deleteStaged(work: DeferWork<Context> | StreamWork<Context>): void {
    if (!work.stagedIndexed) return;
    work.stagedIndexed = false;
    this.stagedIndex = deletePathIndexed(this.stagedIndex, work);
  }

  deleteStream(work: StreamWork<Context>): void {
    if (!work.streamIndexed) return;
    work.streamIndexed = false;
    this.streamIndex = deletePathIndexed(this.streamIndex, work);
  }

  discardStage(stage: StageCollector | undefined, indexed = true): void {
    if (!stage) return;
    abortStageHolder(stage.signalHolder, this.deadlineReason());
    stage.signalHolder = undefined;
    if (indexed && 'kind' in stage) this.deleteStaged(stage as DeferWork<Context>);
    this.discardStageWorks(stage);
  }

  private get work(): Map<string, DeferWork<Context> | StreamWork<Context>> {
    if (this.workById) return this.workById;
    const index = (this.workById = new Map());
    const first = this.singleDefer;
    if (first) {
      this.singleDefer = undefined;
      index.set(first.id, first);
      if (!first.settled) this.unsettledDefers = new Set<DeferWork<Context>>().add(first);
    }
    return index;
  }

  private register(work: DeferWork<Context> | StreamWork<Context>): PendingResult {
    const id = String(this.nextId++);
    work.id = id;
    work.queueOrder = this.queueSeq++;
    if (work.kind === 'defer' && !this.singleDefer && !this.workById) {
      this.singleDefer = work;
    } else {
      this.work.set(id, work);
      if (work.kind === 'defer') (this.unsettledDefers ??= new Set()).add(work);
      else {
        work.streamIndexed = true;
        addPathIndexed((this.streamIndex ??= {}), work);
      }
    }
    const { path, label } = work;
    return label === undefined ? { id, path } : { id, path, label };
  }

  private remove(
    id: string,
    work: DeferWork<Context> | StreamWork<Context>,
    prune = false,
    releaseCursor = true,
  ): boolean {
    const deleted = this.singleDefer === work || this.work.delete(id);
    if (deleted) {
      if (this.singleDefer === work) this.singleDefer = undefined;
      if (this.boundedPending) this.releasePending();
      if (work.kind === 'defer') this.unsettledDefers?.delete(work);
      else this.deleteStream(work);
    }
    if (prune) {
      work.pruned = true;
      work.cancelStage();
    }
    if (work.inFlight) {
      work.inFlight = false;
      this.inFlightCount--;
      this.activeWork?.delete(work);
    }
    if (releaseCursor && work.cursor) this.release(work.cursor, prune);
    return deleted;
  }

  private announceStage(
    stage: StageCollector | undefined,
    invalidations?: Invalidations,
    target?: PendingResult[],
  ): PendingResult[] | undefined {
    if (!stage) return target;
    stage.signalHolder = undefined;
    if ('kind' in stage) this.deleteStaged(stage as DeferWork<Context>);

    const first = stage.firstWork as DeferWork<Context> | StreamWork<Context> | undefined;
    if (!first) return target;

    const more = stage.works as (DeferWork<Context> | StreamWork<Context>)[] | undefined;
    stage.firstWork = undefined;
    stage.works = undefined;

    const firstDead = !first.alive() || !!(invalidations && invalidated(invalidations, first.path));
    if (firstDead) first.cursor?.markDead();
    let moreDead: boolean[] | undefined;
    if (more) {
      for (let i = 0; i < more.length; i++) {
        const work = more[i];
        if (!work.alive() || (invalidations && invalidated(invalidations, work.path))) {
          work.cursor?.markDead();
          (moreDead ??= new Array<boolean>(more.length))[i] = true;
        }
      }
    }

    let announced = target;
    if (firstDead) {
      this.discardStagedWork(first);
    } else {
      (announced ??= []).push(this.register(first));
    }
    if (more) {
      for (let i = 0; i < more.length; i++) {
        const work = more[i];
        if (moreDead?.[i]) {
          this.discardStagedWork(work);
        } else {
          (announced ??= []).push(this.register(work));
        }
      }
    }
    return announced;
  }

  private foldTimedOutStage(
    stage: StageCollector,
    data: Record<string, unknown> | null,
    basePath: ResponsePath,
    errors: ResponseError[],
    initialInvalidations?: Invalidations,
  ): {
    data: Record<string, unknown> | null;
    bubbledInvalidate?: ResponsePath;
    invalidations?: Invalidations;
  } {
    let current = data;
    let bubbledInvalidate: ResponsePath | undefined;
    let invalidations = initialInvalidations;
    const baseLen = basePath.length;
    const at = (path: ResponsePath, start: number, endIdx: number) => {
      let target: unknown = current;
      for (let i = start; i < endIdx; i++) {
        if (target === null || typeof target !== 'object') return;
        target = (target as Record<string | number, unknown>)[path[i]];
      }
      if (target !== null && typeof target === 'object') {
        return target as Record<string | number, unknown>;
      }
    };
    const finishTimedOut = (work: Work) => {
      if (work.alive() && !(invalidations && invalidated(invalidations, work.path))) {
        const { patch, errors: completion, invalidate } = this.timeoutWork(work);
        if (completion) errors.push(...completion);
        if (patch?.errors) errors.push(...patch.errors);
        if (invalidate !== undefined) {
          invalidations = invalidatePath(invalidations, invalidate);
          if (invalidate.length <= baseLen) {
            current = null;
            if (!bubbledInvalidate || invalidate.length < bubbledInvalidate.length) {
              bubbledInvalidate = invalidate;
            }
          } else {
            const target = at(invalidate, baseLen, invalidate.length - 1);
            if (target) target[invalidate[invalidate.length - 1]] = null;
          }
        } else if (patch?.data) {
          const target = at(work.path, baseLen, work.path.length);
          if (target) Object.assign(target, patch.data);
        }
      }
      this.discardStagedWork(work);
    };
    const first = stage.firstWork;
    const more = stage.works;
    stage.firstWork = undefined;
    stage.works = undefined;
    if (first) finishTimedOut(first);
    if (more) {
      for (const work of more) finishTimedOut(work);
    }
    return { data: current, bubbledInvalidate, invalidations };
  }

  private foldTimedOutStreamStages(
    stages: readonly StageCollector[],
    items: unknown[],
    start: number,
    basePath: ResponsePath,
    errors: ResponseError[],
    initialInvalidations?: Invalidations,
  ): {
    bubbledInvalidate?: ResponsePath;
    invalidations?: Invalidations;
  } {
    let bubbledInvalidate: ResponsePath | undefined;
    let invalidations = initialInvalidations;
    const baseLen = basePath.length;
    const atItem = (path: ResponsePath, endIdx: number) => {
      const itemIdx = path[baseLen];
      if (typeof itemIdx !== 'number') return;

      const offset = itemIdx - start;
      if (offset < 0 || offset >= items.length) return;

      let target: unknown = items[offset];
      for (let i = baseLen + 1; i < endIdx; i++) {
        if (target === null || typeof target !== 'object') return;
        target = (target as Record<string | number, unknown>)[path[i]];
      }

      if (target !== null && typeof target === 'object') {
        return target as Record<string | number, unknown>;
      }
    };
    const finishTimedOut = (work: Work) => {
      if (work.alive() && !(invalidations && invalidated(invalidations, work.path))) {
        const { patch, errors: completion, invalidate } = this.timeoutWork(work);
        if (completion) errors.push(...completion);
        if (patch?.errors) errors.push(...patch.errors);
        if (invalidate !== undefined) {
          invalidations = invalidatePath(invalidations, invalidate);
          if (invalidate.length <= baseLen) {
            if (!bubbledInvalidate || invalidate.length < bubbledInvalidate.length) {
              bubbledInvalidate = invalidate;
            }
          } else if (invalidate.length === baseLen + 1) {
            const itemIdx = invalidate[baseLen];
            if (typeof itemIdx === 'number') {
              const offset = itemIdx - start;
              if (offset >= 0 && offset < items.length) items[offset] = null;
            }
          } else {
            const target = atItem(invalidate, invalidate.length - 1);
            if (target) target[invalidate[invalidate.length - 1]] = null;
          }
        } else if (patch?.data) {
          const target = atItem(work.path, work.path.length);
          if (target) Object.assign(target, patch.data);
        }
      }
      this.discardStagedWork(work);
    };
    for (const stage of stages) {
      const first = stage.firstWork;
      const more = stage.works;
      stage.firstWork = undefined;
      stage.works = undefined;
      if (first) finishTimedOut(first);
      if (more) {
        for (const work of more) finishTimedOut(work);
      }
    }

    return { bubbledInvalidate, invalidations };
  }

  private finishInitial(
    result: ExecutionResult,
  ): GraphQLResult | AsyncIterableIterator<IncrementalPayload> {
    if (this.limitError) {
      this.abort();
      return { data: null, errors: [this.limitError] };
    }
    if (hasTimeout(result)) {
      this.deadlineWon = true;
      const errors = [...result.errors!];
      const { data } = this.foldTimedOutStage(this, result.data, [], errors);
      this.abort();
      return { data, errors };
    }
    this.discardDeadSources();
    const announcements = this.announceStage(this);
    if (!announcements || this.cancellation.aborted) {
      this.abort();
      return result;
    }

    return new IncrementalIterator(this, { ...result, pending: announcements, hasNext: true });
  }

  enqueueRead(read: PayloadRead, onAdvance: () => void): void {
    this.onAdvance = onAdvance;
    if (this.tail) this.tail.next = read;
    else {
      this.head = read;
      queueMicrotask(onAdvance);
    }
    this.tail = read;
  }

  hasPendingRead(): boolean {
    return this.head !== undefined;
  }

  finishRead(payload: IteratorResult<IncrementalPayload>, onAdvance: () => void): void {
    const read = this.head;
    if (!read) return;
    this.head = read.next;
    read.resolve(payload);
    if (!this.head) this.tail = undefined;
    if (payload.done || !payload.value.hasNext) {
      this.abort();
    } else if (this.head) {
      queueMicrotask(onAdvance);
    } else if (this.started && this.asyncActivity && !this.lookaheadArmed) {
      this.lookaheadArmed = true;
      pendingLookahead.push(this as IncrementalDelivery<unknown>);
      if (!lookaheadDraining) {
        lookaheadDraining = true;
        queueMicrotask(drainLookahead);
      }
    }
  }

  rejectRead(error: unknown): void {
    if (!this.head) {
      if (!this.fatal && !this.cancellation.aborted) {
        this.fatal = true;
        this.fatalError = error;
      }
      this.abort();
      return;
    }
    this.head.reject(error);
    this.head = this.head.next;
    this.abort();
  }

  private hasLookaheadWork(): boolean {
    if (this.inFlightCount >= maxConcurrentStages || this.deadline?.expired() || this.limitError) {
      return false;
    }
    const pendingInvalidations = this.settledInvalidations();
    for (const work of this.work.values()) {
      if (work.inFlight) continue;
      if (pendingInvalidations && invalidated(pendingInvalidations, work.path)) continue;
      if (work.kind === 'defer') {
        if (!work.settled) return true;
      } else if (!work.cursor.synchronous && work.canReadMore() && !this.blockedByDefer(work)) {
        return true;
      }
    }
    return false;
  }

  private getFlushTimer(): FlushSchedule {
    return (this.flushTimer ??= new FlushSchedule(() => this.flush()));
  }

  private getLookaheadTimer(): FlushSchedule {
    return (this.lookaheadTimer ??= new FlushSchedule(() => this.runLookahead()));
  }

  armLookahead(): void {
    this.lookaheadArmed = false;
    if (
      this.head ||
      this.cancellation.aborted ||
      this.limitError ||
      !this.work.size ||
      this.deadline?.expired() ||
      this.lookaheadTimer?.scheduled ||
      !this.hasLookaheadWork()
    ) {
      return;
    }
    this.getLookaheadTimer().scheduleTurn();
  }

  private runLookahead(): void {
    if (
      this.cancellation.aborted ||
      this.limitError ||
      this.head ||
      !this.work.size ||
      this.deadline?.expired()
    ) {
      return;
    }
    try {
      this.pump(true);
    } catch (cause) {
      this.rejectRead(cause);
    }
  }

  private settledCount(): number {
    const settled = this.settled;
    return settled ? settled.length - this.settledHead : 0;
  }

  private settledInvalidations(): Invalidations | undefined {
    const settled = this.settled;
    if (!this.hasSettledInvalidation && !this.hasActiveInvalidation) return undefined;

    let invalidations: Invalidations | undefined;
    if (this.hasSettledInvalidation && settled && this.settledHead < settled.length) {
      for (let i = this.settledHead; i < settled.length; i++) {
        const entry = settled[i]!;
        if (entry.kind === 'defer') {
          if (entry.result?.data === null) {
            invalidations = invalidatePath(invalidations, entry.boundary);
          }
        } else if (entry.bufferedInvalidate) {
          invalidations = invalidatePath(invalidations, entry.bufferedInvalidate);
        }
      }
    }
    if (this.hasActiveInvalidation) {
      let stillActive = false;
      const active = this.activeWork;
      if (active?.size) {
        for (const entry of active) {
          const boundary =
            entry.kind === 'defer'
              ? entry.boundaryFailed
              : (entry.bufferedInvalidate ?? entry.inFlightStage?.boundaryFailed);
          if (boundary) {
            stillActive = true;
            invalidations = invalidatePath(invalidations, boundary);
          }
        }
      }
      if (!stillActive) this.hasActiveInvalidation = false;
    }
    return invalidations;
  }

  private blockedByDefer(stream: StreamWork<Context>): boolean {
    const defers = this.unsettledDefers;
    if (!defers?.size) return false;
    const streamOrder = stream.queueOrder;
    for (const defer of defers) {
      if (defer.queueOrder > streamOrder) break;
      if (byPath(defer.boundary, stream.path)) return true;
    }
    return false;
  }

  private enqueueSettled(work: DeferWork<Context> | StreamWork<Context>): void {
    if (work.kind === 'defer') {
      if (work.result?.data === null) this.hasSettledInvalidation = true;
    } else {
      if (work.bufferedInvalidate) this.hasSettledInvalidation = true;
      if (work.queued) return;
      work.queued = true;
    }
    const settled = (this.settled ??= []);
    if (this.settledHead >= settled.length) {
      settled.length = 0;
      this.settledHead = 0;
    }
    settled.push(work);
  }

  private hasOtherPendingWork(): boolean {
    for (const work of this.work.values()) {
      if (!work.isSettledComplete()) return true;
    }
    return false;
  }

  private shouldFlushNow(): boolean {
    const settled = this.settled;
    if (!settled) return false;

    const count = settled.length - this.settledHead;
    if (count <= 0) return false;
    if (this.limitError || this.deadline?.expired()) return true;
    if (count >= maxPayloadEntries) return true;
    for (let i = this.settledHead; i < settled.length; i++) {
      const entry = settled[i]!;
      if (entry.kind === 'defer') {
        if (
          entry.result !== undefined &&
          (entry.result.data === null || hasTimeout(entry.result))
        ) {
          return true;
        }
      } else if (
        entry.bufferedTimedOut ||
        entry.bufferedInvalidate !== undefined ||
        entry.bufferedItems.length >= streamBatchSize
      ) {
        return true;
      }
    }

    return !this.hasOtherPendingWork();
  }

  private armFlushWindow(ms: number): void {
    if (this.deadline && !this.onDeadlineAbort) {
      this.onDeadlineAbort = () => {
        if (
          !this.cancellation.aborted &&
          this.deadline?.expired() &&
          this.head &&
          this.flushTimer?.scheduled
        ) {
          this.flushTimer.cancel();
          this.flush();
        }
      };
      onAbort(this.deadline.signal, this.onDeadlineAbort);
    }
    this.getFlushTimer().scheduleWindow(ms);
  }

  private scheduleDelivery(): void {
    if (!this.head || this.cancellation.aborted || this.settledCount() === 0) return;
    if (this.shouldFlushNow()) {
      if (this.flushWindowMs !== undefined) this.flushTimer?.cancel();
      this.getFlushTimer().scheduleMicrotask();
      return;
    }
    if (this.flushWindowMs === undefined) {
      this.getFlushTimer().scheduleMicrotask();
      return;
    }
    this.pump(false);
    if (this.shouldFlushNow() || this.inFlightCount === 0) {
      this.flushTimer?.cancel();
      this.getFlushTimer().scheduleMicrotask();
      return;
    }
    this.armFlushWindow(this.flushWindowMs);
  }

  private trackAsyncDefer(work: DeferWork<Context>, promise: PromiseLike<ExecutionResult>): void {
    this.asyncActivity = true;
    work.inFlight = true;
    this.inFlightCount++;
    (this.activeWork ??= new Set()).add(work);
    Promise.resolve(promise).then(
      result => {
        work.finishStage();
        if (work.inFlight) {
          work.inFlight = false;
          this.inFlightCount--;
          this.activeWork?.delete(work);
        }
        try {
          this.onAsyncDeferSettled(work, result);
        } catch (cause) {
          this.rejectRead(cause);
        }
      },
      error => {
        work.finishStage();
        if (work.inFlight) {
          work.inFlight = false;
          this.inFlightCount--;
          this.activeWork?.delete(work);
        }
        this.rejectRead(error);
      },
    );
  }

  private finishDiscardedWork(work: Work, closedNow: boolean, boundaryPath?: ResponsePath): void {
    if (this.boundedPending) this.releasePending();
    if (work.cursor) {
      this.untrackSource(work.cursor);
      work.cursor.finishCancel(closedNow, boundaryPath);
    }
  }

  private discardStageWorks(
    stage: StageCollector,
    markDead = true,
    boundaryPath?: ResponsePath,
  ): void {
    const first = stage.firstWork;
    const more = stage.works;
    stage.firstWork = undefined;
    stage.works = undefined;
    const firstClosed = first?.cursor ? first.cursor.detach(markDead) : false;
    let moreClosed: boolean[] | undefined;
    if (more) {
      for (let i = 0; i < more.length; i++) {
        const cursor = more[i].cursor;
        if (cursor?.detach(markDead)) (moreClosed ??= [])[i] = true;
      }
    }
    if (first) this.finishDiscardedWork(first, firstClosed, boundaryPath);
    if (more) {
      for (let i = 0; i < more.length; i++) {
        this.finishDiscardedWork(more[i], Boolean(moreClosed?.[i]), boundaryPath);
      }
    }
  }

  onBoundaryFailed(boundary: ResponsePath, sourceStage: StageCollector): void {
    sourceStage.boundaryFailed = boundary;
    this.hasActiveInvalidation = true;
    this.discardStageWorks(sourceStage, false, boundary);
    sourceStage.owner?.cancelOuterCursor(boundary);
    this.cancelActiveInvalidated(boundary, sourceStage);
  }

  onStreamFailed(boundary: ResponsePath, work: StreamWork<Context>): void {
    this.hasActiveInvalidation = true;
    this.cancelActiveInvalidated(boundary, work);
  }

  private cancelActiveInvalidated(
    boundary: ResponsePath,
    source: DeferWork<Context> | StreamWork<Context> | StageCollector,
  ): void {
    let matched: (DeferWork<Context> | StreamWork<Context>)[] | undefined;
    const active = this.activeWork;
    if (active?.size) {
      for (const work of active) {
        if (work === source || (work.kind === 'stream' && work.inFlightStage === source)) continue;
        if (!work.alive() || isPrefix(boundary, work.path)) {
          if (work.kind === 'defer' && work.settled) continue;
          if (work.pruned) continue;
          work.pruned = true;
          work.cursor?.markDead();
          (matched ??= []).push(work);
        }
      }
    }
    const takenStreams = takePathUnder(
      this.streamIndex,
      boundary,
      source,
      work => work.inFlightStage === source,
    );
    this.streamIndex = takenStreams.root;
    const streams = takenStreams.matched;
    if (streams) {
      for (let i = 0; i < streams.length; i++) {
        const work = streams[i];
        work.streamIndexed = false;
        if (work.pruned) continue;
        work.pruned = true;
        work.cursor.markDead();
        (matched ??= []).push(work);
      }
    }
    const takenStaged = takePathUnder(this.stagedIndex, boundary, source);
    this.stagedIndex = takenStaged.root;
    const staged = takenStaged.matched;
    if (staged) {
      for (let i = 0; i < staged.length; i++) {
        const work = staged[i];
        work.stagedIndexed = false;
        if (work.kind === 'defer') this.discardStage(work, false);
        else work.discardBufferedStages(false);
      }
    }
    let freed = false;
    if (matched) {
      for (let i = 0; i < matched.length; i++) {
        const work = matched[i];
        if (work.inFlight) {
          work.inFlight = false;
          this.inFlightCount--;
          this.activeWork?.delete(work);
          freed = true;
        }
        if (work.kind === 'defer') {
          work.cancelStage();
          this.discardStage(work);
        } else {
          work.cancelStage();
          if (work.cursor) this.release(work.cursor, true, boundary);
        }
      }
    }
    if (
      freed &&
      !this.pumping &&
      !this.cancellation.aborted &&
      !this.limitError &&
      !this.deadline?.expired()
    ) {
      if (this.head) {
        this.pump(false);
        if (this.settledCount() > 0) this.scheduleDelivery();
      } else if (this.started && this.asyncActivity) {
        this.armLookahead();
      }
    }
  }

  private onAsyncDeferSettled(work: DeferWork<Context>, result: ExecutionResult): void {
    if (work.pruned || this.cancellation.aborted || !this.work.has(work.id)) {
      this.discardStage(work);
      return;
    }
    work.settled = true;
    this.unsettledDefers?.delete(work);
    work.result = result;
    if (result.data !== null && (work.firstWork || work.signalHolder)) this.addStaged(work);
    this.enqueueSettled(work);
    if (result.data === null && !hasTimeout(result)) {
      this.cancelActiveInvalidated(work.boundary, work);
    }
    if (this.head) this.scheduleDelivery();
  }

  private onAsyncStreamSettled(work: StreamWork<Context>): void {
    if (this.cancellation.aborted || !this.work.has(work.id)) {
      work.discardBuffered();
      return;
    }
    if (work.pruned) return;
    if (work.hasBuffered()) this.enqueueSettled(work);
    if (work.bufferedInvalidate && !work.bufferedTimedOut) {
      this.cancelActiveInvalidated(work.bufferedInvalidate, work);
    }
    if (
      work.canReadMore() &&
      !this.limitError &&
      !this.deadline?.expired() &&
      (!this.head || this.flushWindowMs !== undefined) &&
      !this.blockedByDefer(work)
    ) {
      const pendingInvalidations = this.settledInvalidations();
      if (!pendingInvalidations || !invalidated(pendingInvalidations, work.path)) {
        this.launchStream(work);
      }
    }
    if (this.head) this.scheduleDelivery();
  }

  private launchStream(work: StreamWork<Context>): boolean {
    if (!work.canReadMore() || this.inFlightCount >= maxConcurrentStages) return false;

    const outcome = work.start();
    if (pending(outcome)) {
      this.asyncActivity = true;
      work.inFlight = true;
      this.inFlightCount++;
      (this.activeWork ??= new Set()).add(work);
      Promise.resolve(outcome).then(
        () => {
          if (work.inFlight) {
            work.inFlight = false;
            this.inFlightCount--;
            this.activeWork?.delete(work);
          }
          try {
            this.onAsyncStreamSettled(work);
          } catch (cause) {
            this.rejectRead(cause);
          }
        },
        error => {
          if (work.inFlight) {
            work.inFlight = false;
            this.inFlightCount--;
            this.activeWork?.delete(work);
          }
          this.rejectRead(error);
        },
      );
      return true;
    }
    if (work.hasBuffered()) this.enqueueSettled(work);
    if (work.bufferedInvalidate && !work.bufferedTimedOut) {
      this.cancelActiveInvalidated(work.bufferedInvalidate, work);
    }
    return false;
  }

  private pump(lookahead: boolean): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let syncInvalidations = this.settledInvalidations();
      for (const work of this.work.values()) {
        if (this.cancellation.aborted || this.limitError) return;
        if (this.inFlightCount >= maxConcurrentStages) break;
        if (work.inFlight || work.pruned) continue;
        if (syncInvalidations && invalidated(syncInvalidations, work.path)) continue;

        if (work.kind === 'defer') {
          if (work.settled) continue;
          const result = work.start();
          if (pending(result)) {
            this.trackAsyncDefer(work, result);
            if (work.boundaryFailed) {
              syncInvalidations = invalidatePath(syncInvalidations, work.boundaryFailed);
            }
          } else {
            work.settled = true;
            this.unsettledDefers?.delete(work);
            work.result = result;
            if (result.data !== null && (work.firstWork || work.signalHolder)) {
              this.addStaged(work);
            }
            this.enqueueSettled(work);
            if (this.limitError) return;
            if (result.data === null) {
              syncInvalidations = invalidatePath(syncInvalidations, work.boundary);
              if (!hasTimeout(result)) this.cancelActiveInvalidated(work.boundary, work);
            }
            if (hasTimeout(result)) break;
          }
        } else {
          if (!work.canReadMore()) continue;
          if (lookahead && work.cursor.synchronous) continue;
          if (this.blockedByDefer(work)) continue;
          this.launchStream(work);
          if (this.limitError) return;

          const streamBoundary = work.bufferedInvalidate ?? work.inFlightStage?.boundaryFailed;
          if (streamBoundary) {
            syncInvalidations = invalidatePath(syncInvalidations, streamBoundary);
          }
          if (work.bufferedTimedOut) break;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private drainOrWait(onAdvance: () => void): void {
    for (;;) {
      if (this.settledCount() > 0) {
        if (this.flushWindowMs === undefined || this.shouldFlushNow() || this.inFlightCount === 0) {
          this.flushTimer?.cancel();
          const published = this.publish();
          if (published) {
            this.finishRead(published, onAdvance);
            return;
          }
          if (this.work.size === 0) {
            this.finishRead(end, onAdvance);
            return;
          }
          this.pump(false);
          continue;
        }
        this.armFlushWindow(this.flushWindowMs);
        return;
      }
      return;
    }
  }

  advanceNext(onAdvance: () => void): void {
    this.onAdvance = onAdvance;
    this.lookaheadTimer?.cancel();
    try {
      if (this.limitError) {
        this.flushTimer?.cancel();
        this.finishRead({ done: false, value: this.completeLimit() }, onAdvance);
        return;
      }
      if (this.deadline?.expired()) {
        this.flushTimer?.cancel();
        this.finishRead({ done: false, value: this.completeTimedOut([], []) }, onAdvance);
        return;
      }
      this.started = true;
      if (
        (this.singleDefer || this.workById?.size === 1) &&
        this.settledCount() === 0 &&
        this.flushWindowMs === undefined
      ) {
        const work = this.singleDefer ?? this.work.values().next().value!;
        if (work.kind === 'defer' && !work.inFlight && !work.settled) {
          const result = work.start();
          if (pending(result)) {
            this.trackAsyncDefer(work, result);
          } else {
            work.settled = true;
            this.unsettledDefers?.delete(work);
            work.result = result;
            this.finishRead(this.publishSingleDefer(work), onAdvance);
          }
          return;
        }
      }
      if (this.settledCount() < maxPayloadEntries) {
        this.pump(false);
      }
      this.drainOrWait(onAdvance);
    } catch (cause) {
      this.rejectRead(cause);
    }
  }

  private flush(): void {
    if (this.cancellation.aborted || !this.head) return;
    const onAdvance = this.onAdvance!;
    try {
      if (this.limitError) {
        this.finishRead({ done: false, value: this.completeLimit() }, onAdvance);
        return;
      }
      if (this.deadline?.expired()) {
        this.finishRead({ done: false, value: this.completeTimedOut([], []) }, onAdvance);
        return;
      }
      if (this.settledCount() === 0) return;

      const result = this.publish();
      if (result) {
        this.finishRead(result, onAdvance);
        return;
      }
      if (this.work.size === 0) {
        this.finishRead(end, onAdvance);
        return;
      }
      this.pump(false);
      this.drainOrWait(onAdvance);
    } catch (cause) {
      this.rejectRead(cause);
    }
  }

  private pruneInvalidated(invalidations: Invalidations, completed: CompletedResult[]): void {
    let pruned: (DeferWork<Context> | StreamWork<Context>)[] | undefined;
    for (const work of this.work.values()) {
      if (invalidated(invalidations, work.path)) {
        work.pruned = true;
        work.cursor?.markDead();
        (pruned ??= []).push(work);
      }
    }
    if (!pruned) return;
    for (let i = 0; i < pruned.length; i++) {
      const work = pruned[i];
      const { id } = work;
      this.remove(id, work, true);
      if (work.kind === 'defer') {
        this.discardStage(work);
      } else {
        work.discardBuffered();
      }
      completed.push({ id });
    }
  }

  private publishSingleDefer(work: DeferWork<Context>): IteratorResult<IncrementalPayload> {
    if (this.cancellation.aborted) return end;
    if (this.limitError) {
      return { done: false, value: this.completeLimit() };
    }

    const { id } = work;
    const result = work.result!;
    const { data, errors } = result;
    const timedOut = hasTimeout(result);
    if (timedOut) this.deadlineWon = true;
    this.remove(id, work);
    let patch: IncrementalPatch | undefined;
    let completed: CompletedResult[];
    let invalidations: Invalidations | undefined;
    if (data === null) {
      this.discardStage(work);
      completed = [errors?.length ? { id, errors } : { id }];
      invalidations = invalidatePath(undefined, work.boundary);
      this.pruneInvalidated(invalidations, completed);
    } else {
      patch = errors ? { id, data, errors } : { id, data };
      completed = [{ id }];
    }
    if (timedOut) {
      if (data !== null && work.firstWork) {
        const mergedErrors = errors ? [...errors] : [];
        const folded = this.foldTimedOutStage(work, data, work.path, mergedErrors, invalidations);
        invalidations = folded.invalidations;
        if (folded.data === null) {
          patch = undefined;
          invalidations = invalidatePath(invalidations, folded.bubbledInvalidate ?? work.boundary);
          completed = [mergedErrors.length ? { id, errors: mergedErrors } : { id }];
          this.pruneInvalidated(invalidations, completed);
        } else {
          patch = mergedErrors.length
            ? { id, data: folded.data, errors: mergedErrors }
            : { id, data: folded.data };
        }
      } else {
        this.discardStage(work);
      }
      return {
        done: false,
        value: this.completeTimedOut(completed, patch ? [patch] : [], invalidations),
      };
    }
    const pendingResults = data !== null ? this.announceStage(work, invalidations) : undefined;
    const value: {
      -readonly [K in keyof SubsequentIncrementalPayload]: SubsequentIncrementalPayload[K];
    } = { hasNext: !!pendingResults };
    if (pendingResults) value.pending = pendingResults;
    if (patch) value.incremental = [patch];
    value.completed = completed;
    return { done: false, value };
  }

  private publish(): IteratorResult<IncrementalPayload> | undefined {
    if (this.cancellation.aborted) return end;
    if (this.limitError) {
      return { done: false, value: this.completeLimit() };
    }

    let settled = this.settled!;
    while (this.settledHead < settled.length) {
      const start = this.settledHead;
      const chunkEnd = Math.min(settled.length, start + maxPayloadEntries);

      let patches: IncrementalPatch[] | undefined;
      let completed: CompletedResult[] | undefined;
      let invalidations: Invalidations | undefined;
      let stagedOwners:
        | (
            | {
                readonly kind: 'defer';
                readonly work: DeferWork<Context>;
                readonly patchIndex: number;
                readonly completedIndex: number;
              }
            | {
                readonly kind: 'stream';
                readonly work: StreamWork<Context>;
                readonly stages: readonly StageCollector[];
                readonly start: number;
                readonly items: unknown[];
                readonly patchIndex: number;
                readonly completedIndex: number;
              }
          )[]
        | undefined;
      let timedOut = false;

      for (let i = start; i < chunkEnd; i++) {
        const work = settled[i]!;
        settled[i] = undefined;
        this.settledHead = i + 1;
        const { id } = work;
        if (!this.work.has(id)) {
          if (work.kind === 'defer') this.discardStage(work);
          else work.discardBuffered();
          continue;
        }
        if (invalidations && invalidated(invalidations, work.path)) {
          continue;
        }
        if (work.kind === 'defer') {
          const result = work.result!;
          const deferTimedOut = hasTimeout(result);
          if (deferTimedOut) this.deadlineWon = true;
          this.remove(id, work);
          const { data, errors } = result;
          if (data === null) {
            this.discardStage(work);
            (completed ??= []).push(errors?.length ? { id, errors } : { id });
            invalidations = invalidatePath(invalidations, work.boundary);
          } else {
            const patchIndex =
              (patches ??= []).push(errors ? { id, data, errors } : { id, data }) - 1;
            const completedIndex = (completed ??= []).push({ id }) - 1;
            if (work.firstWork) {
              (stagedOwners ??= []).push({ kind: 'defer', work, patchIndex, completedIndex });
            } else if (work.signalHolder) {
              work.signalHolder = undefined;
              this.deleteStaged(work);
            }
          }
          if (deferTimedOut) {
            timedOut = true;
            break;
          }
        } else {
          const drained = work.drain();
          let patchIndex = -1;
          if (drained.complete && drained.timedOut) this.deadlineWon = true;
          if (drained.items.length > 0) {
            patchIndex =
              (patches ??= []).push(streamPatch(id, drained.start, drained.items, drained.errors)) -
              1;
          } else if (drained.stages) {
            for (const stage of drained.stages) this.discardStage(stage);
          }
          let completedIndex = -1;
          if (drained.complete) {
            this.remove(
              id,
              work,
              Boolean(drained.invalidate || drained.terminalErrors?.length),
              !drained.timedOut,
            );
            completedIndex =
              (completed ??= []).push(
                drained.terminalErrors?.length ? { id, errors: drained.terminalErrors } : { id },
              ) - 1;
            if (drained.invalidate) {
              invalidations = invalidatePath(invalidations, drained.invalidate);
            }
          } else if (this.work.size > 1) {
            this.work.delete(id);
            work.queueOrder = this.queueSeq++;
            this.work.set(id, work);
          }
          if (patchIndex >= 0 && drained.stages) {
            (stagedOwners ??= []).push({
              kind: 'stream',
              work,
              stages: drained.stages,
              start: drained.start,
              items: drained.items,
              patchIndex,
              completedIndex,
            });
          }
          if (drained.complete && drained.timedOut) {
            timedOut = true;
            break;
          }
        }
      }

      if (this.settledHead >= settled.length) {
        settled.length = 0;
        this.settledHead = 0;
        this.hasSettledInvalidation = false;
      } else if (this.settledHead >= maxPayloadEntries && this.settledHead * 2 >= settled.length) {
        settled = this.settled = settled.slice(this.settledHead);
        this.settledHead = 0;
      }

      if (timedOut) {
        const finalPatches = patches ?? [];
        const finalCompleted = completed ?? [];
        if (stagedOwners) {
          let droppedAny = false;
          for (const owner of stagedOwners) {
            if (owner.kind === 'defer') {
              const { work, patchIndex, completedIndex } = owner;
              const existing = finalPatches[patchIndex] as {
                id: string;
                data: Record<string, unknown>;
                errors?: readonly ResponseError[];
              };
              const mergedErrors = existing.errors ? [...existing.errors] : [];
              const folded = this.foldTimedOutStage(
                work,
                existing.data,
                work.path,
                mergedErrors,
                invalidations,
              );
              invalidations = folded.invalidations;
              if (folded.data === null) {
                droppedAny = true;
                (finalPatches as (IncrementalPatch | undefined)[])[patchIndex] = undefined;
                invalidations = invalidatePath(
                  invalidations,
                  folded.bubbledInvalidate ?? work.boundary,
                );
                finalCompleted[completedIndex] = mergedErrors.length
                  ? { id: work.id, errors: mergedErrors }
                  : { id: work.id };
              } else if (mergedErrors.length) {
                finalPatches[patchIndex] = { id: work.id, data: folded.data, errors: mergedErrors };
              }
            } else {
              const { work, stages, start, items, patchIndex, completedIndex } = owner;
              const existing = finalPatches[patchIndex] as {
                id: string;
                subPath: readonly (string | number)[];
                items: unknown[];
                errors?: readonly ResponseError[];
              };
              const mergedErrors = existing.errors ? [...existing.errors] : [];
              const folded = this.foldTimedOutStreamStages(
                stages,
                items,
                start,
                work.path,
                mergedErrors,
                invalidations,
              );
              invalidations = folded.invalidations;
              if (folded.bubbledInvalidate !== undefined) {
                droppedAny = true;
                (finalPatches as (IncrementalPatch | undefined)[])[patchIndex] = undefined;
                invalidations = invalidatePath(invalidations, folded.bubbledInvalidate);
                if (completedIndex >= 0) {
                  const prior = finalCompleted[completedIndex].errors;
                  const combined = prior ? [...prior, ...mergedErrors] : mergedErrors;
                  finalCompleted[completedIndex] = combined.length
                    ? { id: work.id, errors: combined }
                    : { id: work.id };
                } else if (this.remove(work.id, work)) {
                  finalCompleted.push(
                    mergedErrors.length ? { id: work.id, errors: mergedErrors } : { id: work.id },
                  );
                }
              } else if (mergedErrors.length) {
                finalPatches[patchIndex] = streamPatch(work.id, start, items, mergedErrors);
              }
            }
          }
          if (droppedAny) {
            let writeIdx = 0;
            for (let i = 0; i < finalPatches.length; i++) {
              if (finalPatches[i] !== undefined) finalPatches[writeIdx++] = finalPatches[i];
            }
            finalPatches.length = writeIdx;
          }
        }
        return {
          done: false,
          value: this.completeTimedOut(finalCompleted, finalPatches, invalidations),
        };
      }

      if (invalidations) {
        this.pruneInvalidated(invalidations, (completed ??= []));
      }

      let pendingResults: PendingResult[] | undefined;
      if (stagedOwners) {
        for (const owner of stagedOwners) {
          if (owner.kind === 'defer') {
            pendingResults = this.announceStage(owner.work, invalidations, pendingResults);
          } else {
            for (const stage of owner.stages) {
              pendingResults = this.announceStage(stage, invalidations, pendingResults);
            }
          }
        }
      }

      if (pendingResults || patches || completed) {
        const value: {
          -readonly [K in keyof SubsequentIncrementalPayload]: SubsequentIncrementalPayload[K];
        } = { hasNext: this.work.size !== 0 };
        if (pendingResults) value.pending = pendingResults;
        if (patches) value.incremental = patches;
        if (completed) value.completed = completed;
        return { done: false, value };
      }
    }

    return undefined;
  }

  private completeLimit(): IncrementalPayload {
    this.flushTimer?.cancel();
    this.lookaheadTimer?.cancel();
    const completed: CompletedResult[] = [];
    for (const work of this.work.values()) {
      if (work.kind === 'defer') {
        if (work.firstWork) this.discardStage(work);
      } else {
        work.discardBuffered();
      }
      completed.push({ id: work.id, errors: [this.limitError!] });
    }
    return { hasNext: false, completed };
  }

  private timeoutWork(work: Work): WorkResult {
    try {
      return work.timeout(work.id);
    } catch {
      return { complete: true, errors: [fieldTimeout(work.path)] };
    }
  }

  private completeTimedOut(
    completed: CompletedResult[],
    patches: IncrementalPatch[],
    initialInvalidations?: Invalidations,
  ): IncrementalPayload {
    this.deadlineWon = true;
    this.flushTimer?.cancel();
    this.lookaheadTimer?.cancel();
    let invalidations = initialInvalidations;
    for (const work of this.work.values()) {
      const dead = work.pruned || !work.alive();
      if (
        (invalidations && invalidated(invalidations, work.path)) ||
        (dead && (work.kind !== 'stream' || !work.hasBuffered()))
      ) {
        work.pruned = true;
        work.cancelStage();
        if (work.kind === 'defer') {
          if (work.firstWork) this.discardStage(work);
        } else if (work.hasBuffered() || work.pendingRead !== undefined) {
          work.discardBuffered();
        }
        completed.push({ id: work.id });
        continue;
      }
      if (work.kind === 'stream') {
        if (work.hasBuffered()) {
          const drained = work.drain();
          if (drained.complete && drained.invalidate) {
            invalidations = invalidatePath(invalidations, drained.invalidate);
          }
          let bubbledInvalidate: ResponsePath | undefined;
          let streamErrors = drained.errors ? [...drained.errors] : undefined;
          if (drained.items.length > 0 && drained.stages) {
            const merged = streamErrors ?? (streamErrors = []);
            const folded = this.foldTimedOutStreamStages(
              drained.stages,
              drained.items,
              drained.start,
              work.path,
              merged,
              invalidations,
            );
            invalidations = folded.invalidations;
            bubbledInvalidate = folded.bubbledInvalidate;
          } else if (drained.stages) {
            for (const stage of drained.stages) this.discardStage(stage);
          }
          if (bubbledInvalidate !== undefined) {
            invalidations = invalidatePath(invalidations, bubbledInvalidate);
            const combined = drained.terminalErrors
              ? [...drained.terminalErrors, ...(streamErrors ?? [])]
              : streamErrors;
            completed.push(combined?.length ? { id: work.id, errors: combined } : { id: work.id });
            continue;
          }
          if (drained.items.length > 0) {
            patches.push(streamPatch(work.id, drained.start, drained.items, streamErrors));
          }
          if (drained.complete || dead) {
            if (dead) {
              work.pruned = true;
              work.cancelStage();
            }
            completed.push(
              drained.terminalErrors?.length
                ? { id: work.id, errors: drained.terminalErrors }
                : { id: work.id },
            );
            continue;
          }
        }
      } else if (work.settled && work.result) {
        const { data, errors } = work.result;
        if (data === null) {
          this.discardStage(work);
          invalidations = invalidatePath(invalidations, work.boundary);
          completed.push(errors?.length ? { id: work.id, errors } : { id: work.id });
        } else if (work.firstWork) {
          const mergedErrors = errors ? [...errors] : [];
          const folded = this.foldTimedOutStage(work, data, work.path, mergedErrors, invalidations);
          invalidations = folded.invalidations;
          if (folded.data === null) {
            invalidations = invalidatePath(
              invalidations,
              folded.bubbledInvalidate ?? work.boundary,
            );
            completed.push(
              mergedErrors.length ? { id: work.id, errors: mergedErrors } : { id: work.id },
            );
          } else {
            patches.push(
              mergedErrors.length
                ? { id: work.id, data: folded.data, errors: mergedErrors }
                : { id: work.id, data: folded.data },
            );
            completed.push({ id: work.id });
          }
        } else {
          patches.push(errors ? { id: work.id, data, errors } : { id: work.id, data });
          completed.push({ id: work.id });
        }
        continue;
      }
      const { errors, patch, invalidate } = this.timeoutWork(work);
      if (invalidate) invalidations = invalidatePath(invalidations, invalidate);
      if (patch) patches.push(patch);
      completed.push(errors?.length ? { id: work.id, errors } : { id: work.id });
    }

    return patches.length
      ? { hasNext: false, incremental: patches, completed }
      : { hasNext: false, completed };
  }

  abort(): void {
    if (this.cancellation.aborted) return;
    this.lookaheadArmed = false;
    this.flushTimer?.cancel();
    this.lookaheadTimer?.cancel();
    if (this.onDeadlineAbort) {
      this.deadline?.signal.removeEventListener('abort', this.onDeadlineAbort);
    }
    this.deadline?.stop();
    if (this.onParentAbort) this.parent?.removeEventListener('abort', this.onParentAbort);
    const reason =
      this.deadlineWon && !this.parent?.aborted ? deadlineExceeded : this.parent?.reason;
    if (this.stageCancellation !== this.cancellation) {
      this.stageCancellation.abort(reason);
    }
    this.cancellation.abort(reason);
    while (this.head) {
      this.head.resolve(end);
      this.head = this.head.next;
    }

    this.tail = undefined;
    this.stagedIndex = undefined;
    this.streamIndex = undefined;
    if (this.firstWork) this.discardStage(this);
    if (this.started && (this.singleDefer || this.workById?.size)) {
      for (const work of this.work.values()) {
        work.stagedIndexed = false;
        if (work.kind === 'defer') {
          if (work.firstWork) this.discardStage(work, false);
        } else {
          work.streamIndexed = false;
          work.discardBuffered();
        }
      }
    }

    this.singleDefer = undefined;
    this.workById?.clear();
    if (this.activeWork) {
      for (const work of this.activeWork) {
        work.inFlight = false;
        work.stagedIndexed = false;
        if (work.kind === 'stream') work.streamIndexed = false;
        work.cancelStage();
      }
      this.activeWork.clear();
    }
    this.inFlightCount = 0;
    if (this.settled) this.settled.length = 0;
    this.settledHead = 0;
    this.hasSettledInvalidation = false;
    this.hasActiveInvalidation = false;
    this.reservedPending = 0;
    this.unsettledDefers?.clear();
    if (!this.activeSources) return;
    for (const source of this.activeSources) this.release(source);
  }
}
