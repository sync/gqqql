// @ref LLP 0010#scope
import { Kind, type Directive, type TypeRef } from '@gqqql/ast';
import { formatError, type ErrorRecord, type ResponseError } from '@gqqql/errors';
import type { Object as ObjectType, Schema } from '@gqqql/schema/internal';
import type { ArgumentCoercionPlan } from '@gqqql/values';
import { builtinArguments, compileArgumentCoercion } from '@gqqql/values/internal';
import {
  abortStageHolder,
  onAbort,
  StreamCancellation,
  type AbortSource,
  type StageSignalHolder,
} from './stream';
import {
  commonAncestor,
  Engine,
  fieldErrorLimitError,
  isAlive,
  quietCursorStep,
  readCursorValue,
  type CursorStep,
  type ListCursor,
  type Coercion,
  type Position,
  type PathLink,
  type StagePaths,
  type Target,
} from './engine';
import { expansionBudget, isList, type ExpansionBudget } from './expansion';
import type { ExecutionIntegrationOptions } from './integration';
import { RequestFields, type CollectedFields } from './selection';
import { RecipeScope } from './operation-recipe';
import {
  collectIncrementalFields,
  guardedInputs,
  indexAt,
  scopedVariables,
  scopeFor,
  streamSuppressed,
  type CollectionStop,
  type DeferredSelection,
  type DeferUsage,
  type DeferUsages,
  type KeyIndex,
  type FragmentHosts,
  type FieldPlan,
  type OperationPlan,
  type OverlapGroup,
  type OverlapSelection,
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
import { responseRecord } from './projector';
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

export interface StageCollector {
  firstWork?: Work;
  works?: Work[];
  parts?: Map<OverlapGroup, OverlapPart<any>[]>;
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

interface Work {
  readonly kind: 'defer' | 'stream';
  id: string;
  readonly path: ResponsePath;
  readonly label: string | undefined;
  readonly cursor?: ListCursor;
  inFlight: boolean;
  pruned: boolean;
  alive(): boolean;
  isSettledComplete(): boolean;
  cancelStage(): void;
  timeout(id: string): WorkResult;
}

// @ref LLP 0010#overlapping-fragments
export interface FragmentScope {
  readonly works: Map<DeferUsage, OverlapWork<any>>;
  readonly outer: FragmentScope | undefined;
}

// @ref LLP 0010#overlapping-fragments
export type KnownHosts = Map<OverlapWork<any>, OverlapWork<any> | undefined>;

function fragmentFor(scope: FragmentScope | undefined, usage: DeferUsage): OverlapWork<any> {
  for (let found = scope; found; found = found.outer) {
    const work = found.works.get(usage);
    if (!work) continue;
    for (let passed = scope!; passed !== found; passed = passed.outer!) {
      passed.works.set(usage, work);
    }
    return work;
  }
  throw new TypeError('Expected an active deferred fragment.');
}

export interface OverlapTarget {
  readonly position: Position;
  readonly source: unknown;
  readonly fragments: FragmentScope | undefined;
  data: Record<string, unknown>;
}

function timedOutFields(
  fields: readonly FieldPlan[],
  path: ResponsePath,
  errors: ResponseError[],
): Record<string, unknown> | null {
  let data: Record<string, unknown> | null = Object.create(null);
  for (const field of fields) {
    errors.push(fieldTimeout([...path, field.responseKey]));
    if (!field.nullable) data = null;
    else if (data) data[field.responseKey] = null;
  }
  return data;
}

// @ref LLP 0010#overlapping-fragments
function sortErrors(
  errors: readonly ResponseError[],
  depth: number,
  paths: readonly ResponsePath[],
): readonly ResponseError[][] {
  const index: KeyIndex<ResponseError[]> = {};
  const sorted = paths.map(path => (indexAt(index, path).value = []));
  for (const error of errors) {
    let found: KeyIndex<ResponseError[]> | undefined = index;
    let target = index.value ?? sorted[0];
    for (let i = depth; found && error.path && i < error.path.length; i++) {
      found = found.after?.get(error.path[i]);
      if (found?.value) target = found.value;
    }
    target.push(error);
  }
  return sorted;
}

// @ref LLP 0010#overlapping-fragments
class OverlapPart<Context> implements StageCollector {
  firstWork?: Work;
  works?: Work[];
  parts?: Map<OverlapGroup, OverlapPart<Context>[]>;
  signalHolder?: StageSignalHolder;
  boundaryFailed?: ResponsePath;
  readonly targets: OverlapTarget[] = [];
  result?: ExecutionResult;
  published = false;
  begun = false;
  inFlight = false;
  private liveTargets = 0;
  private engine?: Engine<Context>;

  constructor(
    private readonly delivery: IncrementalDelivery<Context>,
    readonly group: OverlapGroup,
    readonly type: ObjectType,
    public owners: readonly OverlapWork<Context>[],
    public paths: StagePaths,
  ) {}

  begin(): void {
    this.begun = true;
    for (const owner of this.owners) owner.waiting.delete(this);
    const { paths, targets } = this;
    const position = commonAncestor(targets.map(target => target.position));
    const link = paths.linkTo(position);
    this.engine = this.delivery.createEngine(undefined, undefined, this, link);
    const outcome = this.engine.runOverlap(this.group, this.targets, position);
    if (pending(outcome)) this.delivery.trackPart(this, outcome);
    else this.settle(outcome);
  }

  settle(result: ExecutionResult): void {
    this.engine = undefined;
    if (this.result || !this.needed()) {
      this.delivery.discardStage(this);
      return;
    }
    this.result = result;
    if (hasTimeout(result)) this.delivery.deadlineWon = true;
    if (result.data === null) this.delivery.discardStage(this);
    else this.delivery.adoptParts(this);
    for (const owner of this.owners) owner.settlePart(this);
  }

  needed(): boolean {
    return this.owners.some(owner => !owner.dead);
  }

  claim(): void {
    this.liveTargets++;
    for (const owner of this.owners) if (!owner.dead) (owner.claims ??= new Set()).add(this);
  }

  loseTarget(): void {
    if (!--this.liveTargets) this.unclaim();
  }

  unclaim(): void {
    for (const owner of this.owners) owner.unclaim(this);
  }

  release(): void {
    if (this.published || this.needed()) return;

    this.delivery.finishPart(this);
    this.cancel();
    this.detach();
  }

  private cancel(): void {
    const engine = this.engine;
    this.engine = undefined;
    abortStageHolder(this.signalHolder, this.delivery.deadlineReason());
    engine?.cancelStage();
    this.delivery.discardStage(this);
  }

  timedOut(): ExecutionResult {
    this.cancel();
    const errors: ResponseError[] = [];
    let live = !this.group.failure;
    for (const target of this.targets) {
      const path = this.paths.of(target.position);
      if (this.group.failure) errors.push(fieldTimeout(path));
      const data = timedOutFields(this.group.fields, path, errors);
      if (data) target.data = data;
      else live = false;
    }

    return (this.result = { data: live ? {} : null, errors });
  }

  publish(id: string, depth: number, patches: IncrementalPatch[]): void {
    this.published = true;
    this.unclaim();
    const errors = this.result!.errors;
    const paths = this.targets.map(target => this.paths.beneath(depth, target.position));
    const errorsAt = errors && paths.length > 1 ? sortErrors(errors, depth, paths) : [errors];
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      const { data } = this.targets[i];
      const own = errorsAt[i];
      patches.push({
        id,
        ...(path.length ? { subPath: path } : {}),
        data,
        ...(own?.length ? { errors: own } : {}),
      });
    }

    for (const owner of this.owners) owner.publishPart(this);
    this.detach();
  }

  private detach(): void {
    this.targets.length = 0;
    this.owners = [];
    this.paths = undefined!;
  }
}

interface ClaimedPosition {
  readonly parts: OverlapPart<any>[];
  readonly beneath: Position[];
}

// @ref LLP 0010#overlapping-fragments
export class OverlapClaims {
  private added: { position: Position; part: OverlapPart<any> }[] = [];
  private nulled: Position[] = [];
  private byPosition?: Map<Position, ClaimedPosition>;

  add(position: Position, part: OverlapPart<any>): void {
    part.claim();
    this.added.push({ position, part });
  }

  markNulled(position: Position): void {
    this.nulled.push(position);
  }

  reclaim(): void {
    const known = (this.byPosition ??= new Map());
    for (const { position, part } of this.added) {
      let claimed = known.get(position);
      if (!claimed) {
        known.set(position, (claimed = { parts: [], beneath: [] }));
        let child = position;
        while (child.parent && !known.has(child.parent)) {
          known.set(child.parent, { parts: [], beneath: [child] });
          child = child.parent;
        }
        if (child.parent) known.get(child.parent)!.beneath.push(child);
      }
      claimed.parts.push(part);
    }

    const waiting = this.nulled;
    this.added = [];
    this.nulled = [];
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      const claimed = known.get(next);
      if (!claimed) continue;
      known.delete(next);
      for (const part of claimed.parts) part.loseTarget();
      for (const position of claimed.beneath) waiting.push(position);
    }
  }
}

interface StagedSelection extends DeferredSelection {
  readonly fields?: readonly FieldPlan[];
  readonly failure?: OverlapGroup['failure'];
}

class DeferWork<Context> implements Work, StageCollector {
  readonly kind = 'defer';
  id = '';
  inFlight = false;
  pruned = false;
  settled = false;
  result?: ExecutionResult;
  firstWork?: Work;
  works?: Work[];
  parts?: Map<OverlapGroup, OverlapPart<Context>[]>;
  signalHolder?: StageSignalHolder;
  boundaryFailed?: ResponsePath;
  readonly cursor = undefined;
  activeEngine?: Engine<Context>;

  constructor(
    private readonly delivery: IncrementalDelivery<Context>,
    readonly path: ResponsePath,
    readonly label: string | undefined,
    private readonly selection: StagedSelection,
    private readonly type: ObjectType,
    private readonly value: unknown,
    private readonly position: Position | undefined,
    readonly boundary: ResponsePath,
  ) {}

  alive(): boolean {
    return !this.position || isAlive(this.position);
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
    const {
      scope,
      failure,
      fields = this.delivery.collect(scope, this.type).fields,
    } = this.selection;
    if (failure) throw failure;
    const errors: ResponseError[] = [];
    const data = timedOutFields(fields, this.path, errors);
    return data
      ? { complete: true, patch: { id, data, errors } }
      : { complete: true, errors, invalidate: this.boundary };
  }

  discard(): void {
    this.delivery.discardStage(this);
  }
}

// @ref LLP 0010#overlapping-fragments
class OverlapWork<Context> implements Work {
  readonly kind = 'defer';
  id = '';
  inFlight = false;
  pruned = false;
  settled = false;
  result?: ExecutionResult;
  readonly cursor = undefined;
  readonly parts = new Set<OverlapPart<Context>>();
  readonly waiting = new Set<OverlapPart<Context>>();
  children: OverlapWork<Context>[] = [];
  dead = false;
  private started = false;
  private unsettledParts = 0;
  private failedPath?: ResponsePath;
  reserved = false;
  claims?: Set<OverlapPart<Context>>;

  constructor(
    private readonly delivery: IncrementalDelivery<Context>,
    private readonly depth: number,
    readonly usage: DeferUsage,
    readonly label: string | undefined,
    readonly parent: OverlapWork<Context> | undefined,
  ) {}

  unclaim(part: OverlapPart<Context>): void {
    if (this.claims?.delete(part) && !this.claims.size && !this.id) {
      this.delivery.releaseFragment(this);
    }
  }

  get path(): ResponsePath {
    if (this.failedPath) return this.failedPath;
    const [{ paths, targets }] = this.parts;
    return paths.of(targets[0].position).slice(0, this.depth);
  }

  alive(): boolean {
    return !this.dead;
  }

  isSettledComplete(): boolean {
    return this.settled;
  }

  addPart(part: OverlapPart<Context>): void {
    if (this.dead) return;
    this.parts.add(part);
    if (!part.begun) this.waiting.add(part);
    this.unsettledParts++;
    if (this.started) this.delivery.queueLaunch(this);
  }

  publishPart(part: OverlapPart<Context>): void {
    this.parts.delete(part);
  }

  settlePart(part: OverlapPart<Context>): void {
    if (this.dead || this.result) return;
    this.unsettledParts--;
    if (part.result!.data === null) {
      if (!this.id) this.failedPath = this.path;
      this.result = part.result;
      this.discard();
    }
    this.settle();
  }

  settle(): void {
    if (!this.id || (!this.result && this.unsettledParts)) return;
    this.result ??= this.collectResult();
    this.delivery.settleOverlap(this);
  }

  launch(): void {
    this.started = true;
    for (const part of this.waiting) {
      if (!this.delivery.canBeginPart(this)) return;
      part.begin();
    }
  }

  private collectResult(): ExecutionResult {
    const results = Array.from(this.parts, part => part.result ?? part.timedOut());
    const failed = results.filter(result => result.data === null);
    const errors = (failed.length ? failed : results).flatMap(result => result.errors ?? []);
    const data = failed.length ? null : {};
    return errors.length ? { data, errors } : { data };
  }

  takeChildren(): OverlapWork<Context>[] {
    const { children } = this;
    this.children = [];
    return children;
  }

  forgetResult(): void {
    this.result = undefined;
    this.failedPath = undefined;
  }

  discard(): void {
    const discarded: OverlapWork<Context>[] = [this];
    for (const work of discarded) {
      if (work.dead) continue;
      work.dead = true;
      for (const child of work.children) {
        this.delivery.releaseFragment(child);
        child.forgetResult();
        discarded.push(child);
      }

      for (const part of work.parts) part.release();
      work.parts.clear();
      work.waiting.clear();
      work.claims = undefined;
    }
  }

  cancelStage(): void {
    this.discard();
  }

  timeout(): WorkResult {
    return { complete: true, errors: [fieldTimeout(this.path)] };
  }

  timedOut(): ExecutionResult {
    return this.collectResult();
  }

  publish(patches: IncrementalPatch[]): OverlapPart<Context>[] {
    const parts = [...this.parts];
    for (const part of parts) part.publish(this.id, this.depth, patches);
    return parts;
  }
}

type FragmentWork<Context> = DeferWork<Context> | OverlapWork<Context>;

class StreamWork<Context> implements Work {
  readonly kind = 'stream';
  id = '';
  inFlight = false;
  queued = false;
  index: number;
  bufferedStart: number;
  bufferedItems: unknown[] = [];
  bufferedErrors?: ResponseError[];
  bufferedStages?: StageCollector[];
  bufferedComplete = false;
  bufferedTerminalErrors?: readonly ResponseError[];
  bufferedFailure = false;
  bufferedTimedOut = false;
  pruned = false;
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

  discardBufferedStages(): void {
    const stages = this.bufferedStages;
    if (!stages) return;
    this.bufferedStages = undefined;
    for (let i = 0; i < stages.length; i++) this.delivery.discardStage(stages[i]);
  }

  cancelOuterCursor(boundary: ResponsePath): void {
    const stages = this.bufferedStages;
    if (stages) this.bufferedStages = stages.filter(stage => this.delivery.keepOverlap(stage));
    if (this.selfFailed) return;
    this.selfFailed = true;
    this.delivery.release(this.cursor, true, boundary);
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
    if (stage) this.bufferStage(stage);
  }

  private bufferStage(stage: StageCollector): void {
    if (stage.firstWork || stage.signalHolder) (this.bufferedStages ??= []).push(stage);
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
    this.bufferedFailure = true;
    this.bufferedTerminalErrors = [
      formatError({
        message: message(cause),
        coordinate: this.field.coordinate,
        path: this.path,
        cause,
      }),
    ];
    this.cancelOuterCursor(this.boundary);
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
      this.bufferedFailure = true;
      this.bufferedTimedOut = timedOut;
      if (!timedOut) this.cancelOuterCursor(this.boundary);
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
      if (failedAt > 0) {
        if (this.bufferedItems.length === 0) this.bufferedStart = batchStart;
        for (let i = 0; i < failedAt; i++) this.bufferedItems.push(items[i]);
        if (patchErrors?.length) (this.bufferedErrors ??= []).push(...patchErrors);
        if (this.delivery.keepOverlap(stage)) this.bufferStage(stage);
      } else this.delivery.discardStage(stage);
      this.clearPendingRead();
      this.index = cutoff;
      this.bufferedComplete = true;
      this.bufferedTerminalErrors = terminalErrors;
      this.bufferedFailure = true;
      this.bufferedTimedOut = timedOut;
      if (timedOut) this.timedOut = true;
      else this.cancelOuterCursor(this.boundary);
      return;
    }

    const timedOut = hasTimeout(result);
    if (this.bufferedItems.length === 0) this.bufferedStart = batchStart;
    for (let i = 0; i < items.length; i++) this.bufferedItems.push(items[i]);
    if (result.errors?.length) (this.bufferedErrors ??= []).push(...result.errors);
    this.bufferStage(stage);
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
      this.delivery.onItemsFailed(this.boundary, stage);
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
    const failed = this.bufferedFailure;
    const timedOut = this.bufferedTimedOut;

    this.queued = false;
    this.bufferedStart = this.index;
    this.bufferedItems = [];
    this.bufferedErrors = undefined;
    this.bufferedStages = undefined;
    this.bufferedComplete = false;
    this.bufferedTerminalErrors = undefined;
    this.bufferedFailure = false;
    this.bufferedTimedOut = false;

    return { start, items, errors, stages, complete, terminalErrors, failed, timedOut };
  }

  discardBuffered(): void {
    this.pruned = true;
    this.queued = false;
    this.bufferedItems.length = 0;
    this.bufferedErrors = undefined;
    this.bufferedComplete = false;
    this.bufferedTerminalErrors = undefined;
    this.bufferedFailure = false;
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
    await this.delivery.settleCleanups();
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

type Invalidations = true | Map<string | number, Invalidations>;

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
  parts?: Map<OverlapGroup, OverlapPart<Context>[]>;
  private singleDefer?: FragmentWork<Context>;
  private workById?: Map<string, FragmentWork<Context> | StreamWork<Context>>;
  private settled?: (FragmentWork<Context> | StreamWork<Context> | undefined)[];
  private settledHead = 0;
  private inFlightCount = 0;
  private launching?: Set<OverlapWork<Context>>;
  private activeWork?: Set<FragmentWork<Context> | StreamWork<Context>>;
  private activeSources?: Set<ListCursor>;
  private cleanups?: Set<Promise<unknown>>;
  private cleanupFailure?: { readonly cause: unknown };
  private sourcesByBoundary?: Map<SourceScope, Set<ListCursor>>;
  private directivePlans?: WeakMap<Directive, ArgumentCoercionPlan>;
  private streamStop?: () => CollectionStop;
  private collection?: RequestFields;
  private nextId = 0;
  private reservedPending = 0;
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
  private nulledClaims?: Set<OverlapClaims>;
  private usages?: DeferUsages;
  private inlined?: WeakMap<OverlapSelection, Map<string, Selection>>;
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

  reservePending(count = 1): boolean {
    if (!this.boundedPending) return true;
    if (this.reservedPending + count > this.maxPending) this.reclaimFragments();
    if (this.reservedPending + count > this.maxPending) return false;
    this.reservedPending += count;
    return true;
  }

  releasePending(): void {
    if (this.reservedPending > 0) this.reservedPending--;
  }

  releaseFragment(work: OverlapWork<Context>): void {
    if (work.reserved) this.releasePending();
    work.reserved = false;
  }

  nullClaims(claims: OverlapClaims, boundary: Position): void {
    claims.markNulled(boundary);
    (this.nulledClaims ??= new Set()).add(claims);
  }

  dropClaims(claims: OverlapClaims): void {
    this.nulledClaims?.delete(claims);
  }

  private reclaimFragments(): void {
    if (!this.nulledClaims) return;
    for (const claims of this.nulledClaims) claims.reclaim();
    this.nulledClaims.clear();
  }

  private reserveFragments(owners: readonly (readonly OverlapWork<Context>[])[]): boolean {
    if (!this.boundedPending) return true;

    const unreserved = () => new Set(owners.flat().filter(work => !work.reserved && !work.dead));
    let claims = unreserved();
    if (this.reservedPending + claims.size > this.maxPending) {
      this.reclaimFragments();
      claims = unreserved();
    }
    if (!this.reservePending(claims.size)) return false;
    for (const work of claims) work.reserved = true;

    return true;
  }

  hostsOf(
    { enclosing }: OverlapSelection,
    visible: FragmentScope | undefined,
    known: KnownHosts,
  ): FragmentHosts {
    const hosts = new Map<DeferUsage, DeferUsage | undefined>();
    for (const usage of enclosing) {
      const work = fragmentFor(visible, usage);
      let host: OverlapWork<Context> | undefined = work;
      while (host && !host.reserved && !host.dead && !known.has(host)) host = host.parent;
      const found: OverlapWork<Context> | undefined =
        host && known.has(host) ? known.get(host) : host;
      for (let passed = work; passed !== host; passed = passed.parent!) known.set(passed, found);
      hosts.set(usage, found?.usage);
    }
    return hosts;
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
    if (
      cached &&
      (cached.overlap ? !this.deadlineWon : cached.deferred.length === 0 || this.canReuseDeferred())
    ) {
      return cached;
    }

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
    const selection = collectIncrementalFields(
      this.plan,
      scope,
      type,
      this.variables,
      checkStop,
      false,
      undefined,
      undefined,
      (this.usages ??= {}),
    );
    if ((!initial || selection.overlap) && !halted) {
      this.requestFields().storePartition(scope, type, selection);
    }
    return selection;
  }

  collectInline(
    scope: SelectionScope,
    type: ObjectType,
    overlap: OverlapSelection,
    hosts: FragmentHosts,
    key: string,
    stopped: (pollClock?: boolean) => CollectionStop,
  ): Selection {
    const known = this.inlined?.get(overlap)?.get(key);
    if (known && !this.deadlineWon) return known;

    let halted = false;
    const checkStop = (pollClock?: boolean): CollectionStop => {
      const reason = stopped(pollClock);
      if (reason !== undefined) halted = true;
      return reason;
    };
    const selection = collectIncrementalFields(
      this.plan,
      scope,
      type,
      this.variables,
      checkStop,
      true,
      overlap.coerced,
      hosts,
    );
    if (!halted) {
      const inlined = (this.inlined ??= new WeakMap());
      let byHosts = inlined.get(overlap);
      if (!byHosts) inlined.set(overlap, (byHosts = new Map()));
      byHosts.set(key, selection);
    }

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
    origin?: PathLink,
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
      origin,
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

  // @ref LLP 0010#execution-and-validation-decisions
  readonly onCleanup = (cleanup: Promise<unknown>): void => {
    const cleanups = (this.cleanups ??= new Set());
    cleanups.add(cleanup);
    cleanup.then(
      () => cleanups.delete(cleanup),
      cause => {
        cleanups.delete(cleanup);
        this.cleanupFailure ??= { cause };
      },
    );
  };

  async settleCleanups(): Promise<void> {
    while (this.cleanups?.size) await Promise.allSettled(this.cleanups);
    if (this.cleanupFailure) throw this.cleanupFailure.cause;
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

  // @ref LLP 0010#overlapping-fragments
  deferOverlap(
    { usages, groups }: OverlapSelection,
    type: ObjectType,
    record: Target,
    visible: FragmentScope | undefined,
    origin: Engine<Context>,
    stage: StageCollector,
  ): FragmentScope | undefined | false {
    const { position, source } = record;
    let fragments = visible;
    if (usages.length) {
      const works = new Map<DeferUsage, OverlapWork<Context>>();
      fragments = { works, outer: visible };
      const depth = origin.paths.depth + position.depth;
      for (const { usage, label } of usages) {
        const parent = usage.parent && fragmentFor(fragments, usage.parent);
        const work = new OverlapWork<Context>(this, depth, usage, label, parent);
        works.set(usage, work);
        work.dead = parent !== undefined && parent.dead;
      }
    }
    const grouped = groups.map(group => group.usages.map(usage => fragmentFor(fragments, usage)));
    if (!this.reserveFragments(grouped)) return false;

    for (const { usage } of usages) {
      const work = fragmentFor(fragments, usage);
      if (!work.parent) stagePushWork(stage, work);
      else if (!work.dead) work.parent.children.push(work);
    }

    const staged: Map<OverlapGroup, OverlapPart<Context>[]> = (stage.parts ??= new Map());
    for (const [index, group] of groups.entries()) {
      const owners = grouped[index];
      let parts = staged.get(group);
      if (!parts) staged.set(group, (parts = []));
      let part = parts[parts.length - 1];
      if (!part || part.owners.some((owner, index) => owner !== owners[index])) {
        parts.push((part = new OverlapPart(this, group, type, owners, origin.paths)));
      }
      part.targets.push({ position, source, fragments, data: responseRecord(false) });
      if (this.boundedPending) (origin.claims ??= new OverlapClaims()).add(position, part);
    }

    return fragments;
  }

  adoptParts(stage: StageCollector): void {
    const staged = stage.parts;
    if (!staged) return;
    stage.parts = undefined;
    for (const parts of staged.values()) {
      for (const part of parts) {
        if (part.targets.length) for (const owner of part.owners) owner.addPart(part);
      }
    }
  }

  private announceFragment(
    work: OverlapWork<Context>,
    target?: PendingResult[],
  ): PendingResult[] | undefined {
    let announced = target;
    const waiting = [work];
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      if (next.result || next.parts.size) {
        (announced ??= []).push(this.register(next));
      } else {
        this.releaseFragment(next);
        const children = next.takeChildren();
        for (let i = children.length - 1; i >= 0; i--) waiting.push(children[i]);
      }
    }
    return announced;
  }

  private announceOverlap(
    work: OverlapWork<Context>,
    parts: readonly OverlapPart<Context>[],
    target?: PendingResult[],
  ): PendingResult[] | undefined {
    let announced = target;
    for (const part of parts) announced = this.announceStage(part, announced);
    for (const child of work.takeChildren()) announced = this.announceFragment(child, announced);
    return announced;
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

  releaseWork(work: Work): void {
    if (work instanceof OverlapWork) {
      this.releaseFragment(work);
      work.discard();
    } else if (this.boundedPending) this.releasePending();
  }

  discardStagedWork(work: Work, markDead = true, boundaryPath?: ResponsePath): void {
    this.releaseWork(work);
    if (work.cursor) this.release(work.cursor, true, boundaryPath, markDead);
  }

  discardStage(stage: StageCollector | undefined): void {
    if (!stage) return;
    abortStageHolder(stage.signalHolder, this.deadlineReason());
    stage.signalHolder = undefined;
    stage.parts = undefined;
    this.discardStageWorks(stage);
  }

  // @ref LLP 0010#overlapping-fragments
  keepOverlap(
    stage: StageCollector,
    discard: () => void = () => this.discardStage(stage),
  ): boolean {
    const { parts } = stage;
    let kept: OverlapWork<Context>[] | undefined;
    if (parts) {
      const others: Work[] = [];
      for (const work of [stage.firstWork, ...(stage.works ?? [])]) {
        if (work instanceof OverlapWork) (kept ??= []).push(work);
        else if (work) others.push(work);
      }
      stage.firstWork = others.shift();
      stage.works = others;
    }
    discard();
    if (!kept) return false;

    stage.parts = parts;
    stage.firstWork = kept.shift();
    stage.works = kept;
    return true;
  }

  private get work(): Map<string, FragmentWork<Context> | StreamWork<Context>> {
    if (this.workById) return this.workById;
    const index = (this.workById = new Map());
    const first = this.singleDefer;
    if (first) {
      this.singleDefer = undefined;
      index.set(first.id, first);
    }
    return index;
  }

  private register(work: FragmentWork<Context> | StreamWork<Context>): PendingResult {
    const id = String(this.nextId++);
    work.id = id;
    if (work.kind === 'defer' && !this.singleDefer && !this.workById) this.singleDefer = work;
    else this.work.set(id, work);
    if (work instanceof OverlapWork) work.settle();
    const { path, label } = work;
    return label === undefined ? { id, path } : { id, path, label };
  }

  private remove(
    id: string,
    work: FragmentWork<Context> | StreamWork<Context>,
    prune = false,
    releaseCursor = true,
  ): boolean {
    const deleted = this.singleDefer === work || this.work.delete(id);
    if (deleted) {
      if (this.singleDefer === work) this.singleDefer = undefined;
      if (work instanceof OverlapWork) this.releaseFragment(work);
      else if (this.boundedPending) this.releasePending();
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
    target?: PendingResult[],
  ): PendingResult[] | undefined {
    if (!stage) return target;
    stage.signalHolder = undefined;
    this.adoptParts(stage);

    const first = stage.firstWork as FragmentWork<Context> | StreamWork<Context> | undefined;
    if (!first) return target;

    const more = stage.works as (FragmentWork<Context> | StreamWork<Context>)[] | undefined;
    stage.firstWork = undefined;
    stage.works = undefined;

    const firstDead = !first.alive();
    if (firstDead) first.cursor?.markDead();
    let moreDead: boolean[] | undefined;
    if (more) {
      for (let i = 0; i < more.length; i++) {
        const work = more[i];
        if (!work.alive()) {
          work.cursor?.markDead();
          (moreDead ??= new Array<boolean>(more.length))[i] = true;
        }
      }
    }

    let announced = target;
    const announce = (work: FragmentWork<Context> | StreamWork<Context>, dead?: boolean) => {
      if (dead) this.discardStagedWork(work);
      else if (work instanceof OverlapWork) announced = this.announceFragment(work, announced);
      else (announced ??= []).push(this.register(work));
    };
    announce(first, firstDead);
    if (more) for (let i = 0; i < more.length; i++) announce(more[i], moreDead?.[i]);
    return announced;
  }

  // @ref LLP 0010#overlapping-fragments
  private separateOverlap(stage: StageCollector): void {
    const staged = stage.parts;
    if (!staged) return;
    stage.parts = undefined;
    const works = [stage.firstWork!, ...(stage.works ?? [])].filter(work => {
      if (!(work instanceof OverlapWork)) return true;
      this.releaseWork(work);
      return false;
    });
    for (const parts of staged.values()) {
      for (const { group, type, targets, paths } of parts) {
        for (const { position, source } of targets) {
          works.push(
            new DeferWork(
              this,
              paths.of(position),
              undefined,
              {
                scope: scopeFor(this.plan.scopes, []),
                fields: group.fields,
                failure: group.failure,
                label: undefined,
              },
              type,
              source,
              undefined,
              paths.boundaryOf(position),
            ),
          );
        }
      }
    }

    stage.firstWork = works.shift();
    stage.works = works;
  }

  private foldTimedOutStage(
    stage: StageCollector,
    data: Record<string, unknown> | null,
    basePath: ResponsePath,
    errors: ResponseError[],
  ): Record<string, unknown> | null {
    let current = data;
    let invalidations: Invalidations | undefined;
    this.separateOverlap(stage);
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
          if (invalidate.length <= baseLen) current = null;
          else {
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
    return current;
  }

  private foldTimedOutStreamStages(
    stages: readonly StageCollector[],
    items: unknown[],
    start: number,
    basePath: ResponsePath,
    errors: ResponseError[],
  ): boolean {
    let live = true;
    let invalidations: Invalidations | undefined;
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
          if (invalidate.length <= baseLen) live = false;
          else if (invalidate.length === baseLen + 1) {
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
      this.separateOverlap(stage);
      const first = stage.firstWork;
      const more = stage.works;
      stage.firstWork = undefined;
      stage.works = undefined;
      if (first) finishTimedOut(first);
      if (more) {
        for (const work of more) finishTimedOut(work);
      }
    }

    return live;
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
      const data = this.foldTimedOutStage(this, result.data, [], errors);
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
    for (const work of this.work.values()) {
      if (work.inFlight) continue;
      if (work.kind === 'defer') {
        if (work instanceof OverlapWork ? work.waiting.size : !work.settled) return true;
      } else if (!work.cursor.synchronous && work.canReadMore()) {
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

  private enqueueSettled(work: FragmentWork<Context> | StreamWork<Context>): void {
    if (work.kind === 'stream') {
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
        entry.bufferedFailure ||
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

  // @ref LLP 0010#overlapping-fragments
  settleOverlap(work: OverlapWork<Context>): void {
    if (work.settled) return;
    work.settled = true;
    this.enqueueSettled(work);
  }

  queueLaunch(work: OverlapWork<Context>): void {
    (this.launching ??= new Set()).add(work);
  }

  canBeginPart(work: OverlapWork<Context>): boolean {
    if (this.limitError || this.cancellation.aborted) return false;
    if (this.inFlightCount < maxConcurrentStages) return true;
    this.queueLaunch(work);
    return false;
  }

  private launchQueued(): void {
    if (!this.launching || this.cancellation.aborted) return;
    for (const work of this.launching) {
      if (this.inFlightCount >= maxConcurrentStages || this.limitError) return;
      this.launching.delete(work);
      work.launch();
    }
  }

  finishPart(part: OverlapPart<Context>): void {
    if (!part.inFlight) return;
    part.inFlight = false;
    this.inFlightCount--;
  }

  trackPart(part: OverlapPart<Context>, promise: PromiseLike<ExecutionResult>): void {
    this.asyncActivity = true;
    part.inFlight = true;
    this.inFlightCount++;
    Promise.resolve(promise).then(
      result => {
        this.finishPart(part);
        try {
          part.settle(result);
          this.resumeOverlap();
        } catch (cause) {
          this.rejectRead(cause);
        }
      },
      cause => {
        this.finishPart(part);
        if (part.needed()) this.rejectRead(cause);
      },
    );
  }

  private resumeOverlap(): void {
    if (this.cancellation.aborted) return;
    this.launchQueued();
    if (!this.head) return;
    if (!this.settledCount()) this.pump(false);
    if (this.limitError) this.getFlushTimer().scheduleMicrotask();
    else this.scheduleDelivery();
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
    this.releaseWork(work);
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

  onItemsFailed(boundary: ResponsePath, stage: StageCollector): void {
    stage.boundaryFailed = boundary;
    this.keepOverlap(stage, () => this.discardStageWorks(stage, false, boundary));
    stage.owner?.cancelOuterCursor(boundary);
  }

  onBoundaryFailed(boundary: ResponsePath, sourceStage: StageCollector): void {
    sourceStage.boundaryFailed = boundary;
    this.discardStageWorks(sourceStage, false, boundary);
    sourceStage.owner?.cancelOuterCursor(boundary);
  }

  private onAsyncDeferSettled(work: DeferWork<Context>, result: ExecutionResult): void {
    this.launchQueued();
    if (work.pruned || this.cancellation.aborted || !this.work.has(work.id)) {
      work.discard();
      return;
    }
    work.settled = true;
    work.result = result;
    this.enqueueSettled(work);
    if (this.head) this.scheduleDelivery();
  }

  private onAsyncStreamSettled(work: StreamWork<Context>): void {
    this.launchQueued();
    if (this.cancellation.aborted || !this.work.has(work.id)) {
      work.discardBuffered();
      return;
    }
    if (work.pruned) return;
    if (work.hasBuffered()) this.enqueueSettled(work);
    if (
      work.canReadMore() &&
      !this.limitError &&
      !this.deadline?.expired() &&
      (!this.head || this.flushWindowMs !== undefined)
    ) {
      this.launchStream(work);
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
    return false;
  }

  private pump(lookahead: boolean): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const work of this.work.values()) {
        if (this.cancellation.aborted || this.limitError) return;
        if (this.inFlightCount >= maxConcurrentStages) break;
        if (work.inFlight || work.pruned) continue;

        if (work.kind === 'defer') {
          if (work.settled) continue;
          if (work instanceof OverlapWork) {
            work.launch();
            this.launchQueued();
            if (this.limitError) return;
            if (work.result && hasTimeout(work.result)) break;
            continue;
          }
          const result = work.start();
          if (pending(result)) {
            this.trackAsyncDefer(work, result);
          } else {
            work.settled = true;
            work.result = result;
            this.enqueueSettled(work);
            if (this.limitError) return;
            if (hasTimeout(result)) break;
          }
        } else {
          if (!work.canReadMore()) continue;
          if (lookahead && work.cursor.synchronous) continue;
          this.launchStream(work);
          if (this.limitError) return;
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
        if (work instanceof DeferWork && !work.inFlight && !work.settled) {
          const result = work.start();
          if (pending(result)) {
            this.trackAsyncDefer(work, result);
          } else {
            work.settled = true;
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
    if (data === null) {
      this.discardStage(work);
      completed = [errors?.length ? { id, errors } : { id }];
    } else {
      patch = errors ? { id, data, errors } : { id, data };
      completed = [{ id }];
    }
    if (timedOut) {
      if (data !== null && work.firstWork) {
        const mergedErrors = errors ? [...errors] : [];
        const folded = this.foldTimedOutStage(work, data, work.path, mergedErrors);
        if (folded === null) {
          patch = undefined;
          completed = [mergedErrors.length ? { id, errors: mergedErrors } : { id }];
        } else {
          patch = mergedErrors.length
            ? { id, data: folded, errors: mergedErrors }
            : { id, data: folded };
        }
      } else {
        this.discardStage(work);
      }
      return { done: false, value: this.completeTimedOut(completed, patch ? [patch] : []) };
    }
    const pendingResults = data !== null ? this.announceStage(work) : undefined;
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
      let stagedOwners:
        | (
            | {
                readonly kind: 'defer';
                readonly work: DeferWork<Context>;
                readonly patchIndex: number;
                readonly completedIndex: number;
              }
            | {
                readonly kind: 'overlap';
                readonly work: OverlapWork<Context>;
                readonly parts: readonly OverlapPart<Context>[];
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
          if (work.kind === 'defer') work.discard();
          else work.discardBuffered();
          continue;
        }
        if (work.kind === 'defer') {
          const result = work.result!;
          const deferTimedOut = hasTimeout(result);
          if (deferTimedOut) this.deadlineWon = true;
          this.remove(id, work);
          if (work instanceof OverlapWork) work.forgetResult();
          const { data, errors } = result;
          if (data === null) {
            work.discard();
            (completed ??= []).push(errors?.length ? { id, errors } : { id });
          } else if (work instanceof OverlapWork) {
            const parts = work.publish((patches ??= []));
            (completed ??= []).push({ id });
            (stagedOwners ??= []).push({ kind: 'overlap', work, parts });
          } else {
            const patchIndex =
              (patches ??= []).push(errors ? { id, data, errors } : { id, data }) - 1;
            const completedIndex = (completed ??= []).push({ id }) - 1;
            if (work.firstWork) {
              (stagedOwners ??= []).push({ kind: 'defer', work, patchIndex, completedIndex });
            } else if (work.signalHolder) {
              work.signalHolder = undefined;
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
              Boolean(drained.failed || drained.terminalErrors?.length),
              !drained.timedOut,
            );
            completedIndex =
              (completed ??= []).push(
                drained.terminalErrors?.length ? { id, errors: drained.terminalErrors } : { id },
              ) - 1;
          } else if (this.work.size > 1) {
            this.work.delete(id);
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
      } else if (this.settledHead >= maxPayloadEntries && this.settledHead * 2 >= settled.length) {
        settled = this.settled = settled.slice(this.settledHead);
        this.settledHead = 0;
      }

      if (timedOut) {
        const finalPatches = patches ?? [];
        const finalCompleted = completed ?? [];
        let announced: PendingResult[] | undefined;
        if (stagedOwners) {
          let droppedAny = false;
          for (const owner of stagedOwners) {
            if (owner.kind === 'overlap') {
              announced = this.announceOverlap(owner.work, owner.parts, announced);
            } else if (owner.kind === 'defer') {
              const { work, patchIndex, completedIndex } = owner;
              const existing = finalPatches[patchIndex] as {
                id: string;
                data: Record<string, unknown>;
                errors?: readonly ResponseError[];
              };
              const mergedErrors = existing.errors ? [...existing.errors] : [];
              const folded = this.foldTimedOutStage(work, existing.data, work.path, mergedErrors);
              if (folded === null) {
                droppedAny = true;
                (finalPatches as (IncrementalPatch | undefined)[])[patchIndex] = undefined;
                finalCompleted[completedIndex] = mergedErrors.length
                  ? { id: work.id, errors: mergedErrors }
                  : { id: work.id };
              } else if (mergedErrors.length) {
                finalPatches[patchIndex] = { id: work.id, data: folded, errors: mergedErrors };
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
              if (!this.foldTimedOutStreamStages(stages, items, start, work.path, mergedErrors)) {
                droppedAny = true;
                (finalPatches as (IncrementalPatch | undefined)[])[patchIndex] = undefined;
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
          value: this.completeTimedOut(finalCompleted, finalPatches, announced),
        };
      }

      let pendingResults: PendingResult[] | undefined;
      if (stagedOwners) {
        for (const owner of stagedOwners) {
          if (owner.kind === 'defer') {
            pendingResults = this.announceStage(owner.work, pendingResults);
          } else if (owner.kind === 'overlap') {
            pendingResults = this.announceOverlap(owner.work, owner.parts, pendingResults);
          } else {
            for (const stage of owner.stages) {
              pendingResults = this.announceStage(stage, pendingResults);
            }
          }
        }
      }

      if (pendingResults || patches?.length || completed) {
        const value: {
          -readonly [K in keyof SubsequentIncrementalPayload]: SubsequentIncrementalPayload[K];
        } = { hasNext: this.work.size !== 0 };
        if (pendingResults) value.pending = pendingResults;
        if (patches?.length) value.incremental = patches;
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
      if (work.kind === 'defer') work.discard();
      else work.discardBuffered();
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
    announced?: PendingResult[],
  ): IncrementalPayload {
    this.deadlineWon = true;
    this.flushTimer?.cancel();
    this.lookaheadTimer?.cancel();
    let pendingResults = announced;
    for (const work of this.work.values()) {
      if (work instanceof OverlapWork) {
        const { data, errors } = work.result ?? work.timedOut();
        if (data === null) {
          work.discard();
          completed.push({ id: work.id, errors });
        } else {
          const parts = work.publish(patches);
          completed.push({ id: work.id });
          pendingResults = this.announceOverlap(work, parts, pendingResults);
        }
        continue;
      }
      const dead = work.pruned || !work.alive();
      if (dead && (work.kind !== 'stream' || !work.hasBuffered())) {
        work.pruned = true;
        work.cancelStage();
        if (work.kind === 'defer') work.discard();
        else if (work.hasBuffered() || work.pendingRead !== undefined) {
          work.discardBuffered();
        }
        completed.push({ id: work.id });
        continue;
      }
      if (work.kind === 'stream') {
        if (work.hasBuffered()) {
          const drained = work.drain();
          let live = true;
          let streamErrors = drained.errors ? [...drained.errors] : undefined;
          if (drained.items.length > 0 && drained.stages) {
            const merged = streamErrors ?? (streamErrors = []);
            live = this.foldTimedOutStreamStages(
              drained.stages,
              drained.items,
              drained.start,
              work.path,
              merged,
            );
          } else if (drained.stages) {
            for (const stage of drained.stages) this.discardStage(stage);
          }
          if (!live) {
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
          completed.push(errors?.length ? { id: work.id, errors } : { id: work.id });
        } else if (work.firstWork) {
          const mergedErrors = errors ? [...errors] : [];
          const folded = this.foldTimedOutStage(work, data, work.path, mergedErrors);
          if (folded === null) {
            completed.push(
              mergedErrors.length ? { id: work.id, errors: mergedErrors } : { id: work.id },
            );
          } else {
            patches.push(
              mergedErrors.length
                ? { id: work.id, data: folded, errors: mergedErrors }
                : { id: work.id, data: folded },
            );
            completed.push({ id: work.id });
          }
        } else {
          patches.push(errors ? { id: work.id, data, errors } : { id: work.id, data });
          completed.push({ id: work.id });
        }
        continue;
      }
      const { errors, patch } = this.timeoutWork(work);
      if (patch) patches.push(patch);
      completed.push(errors?.length ? { id: work.id, errors } : { id: work.id });
    }

    return {
      hasNext: false,
      ...(pendingResults ? { pending: pendingResults } : {}),
      ...(patches.length ? { incremental: patches } : {}),
      completed,
    };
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
    if (this.firstWork) this.discardStage(this);
    if (this.started && (this.singleDefer || this.workById?.size)) {
      for (const work of this.work.values()) {
        if (work.kind === 'defer') work.discard();
        else work.discardBuffered();
      }
    }

    this.singleDefer = undefined;
    this.workById?.clear();
    this.launching = undefined;
    if (this.activeWork) {
      for (const work of this.activeWork) {
        work.inFlight = false;
        work.cancelStage();
      }
      this.activeWork.clear();
    }
    this.inFlightCount = 0;
    if (this.settled) this.settled.length = 0;
    this.settledHead = 0;
    this.reservedPending = 0;
    this.nulledClaims = undefined;
    if (!this.activeSources) return;
    for (const source of this.activeSources) this.release(source);
  }
}
