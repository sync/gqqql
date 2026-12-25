import {
  defaultMethod,
  directResolver,
  ownedArguments,
  disableErrorPropagation,
  returnedErrors,
  type DirectColumnAccessor,
  type DirectColumnBinder,
  type ExecutionIntegrationOptions,
} from './integration';
// @ref LLP 0009#executor
import { Kind, type SelectionSet, type TypeRef } from '@gqqql/ast';
import { formatError, markSafeError, type ErrorRecord, type ResponseError } from '@gqqql/errors';
import type { ExecutionResult } from './response';
import {
  hasPossibleType,
  introspectSchema,
  introspectType,
  type InputType,
  type IntrospectionObject,
  type Object as ObjectType,
} from '@gqqql/schema/internal';
import { type ScalarHooks, EMPTY_VALUES, type CoercionResult } from '@gqqql/values';
import {
  builtinPropertyResultCoercers,
  compileOwnedArguments,
  createValueMap,
  directScalarResult,
  type EnumMappings,
} from '@gqqql/values/internal';
import {
  collectFields,
  streamSuppressed,
  FragmentArgumentError,
  rootFieldSchedule,
  scopedVariables,
  type CollectionStop,
  type FragmentHosts,
  type FieldPlan,
  type IncrementalSelection,
  type OperationPlan,
  type OverlapGroup,
  type OverlapSelection,
  type SelectionScope,
} from './plan';
import {
  closeIterator,
  isSourceStream,
  type CleanupListener,
  abortStageHolder,
  onAbort,
  type AbortSource,
  type StageSignalHolder,
  StreamCancellation,
} from './stream';
import type {
  FragmentScope,
  IncrementalDelivery,
  KnownHosts,
  OverlapClaims,
  OverlapTarget,
  StageCollector,
} from './incremental';
import { canProjectArrays, responseRecord, wideResponseThreshold } from './projector';
import { expansionBudget, isList, type ExpansionBudget } from './expansion';
import { tryDepthCompletion } from './depth';
import {
  MappedList,
  failureCause,
  getLazySelect,
  lazy,
  loaderConfiguration,
  pendingPromise,
  validateLazy,
} from './resolver-values';
import {
  fieldFailure,
  hasObjectLoader,
  isFieldFailure,
  isLazy,
  lookup,
  message,
  pending,
  quiet,
  quietEntry,
  readFieldProperty,
  type AbstractResolver,
  type Arguments,
  type BatchResolver,
  type FieldResolver,
  type LazyValue,
  type LoaderSource,
  type PlainFieldResolver,
  type PromiseOrValue,
  type ResolverField,
  type ResolverOptions,
  type ResponsePath,
} from './resolvers';

import { IndexedResolverView } from './indexed-resolver-view';
import {
  cachedFields,
  resolverChildren,
  selectionFor,
  selectionKey,
  type SelectionSource,
  type CollectedFields,
} from './selection';
import { dispatchStep, RecipeScope, recipeKey, type RecipeScopeIndex } from './operation-recipe';
import {
  deadlineError,
  deadlineExceeded,
  deadlinePassed,
  ExecutionDeadline,
  fieldTimeout,
  iterableDeadlineStride,
  operationDeadline,
  type DeadlineOptions,
} from './deadline';

const {
  canonicalBooleanResult,
  canonicalFloatResult,
  canonicalIDResult,
  canonicalIntResult,
  canonicalStringResult,
} = builtinPropertyResultCoercers;

const development = globalThis.process?.env?.NODE_ENV === 'development';
const aborted = Symbol('aborted');
type ExecutionError = ErrorRecord & { readonly [aborted]?: true };

export const fieldErrorLimitError: ResponseError = markSafeError(
  {
    message: 'GraphQL operation exceeds maxFieldErrors.',
    extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
  },
  { code: 'OPERATION_LIMIT_EXCEEDED' },
);

function formatExecutionError(error: ExecutionError) {
  const formatted = formatError(error);
  return error[aborted] ? markSafeError(formatted) : formatted;
}

const pendingColumnMinRows = 8;
const pendingColumnTail = 64;
const arrayIterator = Array.prototype[Symbol.iterator];

const releasedTarget: Data = {};
const emptyResponse = {};

// @ref LLP 0009#result-representation
function wideResponse(scope: SelectionScope | undefined, type: ObjectType): boolean {
  if (!(scope instanceof RecipeScope) || scope.groups.length !== 1) return false;
  const group = scope.groups[0];
  return group.type === type && group.fields.length >= wideResponseThreshold;
}

const emptyArguments = { ok: true, value: EMPTY_VALUES } as const;

type Data = Record<string, unknown>;
type Key = string | number;
const enum PositionFlag {
  CursorMask = 3,
  NonCursor = 1,
  CursorOpen = 2,
  CursorClosed = 3,
  CancelledCursor = 4,
  HasSharedSignal = 8,
}

export interface Position {
  readonly listDepth: number;
  readonly parent: Position | undefined;
  readonly listOwner: Position | undefined;
  readonly key: Key;
  readonly depth: number;
  readonly required: boolean;
  target: Data | unknown[];
  readonly slot: Key;
  dead: boolean;
  flags: number;
  openCursors: number;
  ownedSignals: SignalScope[] | undefined;
  sharedSignal: SignalScope | undefined;
  lcaScopes: SignalScope[] | undefined;
  loadedObject: string | undefined;
}

type ScalarResume = readonly [number, unknown, Position?];

export interface Target {
  readonly position: Position;
  readonly source: unknown;
  readonly data: Data;
}

interface ColumnBatch {
  readonly listDepth: number;
  readonly depth: number;
  readonly parent: Position | ColumnBatch;
  readonly key: Key | undefined;
  readonly required: boolean;
  readonly targets: readonly Data[] | unknown[];
  readonly indices: readonly number[] | undefined;
  readonly sources: readonly unknown[];
  readonly datas: readonly Data[];
  positions: (Position | undefined)[] | undefined;
}

// @ref LLP 0009#executor
function createColumnBatch(
  parent: Position | ColumnBatch,
  key: Key | undefined,
  required: boolean,
  targets: ColumnBatch['targets'],
  sources: readonly unknown[],
  datas: readonly Data[],
  indices?: readonly number[],
): ColumnBatch {
  return {
    listDepth: key === undefined ? parent.listDepth + 1 : parent.listDepth,
    depth: parent.depth + 1,
    parent,
    key,
    required,
    targets,
    indices,
    sources,
    datas,
    positions: undefined,
  };
}

const emptyTargets: Target[] = [];

function batchPosition(batch: ColumnBatch, i: number): Position {
  const existing = batch.positions?.[i];
  if (existing) return existing;

  const parent = batch.parent;
  const slot = batch.indices ? batch.indices[i] : i;
  const parentPos = 'sources' in parent ? batchPosition(parent, slot) : parent;
  const key = batch.key !== undefined ? batch.key : slot;
  const target =
    batch.key !== undefined
      ? (batch.targets as readonly Data[])[slot]
      : (batch.targets as unknown[]);
  const pos = createPosition(parentPos, key, batch.required, target, key);
  (batch.positions ??= new Array<Position | undefined>(batch.datas.length))[i] = pos;
  return pos;
}

function isBatchAlive(batch: ColumnBatch, i: number): boolean {
  const pos = batch.positions?.[i];
  if (pos) return isAlive(pos);
  const parent = batch.parent;
  return 'sources' in parent
    ? isBatchAlive(parent, batch.indices ? batch.indices[i] : i)
    : isAlive(parent);
}

function materializeBatch(batch: ColumnBatch): Target[] {
  const { sources, datas } = batch;
  const length = datas.length;
  const records = new Array<Target>(length);
  for (let i = 0; i < length; i++) {
    records[i] = { position: batchPosition(batch, i), source: sources[i], data: datas[i] };
  }
  return records;
}

function initBatchIndices(count: number): number[] {
  const indices = new Array<number>(count);
  for (let k = 0; k < count; k++) indices[k] = k;
  return indices;
}

function flushWorkBatch(work: Work): Target[] {
  if (work.batch) {
    work.records = materializeBatch(work.batch);
    work.batch = undefined;
  }
  return work.records;
}

function requiresTimedPositions(plan: OperationPlan): boolean {
  const program = (plan.scopes as RecipeScopeIndex)[recipeKey]?.program;
  const set = plan.operation.selectionSet;
  return program
    ? (program.timedPositions ??= inspectTimedPositions(set))
    : inspectTimedPositions(set);
}

function inspectTimedPositions(set: SelectionSet): boolean {
  if (set.selections.length !== 1) return true;
  const remaining = [set];
  while (remaining.length) {
    for (const node of remaining.pop()!.selections) {
      if (node.kind !== Kind.Field || node.directives.length || node.name === '__typename') {
        return true;
      }
      if (node.selectionSet) remaining.push(node.selectionSet);
    }
  }
  return false;
}

function recordsOf(target: Target | Target[]): Target[] {
  return Array.isArray(target) ? target : [target];
}

function appendRecords(records: Target[], target: Target | Target[]): void {
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) records.push(target[i]);
  } else records.push(target);
}

type WorkFields = readonly FieldPlan[] | undefined;

interface Work<Fields extends WorkFields = WorkFields> {
  readonly depth: number;
  readonly scope: SelectionScope;
  readonly type: ObjectType;
  records: Target[];
  readonly fields: Fields;
  batch: ColumnBatch | undefined;
}

// @ref LLP 0009#executor
function createWork<Fields extends WorkFields>(
  depth: number,
  scope: SelectionScope,
  type: ObjectType,
  records: Target[],
  fields: Fields,
  batch?: ColumnBatch,
): Work<Fields> {
  return { depth, scope, type, records, fields, batch };
}

const shallowQueueLimit = 32;
const maxUnreadEntries = 1024;
const smallWaveLimit = 8;
type Wave = Work | Work[] | Map<SelectionScope, Map<ObjectType, Work>>;

interface OverflowQueue {
  readonly waves: Map<number, Wave>;
  readonly depths: number[];
}

function pushDepth(heap: number[], depth: number): void {
  let index = heap.length;
  heap.push(depth);
  while (index > 0) {
    const parent = (index - 1) >>> 1;
    const value = heap[parent];
    if (value <= depth) break;
    heap[index] = value;
    index = parent;
  }
  heap[index] = depth;
}

function popDepth(heap: number[]): number {
  const min = heap[0];
  const last = heap.pop()!;
  const length = heap.length;
  if (length > 0) {
    let index = 0;
    for (;;) {
      const left = (index << 1) + 1;
      if (left >= length) break;

      const right = left + 1;
      const child = right < length && heap[right] < heap[left] ? right : left;
      const value = heap[child];
      if (last <= value) break;
      heap[index] = value;
      index = child;
    }
    heap[index] = last;
  }
  return min;
}

interface Pending {
  readonly cursor?: ListCursor;
  readonly dynamic?: boolean;
  readonly positions: readonly Position[];
  cursorOwner?: Position;
  live?: number;
}

interface PendingColumn {
  readonly prefix: boolean;
  readonly positions: (Position | undefined)[];
  remaining: number;
  tickets?: WeakMap<Position, Pending>;
}

interface PendingIndex {
  readonly byBoundary: Map<Position, Set<Pending>>;
  readonly unindexed: Set<Pending>;
}

interface SignalScope {
  readonly controller: AbortController;
  positions: readonly Position[];
  batchPositions?: readonly Position[];
  owner?: ResolverState;
  hasCursors?: boolean;
  sharedIndexed?: boolean;
  lca?: Position;
  lcaIndex?: number;
  batchLive?: number;
  readonly anchor?: Position;
  live?: number;
}

const unsettled = Symbol('unsettled loader result');

interface Deferred<Context> {
  readonly lazy: LazyValue<unknown, Context>;
  readonly position: Position;
  readonly type: TypeRef;
  readonly field: FieldPlan;
  readonly args: Arguments;
  readonly fieldValue: boolean;
  ownerTicket?: Pending;
  result: unknown;
}

interface LoaderBatch<Context> {
  readonly requests: Deferred<Context>[];
  readonly positions: Position[];
  positionIndices?: Map<Position, number>;
  signal: AbortSignal;
  readonly scope: SignalScope | undefined;
  remaining: number;
}
interface LoaderPending<Context> {
  readonly requests: Deferred<Context>[];
  readonly positions: Position[];
  batch: LoaderBatch<Context> | undefined;
  ticket?: Pending;
}
type LoaderEntry<Context> = LoaderPending<Context> | { readonly value: unknown };
interface LoaderQueue<Context> {
  pending?: {
    readonly sources: Map<LoaderSource<unknown, Context>, Deferred<Context>[]>;
    readonly ordered: Deferred<Context>[];
  };
  cacheEpoch?: number;
  cache?: Map<LoaderSource<unknown, Context>, Map<unknown, LoaderEntry<Context>>>;
}

type Leaf = Extract<InputType, { kind: typeof Kind.ScalarType | typeof Kind.EnumType }>;

export type LeafCoercer = (value: unknown) => unknown;

export interface Coercion {
  readonly enums?: EnumMappings;
  rootFields?: readonly FieldPlan[];
  leafCoercer(type: Leaf): LeafCoercer;
  arguments(field: FieldPlan): CoercionResult<Arguments>;
  leaf(type: Leaf, value: unknown): unknown;
}

function primitive(type: Leaf) {
  if (type.kind === Kind.ScalarType) {
    switch (type.name) {
      case 'Boolean':
        return canonicalBooleanResult;
      case 'Float':
        return canonicalFloatResult;
      case 'ID':
        return canonicalIDResult;
      case 'Int':
        return canonicalIntResult;
      case 'String':
        return canonicalStringResult;
    }
  }
}

interface LeafState extends Coercion {
  readonly scalars: ReadonlyMap<string, ScalarHooks> | undefined;
  coercers: Map<Leaf, LeafCoercer> | undefined;
}

function compileDirectLeaf(type: Leaf, state: LeafState): LeafCoercer {
  if (type.kind === Kind.EnumType) {
    const name = type.name;
    const values = state.enums?.get(type.valueMap)?.output ?? type.valueMap;
    return value => {
      const member = typeof value === 'string' ? values.get(value) : undefined;
      if (member) return member.name;
      throw { message: `Expected a result enum value of type "${name}".` };
    };
  }
  return primitive(type) ?? directScalarResult(type.name, state.scalars?.get(type.name));
}

function leafCoercer(this: LeafState, type: Leaf): LeafCoercer {
  const coercers = (this.coercers ??= new Map());
  let coercer = coercers.get(type);
  if (!coercer) coercers.set(type, (coercer = compileDirectLeaf(type, this)));
  return coercer;
}

function leaf(this: Coercion, type: Leaf, value: unknown): unknown {
  const builtin = primitive(type);
  return builtin ? builtin(value) : this.leafCoercer(type)(value);
}

export function createCoercion(
  scalars: LeafState['scalars'],
  bind: Coercion['arguments'],
  enums?: EnumMappings,
): Coercion {
  const coercion: LeafState = {
    scalars,
    enums,
    arguments: bind,
    leaf,
    leafCoercer,
    rootFields: undefined,
    coercers: undefined,
  };
  return coercion;
}

export function isAlive(position: Position): boolean {
  for (let current: Position | undefined = position; current; current = current.parent) {
    if (current.dead) return false;
  }
  return true;
}

// @ref LLP 0010#overlapping-fragments
function isKnownAlive(position: Position, known: Map<Position, boolean>): boolean {
  let found: Position | undefined = position;
  while (found && !found.dead && !known.has(found)) found = found.parent;
  const live = !found || known.get(found) === true;
  for (let passed = position; passed !== found && passed; passed = passed.parent!) {
    known.set(passed, live);
  }
  return live;
}

// @ref LLP 0009#executor
function pruneColumn(column: PendingColumn): boolean {
  for (let i = 0; i < column.positions.length; i++) {
    const position = column.positions[i];
    if (position && !isAlive(position)) {
      column.positions[i] = undefined;
      column.remaining--;
    }
  }
  return column.remaining > 0;
}

function splitColumn(column: PendingColumn, active: Set<Pending | PendingColumn>): void {
  const tickets = (column.tickets = new WeakMap<Position, Pending>());
  for (const position of column.positions) {
    if (!position || !isAlive(position)) continue;
    const individual = { positions: [position] };
    tickets.set(position, individual);
    active.add(individual);
  }
  column.positions.length = 0;
}

function someAlive(work: { readonly positions: readonly Position[]; live?: number }): boolean {
  const positions = work.positions;
  const length = positions.length;
  let index = work.live !== undefined && work.live < length ? work.live : 0;
  for (let remaining = length; remaining > 0; remaining--) {
    if (isAlive(positions[index])) {
      work.live = index;
      return true;
    }
    if (++index === length) index = 0;
  }
  return false;
}

function pathHasPrefix(
  prefix: ResponsePath,
  position: Position,
  basePath: ResponsePath | undefined,
): boolean {
  const baseLen = basePath ? basePath.length : 0;
  if (prefix.length > baseLen + position.depth) return false;
  for (let i = 0; i < baseLen && i < prefix.length; i++) {
    if (prefix[i] !== basePath![i]) return false;
  }

  if (prefix.length <= baseLen) return true;

  let current: Position | undefined = position;
  for (let skip = baseLen + position.depth - prefix.length; skip > 0; skip--) {
    current = current!.parent;
  }

  for (let i = prefix.length - 1; i >= baseLen; i--) {
    if (prefix[i] !== current!.key) return false;
    current = current!.parent;
  }

  return true;
}

function setCursorState(position: Position, state: PositionFlag): void {
  position.flags = (position.flags & ~PositionFlag.CursorMask) | state;
}

function markNonCursor(position: Position): void {
  if (!(position.flags & PositionFlag.CursorMask)) position.flags |= PositionFlag.NonCursor;
}

function releaseCursorOwner(owner: Position | undefined): void {
  if (
    owner &&
    --owner.openCursors === 0 &&
    (owner.flags & PositionFlag.CursorMask) === PositionFlag.CursorOpen
  ) {
    setCursorState(owner, PositionFlag.CursorClosed);
  }
}

function finishCursorOwner(owner: Position | undefined, reason?: unknown): void {
  if (!owner || owner.openCursors > 0) return;
  if (owner.flags & PositionFlag.CancelledCursor) {
    abortOwnerSignals(owner, undefined, reason);
    return;
  }
  const shared = owner.sharedSignal;
  if (
    shared &&
    !shared.controller.signal.aborted &&
    !sharedAlive(shared) &&
    hasCancelledPosition(shared)
  ) {
    shared.owner?.signals?.cancel(shared);
    if (!shared.controller.signal.aborted) shared.controller.abort(reason);
  }
}

function abandonCursorOwner(owner: Position | undefined): void {
  releaseCursorOwner(owner);
  finishCursorOwner(owner);
}

function releaseTicketOwner(ticket: Pending, abandon = false): void {
  const owner = ticket.cursorOwner;
  if (!owner) return;
  ticket.cursorOwner = undefined;
  if (abandon) abandonCursorOwner(owner);
  else releaseCursorOwner(owner);
}

function sharedAlive(scope: SignalScope, boundary?: ResponsePath): boolean {
  const positions = scope.batchPositions ?? scope.positions;
  const length = positions.length;
  const hasCursors = scope.hasCursors;
  const finished = scope.owner?.finished;
  const basePath = boundary && scope.owner?.basePath;
  let index = scope.batchLive ?? 0;
  let permanent = true;
  while (index < length) {
    const position = positions[index];
    const cursor = position.flags & PositionFlag.CursorMask;
    if (
      !isAlive(position) ||
      (hasCursors && !(cursor === PositionFlag.CursorOpen || (!finished && cursor === 0)))
    ) {
      index++;
      if (permanent) scope.batchLive = index;
      continue;
    }
    if (boundary && pathHasPrefix(boundary, position, basePath)) {
      permanent = false;
      index++;
      continue;
    }
    if (permanent) scope.batchLive = index;
    return true;
  }

  if (permanent) scope.batchLive = length;
  return false;
}

function hasCancelledPosition(scope: SignalScope): boolean {
  const positions = scope.batchPositions ?? scope.positions;
  for (let i = 0; i < positions.length; i++) {
    const position = positions[i];
    if (!isAlive(position) || position.flags & PositionFlag.CancelledCursor) return true;
  }
  return false;
}

function markSharedAncestors(start: Position | undefined): void {
  for (
    let position = start;
    position && !(position.flags & PositionFlag.HasSharedSignal);
    position = position.parent
  ) {
    position.flags |= PositionFlag.HasSharedSignal;
  }
}

function lowestCommonAncestor(a: Position, b: Position): Position {
  let left = a;
  let right = b;
  while (left.depth > right.depth) left = left.parent!;
  while (right.depth > left.depth) right = right.parent!;
  while (left !== right) {
    left = left.parent!;
    right = right.parent!;
  }

  return left;
}

export function commonAncestor(positions: readonly Position[]): Position {
  let lca = positions[0];
  let passed: Set<Position> | undefined;
  for (let i = 1; i < positions.length && lca.parent; i++) {
    let position = positions[i];
    if (position.parent === lca) continue;
    while (position.depth > lca.depth && !passed?.has(position)) {
      (passed ??= new Set()).add(position);
      position = position.parent!;
    }
    if (position.depth <= lca.depth) lca = lowestCommonAncestor(lca, position);
  }
  return lca;
}

function detachLca(scope: SignalScope): void {
  const lca = scope.lca;
  if (!lca) return;

  const list = lca.lcaScopes;
  const idx = scope.lcaIndex!;
  scope.lca = undefined;
  scope.lcaIndex = undefined;
  if (!list || idx >= list.length || list[idx] !== scope) return;

  const last = list.pop()!;
  if (idx < list.length) {
    list[idx] = last;
    last.lcaIndex = idx;
  }
  if (!list.length) lca.lcaScopes = undefined;
}

class SignalScopes {
  readonly #live = new Set<SignalScope>();
  #byBoundary?: Map<Position, Set<SignalScope>>;

  [Symbol.iterator](): IterableIterator<SignalScope> {
    return this.#live.values();
  }

  has(scope: SignalScope): boolean {
    return this.#live.has(scope);
  }

  add(scope: SignalScope): void {
    if (this.#live.has(scope)) return;
    this.#live.add(scope);
    let anchor = scope.anchor;
    if (!anchor) {
      const positions = scope.batchPositions ?? scope.positions;
      anchor = commonAncestor(positions);
      scope.lca = anchor;
      const list = (anchor.lcaScopes ??= []);
      scope.lcaIndex = list.length;
      list.push(scope);
      if (!scope.sharedIndexed) {
        scope.sharedIndexed = true;
        const skipSelf = scope.batchPositions !== undefined;
        for (let i = 0; i < positions.length; i++) {
          markSharedAncestors(skipSelf ? positions[i].parent : positions[i]);
        }
      }
    }
    const byBoundary = (this.#byBoundary ??= new Map());
    for (let position = anchor; position.parent; position = position.parent) {
      if (position.required) continue;
      let scopes = byBoundary.get(position);
      if (!scopes) byBoundary.set(position, (scopes = new Set()));
      scopes.add(scope);
    }
  }

  widenShared(scope: SignalScope, added: Position): void {
    const prev = scope.lca;
    if (!prev || !this.#live.has(scope)) return;

    const next = lowestCommonAncestor(prev, added);
    if (next === prev) return;

    const byBoundary = this.#byBoundary;
    if (byBoundary) {
      for (let position = prev; position !== next && position.parent; position = position.parent) {
        if (position.required) continue;
        const scopes = byBoundary.get(position);
        if (scopes?.delete(scope) && !scopes.size) byBoundary.delete(position);
      }
    }
    detachLca(scope);
    scope.lca = next;
    const list = (next.lcaScopes ??= []);
    scope.lcaIndex = list.length;
    list.push(scope);
  }

  delete(scope: SignalScope): void {
    if (!this.#live.delete(scope)) return;

    const anchor = scope.anchor ?? scope.lca;
    if (!scope.anchor) detachLca(scope);
    const byBoundary = this.#byBoundary;
    if (!byBoundary || !anchor) return;
    for (let position = anchor; position.parent; position = position.parent) {
      if (position.required) continue;
      const scopes = byBoundary.get(position);
      if (scopes?.delete(scope) && !scopes.size) byBoundary.delete(position);
    }
  }

  clear(): void {
    for (const scope of this.#live) detachLca(scope);
    this.#live.clear();
    this.#byBoundary = undefined;
  }

  cancel(scope: SignalScope): void {
    this.delete(scope);
    scope.controller.abort();
  }

  private checkShared(scope: SignalScope): void {
    if (scope.hasCursors) {
      if (!sharedAlive(scope)) {
        if (hasCancelledPosition(scope)) this.cancel(scope);
        else this.delete(scope);
      }
    } else if (!someAlive(scope)) {
      this.cancel(scope);
    }
  }

  cancelUnder(boundary: Position): void {
    if (!boundary.parent) {
      const scopes = [...this.#live];
      this.clear();
      for (const scope of scopes) scope.controller.abort();
      return;
    }
    if (boundary.required) {
      for (const scope of this.#live) this.checkShared(scope);
      return;
    }
    const scopes = this.#byBoundary?.get(boundary);
    if (scopes) {
      for (const scope of scopes) {
        if (scope.anchor) this.cancel(scope);
        else this.checkShared(scope);
      }
    }
    const direct = boundary.sharedSignal;
    if (direct && this.#live.has(direct)) this.checkShared(direct);
    if (boundary.flags & PositionFlag.HasSharedSignal) {
      for (let p: Position | undefined = boundary.parent; p; p = p.parent) {
        const atLca = p.lcaScopes;
        if (!atLca) continue;
        for (let i = atLca.length - 1; i >= 0; i--) {
          const scope = atLca[i];
          if (scope) this.checkShared(scope);
        }
      }
    }
  }
}

function path(position: Position, start = 0): Key[] {
  const keys = new Array<Key>(position.depth - start);
  let index = keys.length;
  for (let current = position; index; current = current.parent!) keys[--index] = current.key;
  return keys;
}

function fullPath(position: Position, basePath: ResponsePath | undefined): ResponsePath {
  const tail = path(position);
  return basePath ? [...basePath, ...tail] : tail;
}

// @ref LLP 0010#overlapping-fragments
export interface PathLink {
  readonly parent: PathLink | undefined;
  readonly keys: ResponsePath;
  readonly depth: number;
  readonly listDepth: number;
}

function linkedPath(link: PathLink, start = 0): Key[] {
  const path = new Array<Key>(link.depth - start);
  let index = path.length;
  for (let current: PathLink | undefined = link; index && current; current = current.parent) {
    const { keys } = current;
    for (let i = keys.length; index && i;) path[--index] = keys[--i];
  }
  return path;
}

// @ref LLP 0010#overlapping-fragments
export class StagePaths {
  itemBoundary = false;
  readonly depth: number;
  private links?: WeakMap<Position, PathLink>;

  constructor(
    readonly base: ResponsePath | undefined,
    readonly boundary: ResponsePath | undefined,
    readonly origin: PathLink | undefined,
  ) {
    this.depth = origin ? origin.depth : base ? base.length : 0;
  }

  of(position: Position): ResponsePath {
    return this.beneath(0, position);
  }

  beneath(depth: number, position: Position): ResponsePath {
    const { origin, base } = this;
    if (depth >= this.depth) return path(position, depth - this.depth);
    return fullPath(position, origin ? linkedPath(origin, depth) : base!.slice(depth));
  }

  linkTo(position: Position): PathLink {
    const links = (this.links ??= new WeakMap());
    const missing: Position[] = [];
    let link: PathLink | undefined;
    let current: Position | undefined = position;
    while (current && !(link = links.get(current))) {
      missing.push(current);
      current = current.parent;
    }

    for (let index = missing.length - 1; index >= 0; index--) {
      const { parent, key, depth, listDepth } = missing[index];
      const keys = parent ? [key] : (this.base ?? []);
      link = (!parent && this.origin) || {
        parent: link,
        keys,
        depth: this.depth + depth,
        listDepth,
      };
      links.set(missing[index], link);
    }

    return link!;
  }

  boundaryOf(position: Position): ResponsePath {
    let boundary = position;
    while (boundary.required && boundary.parent) boundary = boundary.parent;
    const { parent } = boundary;
    if (this.boundary && (!parent || (this.itemBoundary && !parent.parent))) return this.boundary;
    return this.of(this.itemBoundary && parent && !parent.parent ? parent : boundary);
  }
}

function positionSignalAlive(position: Position): boolean {
  return (
    isAlive(position) &&
    !((position.flags & PositionFlag.CancelledCursor) !== 0 && position.openCursors === 0)
  );
}

function signalFor(
  positions: readonly Position[],
  owned: SignalScope[],
  state: ResolverState,
  anchor?: Position,
  batch = false,
): AbortSignal {
  const controller = new AbortController();
  if (state.stageAborted) {
    controller.abort(state.stageReason);
    return controller.signal;
  }
  if (positions.some(positionSignalAlive)) {
    const scope: SignalScope = batch
      ? { controller, positions, batchPositions: positions, anchor }
      : { controller, positions, anchor };
    (state.signals ??= new SignalScopes()).add(scope);
    owned.push(scope);
  } else {
    controller.abort();
  }
  const stageSignal = state.stageTracked
    ? (state.stageSignal ??= new StreamCancellation())
    : undefined;
  if (stageSignal && state.deliverySignal) {
    return AbortSignal.any([state.deliverySignal.signal, controller.signal, stageSignal.signal]);
  }
  if (stageSignal) return AbortSignal.any([controller.signal, stageSignal.signal]);
  return state.deliverySignal
    ? AbortSignal.any([state.deliverySignal.signal, controller.signal])
    : controller.signal;
}

interface ResolverState extends SelectionSource, StageSignalHolder {
  readonly basePath?: ResponsePath;
  readonly deliverySignal?: StreamCancellation;
  readonly stageTracked?: boolean;
  finished?: boolean;
  signals?: SignalScopes;
}

function batchFieldPath(
  batch: ColumnBatch,
  i: number,
  fieldKey: Key,
  basePath: ResponsePath | undefined,
): Key[] {
  const baseLength = basePath ? basePath.length : 0;
  const keys = new Array<Key>(baseLength + batch.depth + 1);
  if (basePath) for (let k = 0; k < baseLength; k++) keys[k] = basePath[k];
  let cursor = baseLength + batch.depth;
  keys[cursor] = fieldKey;
  let current: Position | ColumnBatch = batch;
  let row = i;
  while ('sources' in current) {
    const slot = current.indices ? current.indices[row] : row;
    keys[--cursor] = current.key !== undefined ? current.key : slot;
    current = current.parent;
    row = slot;
  }

  for (let pos = current; pos.parent; pos = pos.parent) keys[--cursor] = pos.key;
  return keys;
}

class DirectColumnAccess implements DirectColumnAccessor {
  activeIndex = -1;
  activePosition: Position | undefined;
  #signals?: Map<number, AbortSignal>;

  constructor(
    private readonly field: FieldPlan,
    private readonly batch: ColumnBatch,
    private readonly state: ResolverState,
  ) {}

  get node() {
    return this.field.node;
  }
  get mergedNodes() {
    return this.field.mergedNodes;
  }
  get hasChildren() {
    return this.field.children !== undefined;
  }
  get variables() {
    return this.state.variables;
  }

  begin(index: number): void {
    this.activeIndex = index;
    this.activePosition = undefined;
  }

  path(index: number): ResponsePath {
    return batchFieldPath(this.batch, index, this.field.responseKey, this.state.basePath);
  }

  signal(index: number): AbortSignal {
    let signal = this.#signals?.get(index);
    if (signal) return signal;

    const position = createPosition(
      batchPosition(this.batch, index),
      this.field.responseKey,
      !this.field.nullable,
      this.batch.datas[index],
    );
    if (index === this.activeIndex) this.activePosition = position;
    signal = signalFor([position], (position.ownedSignals ??= []), this.state, position);
    (this.#signals ??= new Map()).set(index, signal);
    return signal;
  }
}

let viewPosition: (view: LazyPositionResolverView, materialize: boolean) => Position | undefined;

class LazyPositionResolverView implements ResolverField {
  readonly #plan: FieldPlan;
  readonly #args: Arguments;
  readonly #state: ResolverState;
  #position: Position | ColumnBatch;
  #data?: Data | number;
  #signal: AbortSignal | undefined;
  #otherSignals: Map<number, AbortSignal> | undefined;

  constructor(
    plan: FieldPlan,
    args: Arguments,
    state: ResolverState,
    position: Position | ColumnBatch,
    data?: Data | number,
  ) {
    this.#plan = plan;
    this.#args = args;
    this.#state = state;
    this.#position = position;
    this.#data = data;
  }

  static {
    viewPosition = (view, materialize) => {
      if (view.#data !== undefined) {
        if (!materialize) return;
        if (typeof view.#data === 'number') {
          const batch = view.#position as ColumnBatch;
          const index = view.#data;
          view.#position = createPosition(
            batchPosition(batch, index),
            view.#plan.responseKey,
            !view.#plan.nullable,
            batch.datas[index],
          );
        } else {
          view.#position = createPosition(
            view.#position as Position,
            view.#plan.responseKey,
            !view.#plan.nullable,
            view.#data,
          );
        }
        view.#data = undefined;
      }
      return view.#position as Position;
    };
  }

  get name() {
    return this.#plan.name;
  }
  get responseKey() {
    return this.#plan.responseKey;
  }
  get definition() {
    return this.#plan.definition;
  }
  get parentType() {
    return this.#plan.parentType;
  }
  get namedReturnType() {
    return this.#plan.namedReturnType;
  }
  get coordinate() {
    return this.#plan.coordinate;
  }
  get nullable() {
    return this.#plan.nullable;
  }
  get node() {
    return this.#plan.node;
  }
  [selectionKey]() {
    return selectionFor(this.#state, this.#plan);
  }
  get children() {
    return resolverChildren(this.#state, this.#plan);
  }
  get mergedNodes() {
    return this.#plan.mergedNodes;
  }
  get streamSuppressed() {
    return streamSuppressed(this.#plan);
  }
  get schema() {
    return this.#state.plan.schema;
  }
  get fragments() {
    return this.#state.plan.fragments;
  }
  get args() {
    return this.#args;
  }
  get variables() {
    return this.#state.variables;
  }

  get signal() {
    return this.signalAt(0);
  }

  path(index = 0): ResponsePath {
    const current = viewPosition(this, true)!;
    const position = index === 0 ? current : [current][index];
    if (!position) throw new RangeError('Invalid resolver batch index.');
    return fullPath(position, this.#state.basePath);
  }

  signalAt(index: number): AbortSignal {
    const current = viewPosition(this, true)!;
    if (index === 0) return (this.#signal ??= this.#createSignal(current));

    const position = index === -1 ? current : [current][index];
    if (!position) throw new RangeError('Invalid resolver batch index.');

    const otherSignals = (this.#otherSignals ??= new Map());
    let signal = otherSignals.get(index);
    if (!signal) otherSignals.set(index, (signal = this.#createSignal(position)));
    return signal;
  }

  #createSignal(position: Position): AbortSignal {
    return signalFor([position], (position.ownedSignals ??= []), this.#state, position);
  }
}

class AbstractResolverView implements ResolverField {
  readonly #plan: FieldPlan;
  readonly #args: Arguments;
  readonly #state: ResolverState;
  readonly #position: Position;
  #path?: ResolverField['path'];
  #signalAt?: ResolverField['signalAt'];

  constructor(plan: FieldPlan, args: Arguments, state: ResolverState, position: Position) {
    this.#plan = plan;
    this.#args = args;
    this.#state = state;
    this.#position = position;
  }

  get name() {
    return this.#plan.name;
  }
  get responseKey() {
    return this.#plan.responseKey;
  }
  get definition() {
    return this.#plan.definition;
  }
  get parentType() {
    return this.#plan.parentType;
  }
  get namedReturnType() {
    return this.#plan.namedReturnType;
  }
  get coordinate() {
    return this.#plan.coordinate;
  }
  get nullable() {
    return this.#plan.nullable;
  }
  get node() {
    return this.#plan.node;
  }
  [selectionKey]() {
    return selectionFor(this.#state, this.#plan);
  }
  get children() {
    return resolverChildren(this.#state, this.#plan);
  }
  get mergedNodes() {
    return this.#plan.mergedNodes;
  }
  get streamSuppressed() {
    return streamSuppressed(this.#plan);
  }
  get schema() {
    return this.#state.plan.schema;
  }
  get fragments() {
    return this.#state.plan.fragments;
  }
  get args() {
    return this.#args;
  }
  get variables() {
    return this.#state.variables;
  }

  get signal() {
    return this.signalAt(0);
  }

  get path() {
    return (this.#path ??= (index = 0) => {
      if (index !== 0) throw new RangeError('Invalid resolver batch index.');
      return fullPath(this.#position, this.#state.basePath);
    });
  }

  get signalAt() {
    if (this.#signalAt) return this.#signalAt;

    const position = this.#position;
    const state = this.#state;
    let signal: AbortSignal | undefined;
    let batch: AbortSignal | undefined;
    return (this.#signalAt = (index: number) => {
      const owned = (position.ownedSignals ??= []);
      if (index === -1) return (batch ??= signalFor([position], owned, state));
      if (index !== 0) throw new RangeError('Invalid resolver batch index.');
      return (signal ??= signalFor([position], owned, state, position));
    });
  }
}

function isArrayLength(length: number): boolean {
  return typeof length === 'number' && length >>> 0 === length;
}

function arrayCapacity(length: number): number {
  return Number.isSafeInteger(length) && length > 0 ? Math.min(length, 65536) : 0;
}

function boundedArray(entries: readonly unknown[], length: number): Iterable<unknown> {
  return {
    [Symbol.iterator]() {
      let index = 0;
      return {
        next() {
          return index < length
            ? { done: false, value: entries[index++] }
            : { done: true, value: undefined };
        },
      };
    },
  };
}

function boundIterable(value: object, iterator: () => Iterator<unknown>): Iterable<unknown> {
  return {
    [Symbol.iterator]() {
      return Reflect.apply(iterator, value, []);
    },
  };
}

function createPosition(
  parent: Position | undefined,
  key: Key,
  required: boolean,
  target: Data | unknown[],
  slot = key,
  listDepth = parent ? parent.listDepth + (typeof key === 'number' ? 1 : 0) : 0,
): Position {
  return {
    parent,
    listOwner: typeof key === 'number' && parent ? (parent.listOwner ?? parent) : undefined,
    key,
    listDepth,
    depth: parent ? parent.depth + 1 : 0,
    required,
    target,
    slot,
    dead: false,
    flags: 0,
    openCursors: 0,
    ownedSignals: undefined,
    sharedSignal: undefined,
    lcaScopes: undefined,
    loadedObject: undefined,
  };
}

function write(position: Position, value: unknown): void {
  (position.target as Data)[position.slot] = value;
}

function isIntrospection(value: unknown): value is IntrospectionObject {
  return (
    value !== null &&
    typeof value === 'object' &&
    'typeName' in value &&
    'read' in value &&
    typeof value.read === 'function'
  );
}

export type CursorStep =
  | { readonly done: true; readonly raw?: undefined }
  | { readonly done: false; readonly value?: unknown; readonly raw?: IteratorResult<unknown> };

const cursorDone: CursorStep = { done: true, raw: undefined };

export function quietCursorStep(step: CursorStep | undefined): void {
  if (!step || step.done) return;

  if (step.raw) quietEntry(step.raw, 'value');
  else quiet(step.value);
}

function discardCursorStep(step: CursorStep): void {
  try {
    if (!step.done) quiet(readCursorValue(step));
  } catch {}
}

export function readCursorValue(step: {
  readonly done: false;
  readonly value?: unknown;
  readonly raw?: IteratorResult<unknown>;
}): unknown {
  if (!step.raw) return step.value;
  try {
    return step.raw.value;
  } catch (cause) {
    quietCursorStep(step);
    throw cause;
  }
}

function quietCandidateValue(candidate: unknown): void {
  if (candidate !== null && (typeof candidate === 'object' || typeof candidate === 'function')) {
    quietEntry(candidate, 'value');
  }
}

function fieldOwner(position: Position): Position {
  return position.listOwner ?? position;
}

function abortOwnerSignals(owner: Position, boundary?: ResponsePath, reason?: unknown): void {
  const owned = owner.ownedSignals;
  if (owned) {
    for (let i = 0; i < owned.length; i++) owned[i].controller.abort(reason);
  }
  const shared = owner.sharedSignal;
  if (shared && !shared.controller.signal.aborted && !sharedAlive(shared, boundary)) {
    shared.controller.abort(reason);
  }
}

export class ListCursor {
  done = false;
  private readonly owner: Position;
  private readonly acceptBound = (read: IteratorResult<unknown>): CursorStep => this.accept(read);

  constructor(
    private readonly source: Iterator<unknown> | AsyncIterator<unknown>,
    readonly scope: Position,
    readonly synchronous: boolean,
    private remaining?: number,
    private readonly plainArray = false,
    private readonly onCleanup?: CleanupListener,
  ) {
    const owner = (this.owner = fieldOwner(scope));
    owner.openCursors++;
    setCursorState(owner, PositionFlag.CursorOpen);
    if (owner.sharedSignal) owner.sharedSignal.hasCursors = true;
  }

  private finish(checkShared = true): void {
    if (this.done) return;
    this.done = true;
    if (--this.owner.openCursors === 0) {
      setCursorState(this.owner, PositionFlag.CursorClosed);
      if (checkShared) finishCursorOwner(this.owner);
    }
  }

  readonly alive = () => isAlive(this.scope);

  read(): PromiseOrValue<CursorStep> {
    if (this.done || this.remaining === 0) {
      this.finish();
      return cursorDone;
    }
    if (this.plainArray) {
      const result = this.source.next() as IteratorResult<unknown>;
      if (result.done) {
        this.finish();
        return cursorDone;
      }
      this.remaining!--;
      return result as CursorStep;
    }
    const result = this.source.next();
    if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
      let assimilated: Promise<CursorStep> | undefined;
      try {
        assimilated = pendingPromise(result, this.acceptBound, 1, quietCandidateValue);
      } catch (cause) {
        quietCandidateValue(result);
        throw cause;
      }
      if (assimilated) return assimilated;
    }
    return this.accept(result as IteratorResult<unknown>);
  }

  private accept(read: IteratorResult<unknown>): CursorStep {
    if (read === null || (typeof read !== 'object' && typeof read !== 'function')) {
      throw new TypeError('Iterator result is not an object');
    }

    let done: boolean | undefined;
    try {
      done = read.done;
    } catch (cause) {
      quietEntry(read, 'value');
      throw cause;
    }
    if (done) {
      this.finish();
      return cursorDone;
    }
    if (this.remaining !== undefined) this.remaining--;
    return { done: false, raw: read };
  }

  get bounded(): boolean {
    return this.remaining !== undefined;
  }

  hasRemainder(): boolean {
    if (this.remaining === 0) this.finish();
    return !this.done;
  }

  markDead(): void {
    this.scope.dead = true;
  }

  detach(markDead = true): boolean {
    if (markDead) this.scope.dead = true;
    const closedNow = !this.done;
    if (closedNow) {
      this.finish(false);
      this.owner.flags |= PositionFlag.CancelledCursor;
    }
    return closedNow;
  }

  finishCancel(closedNow: boolean, boundary?: ResponsePath, reason?: unknown): void {
    const owner = this.owner;
    if (!isAlive(owner) || (closedNow && owner.openCursors === 0)) {
      abortOwnerSignals(owner, boundary, reason);
    }
    if (closedNow) this.closeSource();
  }

  cancel(boundary?: ResponsePath, markDead = true, reason?: unknown): void {
    this.finishCancel(this.detach(markDead), boundary, reason);
  }

  close(): void {
    if (this.done) return;
    this.finish();
    this.closeSource();
  }

  private closeSource(): void {
    closeIterator(this.source, this.onCleanup);
  }

  static open(
    value: NonNullable<unknown>,
    synchronous: boolean,
    scope: Position,
    onCleanup?: CleanupListener,
  ): ListCursor | undefined {
    if (typeof value !== 'object') return undefined;

    const iterable = value as Partial<AsyncIterable<unknown> & Iterable<unknown>>;
    const asyncIterator = iterable[Symbol.asyncIterator];
    const iterator = synchronous ? iterable[Symbol.iterator] : undefined;
    let cursor: ListCursor;
    if (typeof asyncIterator === 'function') {
      cursor = new ListCursor(
        asyncIterator.call(iterable),
        scope,
        false,
        undefined,
        false,
        onCleanup,
      );
    } else if (typeof iterator === 'function') {
      const source = value instanceof MappedList ? value.source : value;
      const isArray =
        Array.isArray(source) &&
        (source === value ? iterator : source[Symbol.iterator]) ===
          Array.prototype[Symbol.iterator];
      const remaining = isArray ? source.length : undefined;
      cursor = new ListCursor(
        iterator.call(iterable),
        scope,
        true,
        remaining,
        isArray && source === value && canProjectArrays(),
        onCleanup,
      );
    } else {
      return undefined;
    }
    quiet(value);
    return cursor;
  }
}

// @ref LLP 0009#executor
export const enum DispatchMode {
  Ordinary,
  Cursor,
  Columns,
}

export class Engine<Context> {
  private mode = DispatchMode.Ordinary;
  private ready: Work<readonly FieldPlan[]> | undefined;
  private waves: (Wave | undefined)[] | undefined;
  private waveCount = 0;
  private minDepth = shallowQueueLimit;
  private maxDepth = -1;
  private overflowQueue: OverflowQueue | undefined;
  private lastEnqueued: Work | undefined;
  fields: CollectedFields | undefined;
  indexedTypes: ObjectType[] | undefined;
  indexedFields: (readonly FieldPlan[])[] | undefined;
  private argumentsCache?: Map<FieldPlan, ReturnType<Coercion['arguments']>>;
  private active: Set<Pending | PendingColumn> | undefined;
  private currentCursors: ListCursor[] | undefined;
  private readonly ownsArguments: boolean;
  private owned: Map<FieldPlan, ReturnType<typeof compileOwnedArguments>> | undefined;
  private ownedField: FieldPlan | undefined;
  private ownedCopy: ReturnType<typeof compileOwnedArguments> | undefined;
  private pendingIndex: PendingIndex | undefined;
  private scannedPending = false;
  private abortListener?: () => void;
  private views?: ResolverState;
  private lazyQueue: LoaderQueue<Context> | undefined;
  private errors: ExecutionError[] | undefined;
  private readonly context: Context;
  private readonly rootPosition: Position;
  private readonly result: { data: Data | null };
  private serial:
    | { readonly fields: readonly FieldPlan[]; readonly target: Target; index: number }
    | undefined;
  private completion?: { resolve(result: ExecutionResult): void; reject(cause: unknown): void };
  private deadlineMisses: Set<Position> | undefined;
  private expiredCursors: Set<Position> | undefined;
  private cancelled = false;
  private readonly expansion: ExpansionBudget | undefined;
  private limitError?: ResponseError;
  private fieldErrorCount = 0;
  private readonly maxFieldErrors: number;
  private scheduled = false;
  private finished = false;
  private readonly returnedErrors: boolean;
  private itemPositions: Position[] | undefined;
  private fragments?: Map<Position, FragmentScope | undefined>;
  claims?: OverlapClaims;
  readonly paths: StagePaths;

  constructor(
    private readonly plan: OperationPlan,
    private readonly options: ResolverOptions<Context>,
    private readonly variables: Arguments,
    private readonly coercion: Coercion,
    private deadline: DeadlineOptions[typeof operationDeadline],
    private cancellation: AbortSource | undefined = options.signal,
    private readonly asyncLists = false,
    private readonly delivery?: IncrementalDelivery<Context>,
    basePath?: ResponsePath,
    baseBoundary?: ResponsePath,
    private stage?: StageCollector,
    origin?: PathLink,
  ) {
    if (
      plan.bindings ||
      plan.delivery ||
      plan.operation.variables.some(({ type }) => type.kind !== Kind.NonNullType)
    ) {
      const resolve = this.resolveRecord;
      this.resolveRecord = work => this.resolveScopedRecord(work, resolve);
    }
    this.context = options.context as Context;
    this.ownsArguments = (options as ExecutionIntegrationOptions<Context>)[ownedArguments] === true;
    this.maxFieldErrors =
      delivery?.maxFieldErrors ??
      (options as ExecutionIntegrationOptions<Context>).maxFieldErrors ??
      Infinity;
    this.returnedErrors =
      development || (options as ExecutionIntegrationOptions<Context>)[returnedErrors] === true;
    const data: Data = { ...emptyResponse, __proto__: null };
    this.result = { data };
    this.expansion = delivery ? delivery.expansion : expansionBudget(options, plan);
    this.paths = new StagePaths(basePath, baseBoundary, origin);
    let listDepth = origin ? origin.listDepth : 0;
    if (basePath) for (const key of basePath) if (typeof key === 'number') listDepth++;
    this.rootPosition = createPosition(undefined, 'data', false, this.result, 'data', listDepth);
  }

  run(source: unknown, mode = DispatchMode.Ordinary): PromiseOrValue<ExecutionResult> {
    this.mode = mode;
    const root = { position: this.rootPosition, source, data: this.result.data! };
    if (this.plan.operation.operation === 'mutation') {
      try {
        const fields = !this.delivery && this.coercion.rootFields;
        this.serial = {
          fields: fields || this.fieldsFor(this.plan.root, this.plan.rootType),
          target: root,
          index: 0,
        };
      } catch (error) {
        if (!(error instanceof FragmentArgumentError)) throw error;
        this.failCollection(root.position, error);
      }
      return this.start();
    }
    return this.start(root);
  }

  runRootValue(
    field: FieldPlan,
    value: unknown,
    plain?: PlainFieldResolver<unknown, Arguments, Context>,
  ): PromiseOrValue<ExecutionResult> {
    const target = { position: this.rootPosition, source: undefined, data: this.result.data! };
    if (this.cancellation) this.watchCancellation(this.cancellation);
    this.checkDepthDeadline();
    if (this.cancellation && !plain && isFieldFailure(value) && !this.deadlineMisses) {
      this.fail(this.fieldPosition(field, target), field, failureCause(value));
    } else if (this.rootPosition.dead) quiet(value);
    else if (this.deadlineMisses) {
      this.missDeadline([this.fieldPosition(field, target)]);
      quiet(value);
    } else if (this.cancellation && plain) {
      // NOTE(@kitten): Resume at the ordinary row checks before inspecting a returned thenable.
      this.resolveRows(field, [target], EMPTY_VALUES, plain, undefined, undefined, [0, value]);
    } else {
      const position = this.fieldPosition(field, target);
      try {
        if (pending(value)) this.settleField(value, position, field, EMPTY_VALUES);
        else this.complete(field.definition.type, position, value, field, EMPTY_VALUES, true, true);
      } catch (cause) {
        this.fail(position, field, cause);
      }
    }
    return this.finishStart();
  }

  runSubscriptionEvent(source: unknown, fields: CollectedFields): PromiseOrValue<ExecutionResult> {
    if (this.delivery) this.delivery.requestFields().fields = fields;
    else this.fields = fields;
    return this.run(source);
  }

  runScope(
    source: unknown,
    scope: SelectionScope,
    type: ObjectType,
  ): PromiseOrValue<ExecutionResult> {
    this.enqueueRecords(scope, type, {
      position: this.rootPosition,
      source,
      data: this.result.data!,
    });
    return this.start();
  }

  // @ref LLP 0010#overlapping-fragments
  runOverlap(
    { fields, failure, coordinate }: OverlapGroup,
    targets: readonly OverlapTarget[],
    root: Position,
  ): PromiseOrValue<ExecutionResult> {
    const copies = new Map([[root, this.rootPosition]]);
    const copy = (origin: Position): Position => {
      const missing: Position[] = [];
      let copied: Position | undefined;
      for (let position = origin; !copied; position = position.parent!) {
        copied = copies.get(position);
        if (!copied) missing.push(position);
      }

      for (let index = missing.length - 1; index >= 0; index--) {
        const position = missing[index];
        copied = createPosition(copied, position.key, true, releasedTarget);
        copies.set(position, copied);
      }
      return copied;
    };
    const records = targets.map(({ position: origin, source, data, fragments }) => {
      const position = copy(origin);
      if (fragments) (this.fragments ??= new Map()).set(position, fragments);
      return { position, source, data };
    });
    this.checkDepthDeadline();
    if (failure) {
      for (const { position } of records) {
        if (this.deadlineMisses) this.deadlineMisses.add(position);
        else this.failCollection(position, failure, coordinate);
      }
    }
    for (const field of fields) this.resolveField(field, records);
    return this.start();
  }

  private deferOverlap(
    overlap: OverlapSelection,
    type: ObjectType,
    records: readonly Target[],
  ): Target[] | undefined {
    let overflow: Target[] | undefined;
    for (const record of records) {
      if (!this.keeps(record.position)) continue;

      const visible = this.visibleFragments(record.position);
      const fragments = this.delivery!.deferOverlap(
        overlap,
        type,
        record,
        visible,
        this,
        this.stage!,
      );
      if (fragments === false) (overflow ??= []).push(record);
      else if (fragments !== visible) this.fragments!.set(record.position, fragments);
    }
    return overflow;
  }

  private visibleFragments(position: Position): FragmentScope | undefined {
    const known = (this.fragments ??= new Map());
    let found: Position | undefined = position;
    while (found && !known.has(found)) found = found.parent;
    const visible = found && known.get(found);
    for (let passed: Position | undefined = position; passed !== found; passed = passed!.parent) {
      known.set(passed!, visible);
    }

    return visible;
  }

  private dropDeadParts(): void {
    if (!this.stage?.parts || (!this.errors && !this.deadlineMisses)) return;
    const known = new Map<Position, boolean>();
    for (const parts of this.stage.parts.values()) {
      for (const part of parts) {
        const { targets } = part;
        let live = 0;
        for (const target of targets) {
          if (isKnownAlive(target.position, known)) targets[live++] = target;
        }
        targets.length = live;
        if (!live) part.unclaim();
      }
    }
  }

  runItem(
    field: FieldPlan,
    type: TypeRef,
    args: Arguments,
    index: number,
    source: unknown,
  ): PromiseOrValue<ExecutionResult> {
    const data = this.result.data!;
    const item = createPosition(
      this.rootPosition,
      index,
      type.kind === Kind.NonNullType,
      data,
      'item',
    );
    this.checkDepthDeadline();
    this.complete(type, item, source, field, args, false);
    return this.start();
  }

  runItems(
    field: FieldPlan,
    type: TypeRef,
    args: Arguments,
    startIndex: number,
    sources: readonly unknown[],
  ): PromiseOrValue<{
    readonly items: unknown[];
    readonly positions: readonly Position[];
    readonly result: ExecutionResult;
  }> {
    const required = type.kind === Kind.NonNullType;
    this.paths.itemBoundary = required;
    const items = new Array<unknown>(sources.length);
    const positions = new Array<Position>(sources.length);
    if (required) this.itemPositions = positions;
    this.checkDepthDeadline();
    for (let i = 0; i < sources.length; i++) {
      const item = createPosition(this.rootPosition, startIndex + i, false, items, i);
      positions[i] = item;
      this.complete(type, item, sources[i], field, args, false);
      if (required && item.dead) {
        for (let j = i + 1; j < sources.length; j++) quiet(sources[j]);
        items.length = i + 1;
        positions.length = i + 1;
        break;
      }
    }

    const result = this.start();
    return pending(result)
      ? Promise.resolve(result).then(settled => ({ items, positions, result: settled }))
      : { items, positions, result };
  }

  private initialDrain(root?: Target): ExecutionResult | undefined {
    if (root) {
      this.checkDepthDeadline();
      const field = this.delivery ? undefined : rootFieldSchedule(this.plan);
      if (field) {
        this.resolveField(field, [root], true);
      } else {
        const fields =
          this.delivery || this.plan.operation.operation !== 'query'
            ? undefined
            : this.coercion.rootFields;
        const records = [root];
        if (fields) {
          for (const planned of fields) this.resolveField(planned, records, true);
        } else {
          this.resolveRecord(createWork(0, this.plan.root, this.plan.rootType, records, undefined));
        }
      }
      if (this.lazyQueue?.pending) this.drainLoaders();
    }
    return this.drain();
  }

  // @ref LLP 0009#discarded-resolver-values
  private watchCancellation(source: AbortSource): void {
    const abort = this.abort.bind(this);
    const deadline = this.deadline;
    if (
      !this.delivery &&
      typeof deadline === 'object' &&
      deadline.observeExecution(source, abort)
    ) {
      return;
    }
    if (source instanceof AbortSignal) this.cancellation = AbortSignal.any([source]);
    onAbort(this.cancellation, (this.abortListener = abort));
  }

  private start(root?: Target): PromiseOrValue<ExecutionResult> {
    if (this.cancellation) this.watchCancellation(this.cancellation);
    return this.finishStart(root);
  }

  private finishStart(root?: Target): PromiseOrValue<ExecutionResult> {
    try {
      const result = this.initialDrain(root);
      if (result) return result;
    } catch (cause) {
      this.abort();
      throw cause;
    }
    return new Promise((resolve, reject) => {
      this.completion = { resolve, reject };
      let deadline = this.deadline;
      if (typeof deadline === 'number') {
        this.deadline = deadline = new ExecutionDeadline(this.options.signal, deadline);
        if (!this.delivery) {
          deadline.watchTimeout(this.abortListener ?? this.abort.bind(this));
          return;
        }
      }
      if (this.cancellation && !this.abortListener) return;
      if (deadline?.signal.aborted) this.abort();
      else if (deadline) {
        deadline.signal.addEventListener('abort', (this.abortListener ??= this.abort.bind(this)), {
          once: true,
        });
        deadline.watch();
      }
    });
  }

  cancelStage(): void {
    abortStageHolder(this.views);
    abortStageHolder(this.stage?.signalHolder);
    this.abortWork(true);
  }

  private abort(): void {
    this.abortWork(false);
  }

  private abortWork(pruned: boolean): void {
    if (this.finished) return;
    if (isAlive(this.rootPosition)) {
      const deadline = this.deadline;
      const signal = this.cancellation;
      const reason = signal?.aborted
        ? signal.reason
        : typeof deadline === 'object'
          ? deadline.activeSignal?.reason
          : undefined;
      if (!pruned && reason === deadlineExceeded) {
        this.missDeadline();
        this.requestDrain();
        return;
      }
      (this.errors ??= []).push({
        message: 'Execution was aborted.',
        cause: reason,
        [aborted]: true,
      });
      this.cancelled = true;
      this.rootPosition.dead = true;
      write(this.rootPosition, null);
      if (!this.delivery) this.views?.deliverySignal?.abort(reason);
      this.cancelDeadWork(this.rootPosition);
    }
    if (this.completion) this.requestDrain();
  }

  private reserve(field: FieldPlan, count: number, nested: number): boolean {
    const error = this.expansion!.reserve(field, count, nested);
    if (!error) return true;
    this.tripLimit(error);
    return false;
  }

  private reserveFields(field: FieldPlan, records: readonly Target[]): boolean {
    const minimum = isList(field.definition.type) ? 1 : 2;
    let count = records.length;
    let nested = 0;
    for (const record of records) {
      if (this.errors && !isAlive(record.position)) count--;
      else if (record.position.listDepth >= minimum) nested++;
    }
    return this.reserve(field, count, nested);
  }

  private tripLimit(error: ResponseError): void {
    if (this.limitError) return;
    this.limitError = error;
    this.errors = [error];
    this.rootPosition.dead = true;
    write(this.rootPosition, null);
    this.waves = undefined;
    this.waveCount = 0;
    this.minDepth = shallowQueueLimit;
    this.maxDepth = -1;
    this.overflowQueue = undefined;
    this.lastEnqueued = undefined;
    if (this.lazyQueue) this.lazyQueue.pending = undefined;
    if (!this.delivery) this.views?.deliverySignal?.abort();
    this.cancelDeadWork(this.rootPosition);
    this.delivery?.onLimit(error);
    if (this.completion) this.requestDrain();
  }

  private recordFieldError(): boolean {
    if (this.limitError) return false;
    if (this.maxFieldErrors === Infinity) return true;
    const ok = this.delivery
      ? this.delivery.recordFieldError()
      : ++this.fieldErrorCount <= this.maxFieldErrors;
    if (!ok) this.tripLimit(fieldErrorLimitError);
    return ok;
  }

  private missDeadline(positions: readonly Position[] = []): void {
    let misses = this.deadlineMisses;
    if (!misses) {
      this.deadlineMisses = misses = new Set();
      let expiredCursors: Set<Pending> | undefined;
      let abandonedOwners: Position[] | undefined;
      if (this.active) {
        for (const ticket of this.active) {
          if (!('remaining' in ticket) && ticket.cursor && isAlive(ticket.positions[0])) {
            const position = ticket.positions[0];
            position.dead = true;
            (expiredCursors ??= new Set()).add(ticket);
            (this.expiredCursors ??= new Set()).add(position);
          }
        }

        for (const ticket of this.active) {
          if (!('remaining' in ticket) && expiredCursors?.has(ticket)) {
            misses.add(ticket.positions[0]);
            continue;
          }
          for (const position of ticket.positions) {
            if (position && isAlive(position)) misses.add(position);
          }
          if ('remaining' in ticket) ticket.positions.length = 0;
          // NOTE(@kitten): Keep cursors until null propagation, since return() can abort the request.
          else if (ticket.cursor) continue;
          else if (ticket.cursorOwner) {
            (abandonedOwners ??= []).push(ticket.cursorOwner);
            releaseTicketOwner(ticket, false);
          }
          this.active.delete(ticket);
        }
      }
      this.pendingIndex = undefined;
      if (this.lazyQueue?.pending) {
        for (const requests of this.lazyQueue.pending.sources.values()) {
          for (const entry of requests) if (isAlive(entry.position)) misses.add(entry.position);
        }
        this.lazyQueue.pending = undefined;
      }
      for (const position of positions) if (isAlive(position)) misses.add(position);
      const signals = this.views?.signals;
      const scopes = signals ? [...signals] : undefined;
      signals?.clear();
      if (!this.delivery) this.views?.deliverySignal?.abort(deadlineExceeded);
      if (scopes) {
        for (let i = 0; i < scopes.length; i++) scopes[i].controller.abort(deadlineExceeded);
      }
      if (abandonedOwners) {
        for (let i = 0; i < abandonedOwners.length; i++) {
          finishCursorOwner(abandonedOwners[i], deadlineExceeded);
        }
      }
      const deadline = this.deadline;
      if (typeof deadline === 'object') deadline.expire();
      return;
    }
    for (const position of positions) if (isAlive(position)) misses.add(position);
  }

  private checkDepthDeadline(): void {
    if (this.deadline !== undefined && !this.deadlineMisses && deadlinePassed(this.deadline)) {
      this.missDeadline();
    }
  }

  private expireList(position: Position, value?: unknown): void {
    if (isAlive(position)) {
      position.dead = true;
      this.missDeadline();
      this.deadlineMisses!.add(position);
      this.nullPosition(position);
    }
    quiet(value);
  }

  private listExpired(position: Position, value?: unknown): boolean {
    if (!this.deadlineMisses && !deadlinePassed(this.deadline)) return false;
    this.expireList(position, value);
    return true;
  }

  private requestDrain(): void {
    if (this.scheduled || this.finished) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const completion = this.completion;
      if (!completion) return;
      try {
        const result = this.drain();
        if (result) completion.resolve(result);
      } catch (cause) {
        this.abort();
        completion.reject(cause);
      }
    });
  }

  private drain(): ExecutionResult | undefined {
    if (this.ready) this.drainCursor();
    while (
      this.waveCount ||
      this.overflowQueue?.depths.length ||
      this.lazyQueue?.pending ||
      this.canAdvanceMutation()
    ) {
      let wave: Wave | undefined;
      let depth = -1;
      if (this.waveCount) {
        const waves = this.waves!;
        let d = this.minDepth;
        while (d <= this.maxDepth && waves[d] === undefined) d++;
        depth = d;
        wave = waves[d]!;
        waves[d] = undefined;
        this.waveCount--;
        this.minDepth = this.waveCount ? d + 1 : shallowQueueLimit;
        if (!this.waveCount) this.maxDepth = -1;
      } else if (this.overflowQueue?.depths.length) {
        const overflow = this.overflowQueue;
        depth = popDepth(overflow.depths);
        wave = overflow.waves.get(depth)!;
        overflow.waves.delete(depth);
      }
      if (wave !== undefined) {
        this.checkDepthDeadline();
        if (this.lastEnqueued?.depth === depth) this.lastEnqueued = undefined;
        if (Array.isArray(wave)) {
          for (let i = 0; i < wave.length; i++) this.resolveRecord(wave[i]);
        } else if (wave instanceof Map) {
          for (const types of wave.values()) {
            for (const record of types.values()) this.resolveRecord(record);
          }
        } else {
          this.resolveRecord(wave);
        }
      }
      if (this.lazyQueue?.pending) this.drainLoaders();
      if (
        !this.waveCount &&
        !this.overflowQueue?.depths.length &&
        !this.lazyQueue?.pending &&
        this.canAdvanceMutation()
      ) {
        this.checkDepthDeadline();
        const serial = this.serial!;
        const next = serial.fields[serial.index++];
        this.resolveField(next, [serial.target]);
      }
    }

    if (this.hasPendingWork()) return undefined;

    const deadline = this.deadline;
    if (!this.limitError) {
      if (this.deadlineMisses?.size) {
        const errors = (this.errors ??= []);
        for (const position of this.deadlineMisses) {
          errors.push(fieldTimeout(this.responsePath(position)));
        }

        for (const position of this.deadlineMisses) {
          if (
            isAlive(position) ||
            (this.expiredCursors?.has(position) && (!position.parent || isAlive(position.parent)))
          ) {
            this.nullPosition(position);
          }
        }
      } else if ((this.deadlineMisses || deadlinePassed(deadline)) && !this.cancelled) {
        (this.errors ??= []).push(deadlineError);
      }
    }
    this.dropDeadParts();
    this.stage = undefined;
    this.fragments = undefined;
    if (this.claims) this.delivery!.dropClaims(this.claims);
    this.claims = undefined;
    this.finished = true;
    if (this.abortListener) {
      this.cancellation?.removeEventListener('abort', this.abortListener);
      if (typeof deadline === 'object') {
        deadline.activeSignal?.removeEventListener('abort', this.abortListener);
      }
    }
    if (!this.delivery) {
      if (typeof deadline === 'object') deadline.stop();
      this.views?.deliverySignal?.abort(this.cancellation?.reason);
    }
    if (this.views) {
      this.views.finished = true;
      this.views.signals?.clear();
      this.views.fields = this.views.indexedTypes = this.views.indexedFields = undefined;
    }
    const data = this.result.data;
    this.result.data = null;
    if (this.limitError) return { data: null, errors: [this.limitError] };
    return this.errors ? { data, errors: this.errors.map(formatExecutionError) } : { data };
  }

  private hasPendingWork(): boolean {
    return !this.deadlineMisses && !!this.active?.size;
  }

  private canAdvanceMutation(): boolean {
    return (
      this.serial !== undefined &&
      isAlive(this.rootPosition) &&
      !this.hasPendingWork() &&
      this.serial.index < this.serial.fields.length
    );
  }

  private insertIntoWave(
    wave: Wave,
    depth: number,
    scope: SelectionScope,
    type: ObjectType,
    target: Target | Target[],
  ): Wave {
    if (Array.isArray(wave)) {
      let afterScope = wave.length;
      for (let i = 0; i < wave.length; i++) {
        const entry = wave[i];
        if (entry.scope !== scope) continue;
        if (entry.type === type) {
          appendRecords(flushWorkBatch(entry), target);
          this.lastEnqueued = entry;
          return wave;
        }
        afterScope = i + 1;
      }

      const entry = createWork(depth, scope, type, recordsOf(target), undefined);
      this.lastEnqueued = entry;
      if (wave.length < smallWaveLimit) {
        if (afterScope === wave.length) wave.push(entry);
        else wave.splice(afterScope, 0, entry);
        return wave;
      }
      const indexed = new Map<SelectionScope, Map<ObjectType, Work>>();
      for (let i = 0; i < wave.length; i++) {
        const item = wave[i];
        let concrete = indexed.get(item.scope);
        if (!concrete) indexed.set(item.scope, (concrete = new Map()));
        concrete.set(item.type, item);
      }

      let concrete = indexed.get(scope);
      if (!concrete) indexed.set(scope, (concrete = new Map()));
      concrete.set(type, entry);
      return indexed;
    }
    if (!(wave instanceof Map)) {
      if (wave.scope === scope && wave.type === type) {
        appendRecords(flushWorkBatch(wave), target);
        this.lastEnqueued = wave;
        return wave;
      }
      const entry = createWork(depth, scope, type, recordsOf(target), undefined);
      this.lastEnqueued = entry;
      return [wave, entry];
    }
    let concrete = wave.get(scope);
    if (!concrete) wave.set(scope, (concrete = new Map()));
    let entry = concrete.get(type);
    if (!entry) concrete.set(type, (entry = createWork(depth, scope, type, [], undefined)));
    this.lastEnqueued = entry;
    appendRecords(flushWorkBatch(entry), target);
    return wave;
  }

  private queueRecords(
    scope: SelectionScope,
    type: ObjectType,
    target: Target | Target[],
  ): Target[] {
    const depth = (Array.isArray(target) ? target[0] : target).position.depth;
    const last = this.lastEnqueued;
    if (last && last.depth === depth && last.scope === scope && last.type === type) {
      appendRecords(flushWorkBatch(last), target);
      return last.records;
    }
    if (depth < shallowQueueLimit) {
      const waves = (this.waves ??= []);
      const wave = waves[depth];
      if (!wave) {
        const entry = createWork(depth, scope, type, recordsOf(target), undefined);
        waves[depth] = entry;
        this.waveCount++;
        if (depth < this.minDepth) this.minDepth = depth;
        if (depth > this.maxDepth) this.maxDepth = depth;
        this.lastEnqueued = entry;
        return entry.records;
      }
      const updated = this.insertIntoWave(wave, depth, scope, type, target);
      if (updated !== wave) waves[depth] = updated;
      return this.lastEnqueued!.records;
    }
    const overflow = (this.overflowQueue ??= { waves: new Map(), depths: [] });
    const wave = overflow.waves.get(depth);
    if (!wave) {
      const entry = createWork(depth, scope, type, recordsOf(target), undefined);
      overflow.waves.set(depth, entry);
      pushDepth(overflow.depths, depth);
      this.lastEnqueued = entry;
      return entry.records;
    }
    const updated = this.insertIntoWave(wave, depth, scope, type, target);
    if (updated !== wave) overflow.waves.set(depth, updated);
    return this.lastEnqueued!.records;
  }

  private queueBatch(scope: SelectionScope, type: ObjectType, batch: ColumnBatch): void {
    const depth = batch.depth;
    if (depth < shallowQueueLimit) {
      const waves = (this.waves ??= []);
      if (!waves[depth]) {
        const entry = createWork(depth, scope, type, emptyTargets, undefined, batch);
        waves[depth] = entry;
        this.waveCount++;
        if (depth < this.minDepth) this.minDepth = depth;
        if (depth > this.maxDepth) this.maxDepth = depth;
        this.lastEnqueued = entry;
        return;
      }
    } else {
      const overflow = (this.overflowQueue ??= { waves: new Map(), depths: [] });
      if (!overflow.waves.has(depth)) {
        const entry = createWork(depth, scope, type, emptyTargets, undefined, batch);
        overflow.waves.set(depth, entry);
        pushDepth(overflow.depths, depth);
        this.lastEnqueued = entry;
        return;
      }
    }
    this.enqueueRecords(scope, type, materializeBatch(batch));
  }

  private collectionStopped(pollClock = true): CollectionStop {
    if (this.rootPosition.dead || this.cancellation?.aborted || this.limitError) return 'abort';
    if (this.deadlineMisses) return 'timeout';
    if (pollClock && this.deadline !== undefined && deadlinePassed(this.deadline)) {
      this.missDeadline();
      return 'timeout';
    }
    return undefined;
  }

  private fieldsFor(scope: SelectionScope, type: ObjectType): readonly FieldPlan[] {
    if (this.mode !== DispatchMode.Ordinary && scope instanceof RecipeScope) {
      const fields = scope.fields(type);
      if (fields) return fields;
    }
    const cache = this.delivery
      ? this.delivery.requestFields()
      : (this.views?.collection ?? this.views ?? this);
    const stopped =
      this.plan.delivery || this.plan.hasFragmentArguments
        ? (pollClock?: boolean) => this.collectionStopped(pollClock)
        : undefined;
    return cachedFields(cache, this.plan, this.variables, scope, type, undefined, stopped);
  }

  private resolveScopedRecord(work: Work, resolve: (work: Work) => void): void {
    try {
      resolve.call(this, work);
    } catch (error) {
      if (!(error instanceof FragmentArgumentError)) throw error;
      for (const record of flushWorkBatch(work)) {
        this.failCollection(record.position, error, work.scope.coordinate);
      }
    }
  }

  private resolveOverlap(
    { records, scope, type }: Work,
    overlap: OverlapSelection,
    fields: readonly FieldPlan[],
    stopped: (pollClock?: boolean) => CollectionStop,
  ): void {
    const overflow = this.stageOverlap(overlap, type, fields, records);
    if (overflow) this.inlineOverlap(scope, type, overlap, overflow, stopped);
  }

  private stageOverlap(
    overlap: OverlapSelection | undefined,
    type: ObjectType,
    fields: readonly FieldPlan[],
    records: readonly Target[],
  ): readonly Target[] | undefined {
    const overflow = overlap && this.deferOverlap(overlap, type, records);
    let staged = records;
    if (overflow) {
      const inline = new Set(overflow);
      staged = records.filter(record => !inline.has(record));
    }
    if (staged.length) for (const field of fields) this.resolveField(field, staged);
    return overflow;
  }

  private inlineOverlap(
    scope: SelectionScope,
    type: ObjectType,
    overlap: OverlapSelection,
    records: readonly Target[],
    stopped: (pollClock?: boolean) => CollectionStop,
  ): void {
    const delivery = this.delivery!;
    const inlined = new Map<string, { hosts: FragmentHosts; records: Target[] }>();
    const known: KnownHosts = new Map();
    for (const record of records) {
      const hosts = delivery.hostsOf(overlap, this.visibleFragments(record.position), known);
      const key = Array.from(hosts.values(), host => host?.depth).join();
      const same = inlined.get(key);
      if (same) same.records.push(record);
      else inlined.set(key, { hosts, records: [record] });
    }

    for (const [key, { hosts, records }] of inlined) {
      if (this.rootPosition.dead || this.cancellation?.aborted) return;

      let inline: IncrementalSelection;
      try {
        inline = delivery.collectInline(scope, type, overlap, hosts, key, stopped);
      } catch (error) {
        if (!(error instanceof FragmentArgumentError)) throw error;
        for (const record of records) {
          this.failCollection(record.position, error, scope.coordinate);
        }
        continue;
      }
      if (this.rootPosition.dead || this.cancellation?.aborted) return;

      const overflow = this.stageOverlap(inline.overlap, type, inline.fields, records);
      if (overflow) this.inlineOverlap(scope, type, overlap, overflow, stopped);
    }
  }

  private hasLiveRows(work: Work): boolean {
    if (this.rootPosition.dead || this.cancellation?.aborted) return false;
    if (work.batch) {
      for (let i = 0; i < work.batch.datas.length; i++) {
        if (isBatchAlive(work.batch, i)) return true;
      }
      return false;
    }
    for (let i = 0; i < work.records.length; i++) {
      if (isAlive(work.records[i].position)) return true;
    }
    return false;
  }

  private resolveRecord(work: Work): void {
    if (
      (this.errors !== undefined || this.deadlineMisses !== undefined) &&
      !this.hasLiveRows(work)
    ) {
      return;
    }
    if (this.mode !== DispatchMode.Ordinary && work.scope instanceof RecipeScope) {
      const fields = work.scope.fields(work.type);
      if (fields) return this.resolvePreparedColumns(work, fields);
    }
    if (this.delivery?.partition && !this.deadlineMisses && deadlinePassed(this.deadline)) {
      this.missDeadline();
    }
    if (this.delivery?.partition && !this.deadlineMisses) {
      const stopped = (pollClock?: boolean) => this.collectionStopped(pollClock);
      const { fields, deferred, overlap } = this.delivery.collect(
        work.scope,
        work.type,
        !this.paths.base && !this.paths.origin,
        stopped,
      );
      if (this.rootPosition.dead || this.cancellation?.aborted) return;
      if (deferred.length === 0 && !overlap && work.batch) {
        const batch = work.batch;
        for (const field of fields) this.resolveBatchField(field, batch);
        return;
      }
      const records = flushWorkBatch(work);
      if (overlap) {
        this.resolveOverlap(work, overlap, fields, stopped);
        return;
      }
      if (this.stage?.boundaryFailed) {
        for (const field of fields) this.resolveField(field, records);
        return;
      }
      if (this.delivery.boundedPending) {
        let inlined:
          | { readonly selection: (typeof deferred)[number]; readonly records: Target[] }[]
          | undefined;
        for (const selection of deferred) {
          let overflow: Target[] | undefined;
          for (const record of records) {
            if (!isAlive(record.position)) continue;
            if (!this.delivery.reservePending()) {
              (overflow ??= []).push(record);
              continue;
            }
            this.delivery.defer(
              selection,
              work.type,
              record.source,
              record.position,
              this.responsePath(record.position),
              this.boundaryPath(record.position),
              this.stage!,
            );
          }
          if (overflow) (inlined ??= []).push({ selection, records: overflow });
        }

        for (const field of fields) this.resolveField(field, records);
        if (inlined) {
          for (const { selection, records: overflow } of inlined) {
            if (
              this.rootPosition.dead ||
              this.cancellation?.aborted ||
              this.stage?.boundaryFailed
            ) {
              return;
            }
            if (!overflow.some(record => isAlive(record.position))) continue;

            let overflowFields: readonly FieldPlan[];
            try {
              overflowFields = collectFields(
                this.plan,
                selection.scope,
                work.type,
                this.variables,
                false,
                undefined,
                true,
                undefined,
                false,
                false,
                undefined,
                stopped,
              );
            } catch (error) {
              if (!(error instanceof FragmentArgumentError)) throw error;
              for (const record of overflow) {
                this.failCollection(
                  record.position,
                  error,
                  selection.scope.coordinate ?? work.scope.coordinate,
                );
              }
              continue;
            }
            if (
              this.rootPosition.dead ||
              this.cancellation?.aborted ||
              this.stage?.boundaryFailed
            ) {
              return;
            }
            for (const field of overflowFields) {
              if (
                this.rootPosition.dead ||
                this.cancellation?.aborted ||
                this.stage?.boundaryFailed
              ) {
                return;
              }
              this.resolveField(field, overflow);
            }
          }
        }
        return;
      }
      for (const selection of deferred) {
        for (const record of records) {
          if (!isAlive(record.position)) continue;
          this.delivery.defer(
            selection,
            work.type,
            record.source,
            record.position,
            this.responsePath(record.position),
            this.boundaryPath(record.position),
            this.stage!,
          );
        }
      }

      for (const field of fields) this.resolveField(field, records);
      return;
    }
    if (work.batch) {
      const batch = work.batch;
      for (const field of this.fieldsFor(work.scope, work.type)) {
        this.resolveBatchField(field, batch);
      }
      return;
    }
    const root = work.records.length === 1 && work.records[0].position === this.rootPosition;
    for (const field of this.fieldsFor(work.scope, work.type)) {
      this.resolveField(field, work.records, root);
    }
  }

  private keeps(position: Position): boolean {
    return (!this.errors && !this.deadlineMisses) || isAlive(position);
  }

  private responsePath(position: Position): ResponsePath {
    return this.paths.of(position);
  }

  private boundaryPath(position: Position): ResponsePath {
    return this.paths.boundaryOf(position);
  }

  private resolverState(): ResolverState {
    if (this.views) return this.views;

    const stageTracked = this.stage !== undefined && this.stage !== this.delivery;
    const views: ResolverState = {
      plan: this.plan,
      scopes: this.plan.bindings?.scopes,
      collection: this.delivery?.requestFields(),
      fields: this.fields,
      indexedTypes: this.indexedTypes,
      indexedFields: this.indexedFields,
      variables: this.variables,
      basePath: this.paths.base,
      deliverySignal:
        this.delivery?.stageCancellation ??
        (this.asyncLists ? new StreamCancellation() : undefined),
      stageTracked,
      stageSignal: undefined,
    };
    const { origin } = this.paths;
    if (origin) Object.defineProperty(views, 'basePath', { get: () => linkedPath(origin) });
    if (stageTracked && this.stage) this.stage.signalHolder = views;
    return (this.views = views);
  }

  private releaseSignals(owned: readonly SignalScope[]): void {
    if (this.itemPositions) return;
    for (const scope of owned) this.views!.signals!.delete(scope);
  }

  private batchField(
    plan: FieldPlan,
    args: Arguments,
    positions: readonly Position[],
    owned: SignalScope[],
  ): ResolverField {
    const state = this.resolverState();
    let batch: AbortSignal | undefined;
    let perPosition: Map<number, AbortSignal> | undefined;
    return new IndexedResolverView(
      plan,
      args,
      state,
      (index = 0) => {
        const position = positions[index];
        if (!position) throw new RangeError('Invalid resolver batch index.');
        return fullPath(position, state.basePath);
      },
      index => {
        if (index === -1) {
          if (!batch) {
            const prevLen = owned.length;
            batch = signalFor(positions, owned, state, undefined, true);
            if (owned.length > prevLen) {
              const scope = owned[prevLen];
              scope.owner = state;
              for (let i = 0; i < positions.length; i++) {
                if ((positions[i].flags & PositionFlag.CursorMask) >= PositionFlag.CursorOpen) {
                  scope.hasCursors = true;
                  break;
                }
              }

              if (!sharedAlive(scope) && hasCancelledPosition(scope)) {
                state.signals?.cancel(scope);
              } else {
                for (let i = 0; i < positions.length; i++) positions[i].sharedSignal = scope;
              }
            }
          }
          return batch;
        }

        const position = positions[index];
        if (!position) throw new RangeError('Invalid resolver batch index.');

        const signals = (perPosition ??= new Map());
        let signal = signals.get(index);
        if (!signal) {
          const prevLen = owned.length;
          signals.set(index, (signal = signalFor([position], owned, state, position)));
          if (owned.length > prevLen) (position.ownedSignals ??= []).push(owned[prevLen]);
        }
        return signal;
      },
      positions.length === 1 ? 0 : -1,
    );
  }

  private resolveField(field: FieldPlan, records: readonly Target[], singleDispatch = false): void {
    if (
      this.errors !== undefined &&
      (this.rootPosition.dead || !records.some(record => isAlive(record.position)))
    ) {
      return;
    }

    const deadline = this.deadline;
    if (this.deadlineMisses) {
      this.missDeadline(records.map(record => this.fieldPosition(field, record)));
      return;
    }

    if (this.expansion && !this.reserveFields(field, records)) return;

    let args: ReturnType<Coercion['arguments']> = emptyArguments;
    if (field.definition.arguments.length !== 0) {
      if (singleDispatch) args = this.coercion.arguments(field);
      else {
        const cache = this.delivery
          ? (this.delivery.argumentsCache ??= new Map())
          : (this.argumentsCache ??= new Map());
        const cached = cache.get(field);
        if (cached) args = cached;
        else cache.set(field, (args = this.coercion.arguments(field)));
      }
      if (deadlinePassed(deadline)) {
        this.missDeadline(records.map(record => this.fieldPosition(field, record)));
        return;
      }
    }
    if (!args.ok) {
      for (const record of records) {
        if (this.rootPosition.dead) break;
        if (isAlive(record.position)) {
          this.failRecord(this.fieldPosition(field, record), field, args.error);
        }
      }
      return;
    }

    const coordinates = field.coordinate;
    const batch = coordinates && lookup(this.options.batchResolvers, coordinates);
    if (batch) this.resolveBatch(batch, field, records, args.value);
    else {
      this.resolvePerObject(
        field,
        records,
        args.value,
        coordinates ? lookup(this.options.resolvers, coordinates) : undefined,
      );
    }
  }

  private resolvePreparedColumns(work: Work, fields: readonly FieldPlan[]): void {
    if (work.batch) {
      const batch = work.batch;
      for (let i = 0; i < fields.length; i++) this.resolveBatchField(fields[i], batch);
      return;
    }
    const { records } = work;
    const root = records.length === 1 && records[0].position === this.rootPosition;
    const options = this.options;
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const step = (field as FieldPlan & { [dispatchStep]?: true | Leaf })[dispatchStep];
      const concreteRoot =
        !step &&
        root &&
        field.coordinate !== undefined &&
        field.namedReturnType?.kind === Kind.ObjectType &&
        !field.parentType.name.startsWith('__');
      if ((!step && !concreteRoot) || this.errors !== undefined || this.deadlineMisses) {
        this.resolveField(field, records, root);
        continue;
      }
      if (this.expansion && !this.reserveFields(field, records)) return;

      let args = EMPTY_VALUES;
      if (concreteRoot && field.definition.arguments.length) {
        const result = this.coercion.arguments(field);
        if (deadlinePassed(this.deadline)) {
          this.missDeadline([this.fieldPosition(field, records[0])]);
          continue;
        }
        if (!result.ok) {
          if (isAlive(records[0].position)) {
            this.failRecord(this.fieldPosition(field, records[0]), field, result.error);
          }
          continue;
        }
        args = result.value;
      }
      const coordinate = field.coordinate!;
      const batch = lookup(options.batchResolvers, coordinate);
      if (batch) {
        this.resolveBatch(batch, field, records, args);
        continue;
      }
      const resolve = lookup(options.resolvers, coordinate);
      if (!step || step === true) {
        const plain = !resolve ? lookup(options.plainResolvers, coordinate) : undefined;
        this.resolveRows(field, records, args, plain, resolve);
        continue;
      }
      if (resolve) {
        this.resolvePerObject(field, records, args, resolve);
        continue;
      }
      const plain = lookup(options.plainResolvers, coordinate);
      const prefix = this.completeScalarPrefix(field, records, step, plain, EMPTY_VALUES);
      if (prefix) this.resolveRows(field, records, args, plain, undefined, step, prefix);
    }
  }

  private resolveBatch(
    batch: BatchResolver<Context>,
    field: FieldPlan,
    records: readonly Target[],
    args: Arguments,
  ): void {
    const positions: Position[] = [];
    const parents: unknown[] = [];
    for (const record of records) {
      if (!isAlive(record.position)) continue;
      positions.push(this.fieldPosition(field, record));
      parents.push(record.source);
    }

    if (!positions.length) return;

    const { type } = field.definition;
    const unread =
      this.asyncLists && isList(type)
        ? (value: unknown) => this.closeUnread(value, type)
        : undefined;
    const signals: SignalScope[] = [];
    const access = this.batchField(field, this.argumentsFor(field, args), positions, signals);
    try {
      this.settle(
        batch(access, parents, this.context),
        positions,
        values => {
          if (!Array.isArray(values) || values.length !== positions.length) {
            if (signals.length) this.releaseSignals(signals);
            quiet(values, 2);
            const cause = new TypeError('A batch resolver must return one result per parent.');
            for (const position of positions) {
              if (this.rootPosition.dead) break;
              this.fail(position, field, cause);
            }
            return;
          }
          if (!signals.length) {
            for (let i = 0; i < positions.length; i++) {
              const position = positions[i];
              try {
                if (isAlive(position)) {
                  this.complete(field.definition.type, position, values[i], field, access.args);
                } else this.closeUnread(quietEntry(values, i), type);
              } catch (cause) {
                this.fail(position, field, cause);
              }
            }
            return;
          }
          let shared: SignalScope | undefined;
          for (let i = 0; i < signals.length; i++) {
            const scope = signals[i];
            if (!scope.anchor) shared = scope;
          }

          let pendingPositions: Position[] | undefined;
          let pendingIndices: Map<Position, number> | undefined;
          const releaseShared = (settled: Position) => {
            const scopes = this.views?.signals;
            if (!shared || !pendingPositions || !scopes?.has(shared)) return;

            const idx = pendingIndices
              ? pendingIndices.get(settled)
              : pendingPositions.indexOf(settled);
            if (idx !== undefined && idx >= 0) {
              const lastIndex = pendingPositions.length - 1;
              const last = pendingPositions.pop()!;
              pendingIndices?.delete(settled);
              if (idx < lastIndex) {
                pendingPositions[idx] = last;
                pendingIndices?.set(last, idx);
                if (shared.live === lastIndex) shared.live = idx;
              } else if (shared.live === idx) {
                shared.live = 0;
              }
            }
            if (!pendingPositions.length) {
              if (!shared.hasCursors) {
                if (!this.itemPositions) scopes.delete(shared);
              } else if (!sharedAlive(shared)) {
                if (hasCancelledPosition(shared)) scopes.cancel(shared);
                else if (!this.itemPositions) scopes.delete(shared);
              }
            } else if (shared.hasCursors ? !sharedAlive(shared) : !someAlive(shared)) {
              scopes.cancel(shared);
            }
          };
          for (let i = 0; i < positions.length; i++) {
            const position = positions[i];
            try {
              if (!isAlive(position)) {
                if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
                this.closeUnread(quietEntry(values, i), type);
                continue;
              }
              if (this.deadlineMisses) {
                this.missDeadline([position]);
                this.closeUnread(quietEntry(values, i), type);
                continue;
              }
              const entry = values[i];
              if (pending(entry)) {
                const trackShared =
                  shared !== undefined && !this.rootPosition.dead && isAlive(position);
                this.settlePending(
                  entry,
                  [position],
                  resolved => {
                    if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
                    try {
                      this.complete(field.definition.type, position, resolved, field, access.args);
                    } finally {
                      if (trackShared) releaseShared(position);
                    }
                  },
                  cause => {
                    if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
                    if (trackShared) releaseShared(position);
                    this.fail(position, field, cause);
                  },
                  1,
                  undefined,
                  trackShared ? () => releaseShared(position) : undefined,
                  undefined,
                  unread,
                );
                if (trackShared && !this.rootPosition.dead && isAlive(position)) {
                  (pendingPositions ??= []).push(position);
                }
                continue;
              }
              if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
              this.complete(field.definition.type, position, entry, field, access.args, true, true);
            } catch (cause) {
              if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
              this.fail(position, field, cause);
            }
          }

          if (shared) {
            if (!pendingPositions?.length) {
              if (!shared.hasCursors) {
                if (!this.itemPositions) this.views!.signals!.delete(shared);
              } else if (!sharedAlive(shared)) {
                if (hasCancelledPosition(shared)) {
                  if (this.views?.signals?.has(shared)) this.views.signals.cancel(shared);
                } else if (!this.itemPositions) {
                  this.views!.signals!.delete(shared);
                }
              }
            } else {
              shared.positions = pendingPositions;
              shared.live = 0;
              if (shared.hasCursors ? !sharedAlive(shared) : !someAlive(shared)) {
                if (this.views?.signals?.has(shared)) this.views.signals.cancel(shared);
              } else if (pendingPositions.length > 32) {
                pendingIndices = new Map();
                for (let i = 0; i < pendingPositions.length; i++) {
                  pendingIndices.set(pendingPositions[i], i);
                }
              }
            }
          }
        },
        cause => {
          if (signals.length) this.releaseSignals(signals);
          for (const position of positions) {
            if (this.rootPosition.dead) break;
            this.fail(position, field, cause);
          }
        },
        2,
        unread && (values => this.closeUnreadEntries(values, type)),
      );
    } catch (cause) {
      if (deadlinePassed(this.deadline)) {
        this.missDeadline(positions);
        return;
      }
      if (signals.length) this.releaseSignals(signals);
      for (const position of positions) {
        if (this.rootPosition.dead) break;
        this.fail(position, field, cause);
      }
    }
  }

  private dispatchSingle(fields: readonly FieldPlan[], record: Target): void {
    for (let i = 0; i < fields.length;) {
      const field = fields[i++];
      const step = (field as FieldPlan & { [dispatchStep]?: true | Leaf })[dispatchStep];
      if (!step) {
        this.resolveField(field, [record]);
        continue;
      }
      if (this.errors !== undefined && !isAlive(record.position)) continue;
      if (this.expansion && !this.reserveFields(field, [record])) continue;

      if (this.deadlineMisses) {
        this.missDeadline([this.fieldPosition(field, record)]);
        continue;
      }
      const coordinates = field.coordinate!;
      const batch = lookup(this.options.batchResolvers, coordinates);
      if (batch) {
        this.resolveBatch(batch, field, [record], EMPTY_VALUES);
        continue;
      }

      const resolve = lookup(this.options.resolvers, coordinates);
      const plain = !resolve && lookup(this.options.plainResolvers, coordinates);
      const parent = record.source;
      const key = field.responseKey;
      const required = !field.nullable;
      let position: Position | undefined;
      let child: Target;
      try {
        let value: unknown;
        if (plain) value = plain(parent, this.argumentsFor(field, EMPTY_VALUES), this.context);
        else if (resolve) {
          position = createPosition(record.position, key, required, record.data);
          const args = this.argumentsFor(field, EMPTY_VALUES);
          const view = this.resolverFieldAt(field, args, position);
          value = resolve(parent, args, this.context, view);
        } else {
          const property = readFieldProperty(parent, field.name);
          if (typeof property === 'function') {
            position = createPosition(record.position, key, required, record.data);
            const args = this.argumentsFor(field, EMPTY_VALUES);
            const view = this.resolverFieldAt(field, args, position);
            const adapter = (this.options as ExecutionIntegrationOptions<Context>)[defaultMethod];
            value = adapter
              ? adapter(property, parent, args, this.context, view)
              : property.call(parent, args, this.context, view);
          } else value = property;
        }
        if (this.rootPosition.dead) {
          quiet(value);
          continue;
        }
        const scalar =
          step !== true &&
          value != null &&
          typeof value !== 'object' &&
          typeof value !== 'function';
        if (scalar) {
          if (position?.ownedSignals) this.releaseSignals(position.ownedSignals);
          const builtin = primitive(step);
          value = builtin ? builtin(value) : this.coercion.leafCoercer(step)(value);
        }
        if (this.deadlineMisses) {
          this.missDeadline([
            position ?? createPosition(record.position, key, required, record.data),
          ]);
          quiet(value);
          continue;
        }
        if (scalar || (value == null && !required)) {
          if (!scalar && position?.ownedSignals) this.releaseSignals(position.ownedSignals);
          record.data[key] = value ?? null;
          continue;
        }
        const deferred = pending(value);
        if (
          step === true &&
          value != null &&
          !deferred &&
          !hasObjectLoader(this.options.objectLoaders, field.namedReturnType) &&
          !isFieldFailure(value) &&
          !isLazy(value) &&
          !(this.returnedErrors && value instanceof Error)
        ) {
          if (position?.ownedSignals) this.releaseSignals(position.ownedSignals);
          if (this.errors !== undefined && !isAlive(record.position)) continue;
          position ??= createPosition(record.position, key, required, record.data);
          const data: Data = { ...emptyResponse, __proto__: null };
          record.data[key] = data;
          if (!field.children) continue;
          child = { position, source: value, data };
        } else {
          position ??= createPosition(record.position, key, required, record.data);
          if (deferred) {
            write(position, null);
            this.settleField(value as PromiseLike<unknown>, position, field, EMPTY_VALUES);
          } else {
            if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
            this.complete(field.definition.type, position, value, field, EMPTY_VALUES, true, true);
          }
          continue;
        }
      } catch (cause) {
        position ??= createPosition(record.position, key, required, record.data);
        if (this.deadlineMisses) {
          this.missDeadline([position]);
          continue;
        }
        if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
        this.fail(position, field, cause);
        continue;
      }
      const scope = field.children;
      const type = field.namedReturnType as ObjectType;
      if (i === fields.length && this.canContinueDirectly() && scope instanceof RecipeScope) {
        const next = scope.fields(type);
        if (next) {
          if (this.rootPosition.dead) return;
          this.checkDepthDeadline();
          record = child;
          fields = next;
          i = 0;
          continue;
        }
      }
      this.enqueueRecords(scope, type, child);
    }
  }

  private fieldPosition(field: FieldPlan, record: Target): Position {
    const key = field.responseKey;
    record.data[key] = null;
    return createPosition(record.position, key, !field.nullable, record.data);
  }

  // @ref LLP 0009#field-plans
  private argumentsFor(field: FieldPlan, args: Arguments): Arguments {
    if (!this.ownsArguments) return args;

    const { definition, node } = field;
    if (!definition.arguments.length) return createValueMap();
    if (this.ownedField !== field) {
      const compiled = (this.owned ??= new Map());
      let copy = compiled.get(field);
      if (!copy) {
        copy = compileOwnedArguments(
          this.plan.schema,
          definition.arguments,
          node.arguments,
          (this.options as ExecutionIntegrationOptions<Context>).scalars,
        );
        compiled.set(field, copy);
      }
      this.ownedField = field;
      this.ownedCopy = copy;
    }
    return this.ownedCopy!(args, scopedVariables(this.plan, field, this.variables));
  }

  private resolverFieldAt(plan: FieldPlan, args: Arguments, position: Position): ResolverField {
    return new LazyPositionResolverView(plan, args, this.resolverState(), position);
  }

  private resolveBatchField(field: FieldPlan, batch: ColumnBatch): void {
    const datas = batch.datas;
    const length = datas.length;
    if (this.errors !== undefined) {
      if (this.rootPosition.dead) return;
      let alive = false;
      for (let i = 0; i < length; i++) {
        if (isBatchAlive(batch, i)) {
          alive = true;
          break;
        }
      }
      if (!alive) return;
    }
    if (this.expansion) {
      let count = length;
      if (this.errors) for (let i = 0; i < length; i++) if (!isBatchAlive(batch, i)) count--;
      const nested = batch.listDepth > 1 || isList(field.definition.type);
      if (!this.reserve(field, count, nested ? count : 0)) return;
    }
    const deadline = this.deadline;
    if (this.deadlineMisses) {
      const positions: Position[] = [];
      for (let i = 0; i < length; i++) {
        if (!isBatchAlive(batch, i)) continue;
        datas[i][field.responseKey] = null;
        positions.push(
          createPosition(batchPosition(batch, i), field.responseKey, !field.nullable, datas[i]),
        );
      }
      if (positions.length) this.missDeadline(positions);
      return;
    }

    let args: ReturnType<Coercion['arguments']> = emptyArguments;
    if (field.definition.arguments.length !== 0) {
      const cache = this.delivery
        ? (this.delivery.argumentsCache ??= new Map())
        : (this.argumentsCache ??= new Map());
      const cached = cache.get(field);
      if (cached) args = cached;
      else cache.set(field, (args = this.coercion.arguments(field)));
      if (deadlinePassed(deadline)) {
        const positions: Position[] = [];
        for (let i = 0; i < length; i++) {
          if (!isBatchAlive(batch, i)) continue;
          datas[i][field.responseKey] = null;
          positions.push(
            createPosition(batchPosition(batch, i), field.responseKey, !field.nullable, datas[i]),
          );
        }
        if (positions.length) this.missDeadline(positions);
        return;
      }
    }
    if (!args.ok) {
      for (let i = 0; i < length; i++) {
        if (this.rootPosition.dead) break;
        if (isBatchAlive(batch, i)) {
          datas[i][field.responseKey] = null;
          this.failRecord(
            createPosition(batchPosition(batch, i), field.responseKey, !field.nullable, datas[i]),
            field,
            args.error,
          );
        }
      }
      return;
    }

    const coordinates = field.coordinate;
    if (coordinates === undefined && field.name === '__typename') {
      const key = field.responseKey;
      const typeName = field.parentType.name;
      for (let i = 0; i < length; i++) {
        if (this.errors !== undefined && !isBatchAlive(batch, i)) continue;
        datas[i][key] = typeName;
      }
      return;
    }

    const batchResolver = coordinates && lookup(this.options.batchResolvers, coordinates);
    if (batchResolver) {
      this.resolveBatch(batchResolver, field, materializeBatch(batch), args.value);
      return;
    }

    const resolve = coordinates ? lookup(this.options.resolvers, coordinates) : undefined;
    const direct =
      resolve && coordinates
        ? lookup(
            (this.options as ExecutionIntegrationOptions<Context>)[directResolver],
            coordinates,
          )
        : undefined;
    const plain =
      !resolve && coordinates ? lookup(this.options.plainResolvers, coordinates) : undefined;
    const useProperty = coordinates !== undefined && !field.parentType.name.startsWith('__');
    const type = field.definition.type;
    const namedType = field.namedReturnType;
    const isNamed = (type.kind === Kind.NonNullType ? type.type : type).kind === Kind.NamedType;
    const leaf =
      isNamed && (namedType?.kind === Kind.ScalarType || namedType?.kind === Kind.EnumType)
        ? namedType
        : undefined;

    let prefetched: ScalarResume | undefined;
    if (leaf && (!resolve || (useProperty && length > 1))) {
      prefetched = direct
        ? this.completeDirectScalarBatch(field, batch, leaf, direct)
        : resolve
          ? this.completeRichScalarBatch(field, batch, leaf, args.value, resolve)
          : this.completePlainScalarBatch(field, batch, leaf, plain, args.value, useProperty);
      if (!prefetched) return;
    } else if (
      isNamed &&
      namedType?.kind === Kind.ObjectType &&
      field.children &&
      useProperty &&
      !hasObjectLoader(this.options.objectLoaders, namedType)
    ) {
      prefetched = direct
        ? this.completeDirectObjectBatch(field, batch, namedType, direct)
        : this.completeObjectPrefixBatch(field, batch, namedType, plain, args.value, resolve);
      if (!prefetched) return;
    }

    this.resolveRows(
      field,
      materializeBatch(batch),
      args.value,
      plain,
      resolve,
      leaf,
      prefetched,
      useProperty,
    );
  }

  private completeDirectScalarBatch(
    field: FieldPlan,
    batch: ColumnBatch,
    leaf: Leaf,
    binder: DirectColumnBinder<Context>,
  ): ScalarResume | undefined {
    const builtin = primitive(leaf);
    const coerce: LeafCoercer = builtin ?? this.coercion.leafCoercer(leaf);
    const key = field.responseKey;
    const required = !field.nullable;
    const state = this.resolverState();
    const sources = batch.sources;
    const datas = batch.datas;
    const length = datas.length;
    const access = new DirectColumnAccess(field, batch, state);
    const invoke = binder(this.context, access);
    for (let i = 0; i < length; i++) {
      if (this.errors !== undefined && !isBatchAlive(batch, i)) continue;
      if (this.deadlineMisses) return [i, undefined];
      const data = datas[i];
      access.begin(i);
      try {
        const value = invoke(sources[i], i);
        access.activeIndex = -1;
        if (this.rootPosition.dead) {
          quiet(value);
          return;
        }
        const pos = access.activePosition;
        const owned = pos?.ownedSignals;
        if (value == null ? required : typeof value === 'object' || typeof value === 'function') {
          return [i, value, pos];
        }
        if (owned) this.releaseSignals(owned);
        if (this.deadlineMisses) return [i, value, pos];

        const output = value == null ? null : coerce(value);
        if (this.deadlineMisses) return [i, value, pos];
        data[key] = output;
      } catch (cause) {
        access.activeIndex = -1;
        const failed =
          access.activePosition ?? createPosition(batchPosition(batch, i), key, required, data);
        if (this.deadlineMisses) {
          return [i, fieldFailure(cause), failed];
        }
        if (failed.ownedSignals) this.releaseSignals(failed.ownedSignals);
        this.fail(failed, field, cause);
        if (this.rootPosition.dead) return;
      }
    }
  }

  private completePlainScalarBatch(
    field: FieldPlan,
    batch: ColumnBatch,
    leaf: Leaf,
    resolve: PlainFieldResolver<unknown, Arguments, Context> | undefined,
    args: Arguments,
    useProperty: boolean,
  ): ScalarResume | undefined {
    const builtin = primitive(leaf);
    let coerce: LeafCoercer | undefined = builtin;
    const key = field.responseKey;
    const name = field.name;
    const required = !field.nullable;
    const sources = batch.sources;
    const datas = batch.datas;
    const length = datas.length;
    let i = 0;
    if (!resolve && useProperty && builtin === canonicalIntResult && !this.errors) {
      for (; i < length; i++) {
        const source = sources[i];
        try {
          const value = readFieldProperty(source, name);
          if (this.rootPosition.dead) {
            quiet(value);
            return;
          }
          if (value == null ? required : typeof value === 'object' || typeof value === 'function') {
            return [i, value, undefined];
          }

          const output = value == null ? null : canonicalIntResult(value);
          if (this.deadlineMisses) return [i, value, undefined];
          datas[i][key] = output;
        } catch (cause) {
          const failed = createPosition(batchPosition(batch, i), key, required, datas[i]);
          if (this.deadlineMisses) return [i, fieldFailure(cause), failed];
          this.fail(failed, field, cause);
          if (this.rootPosition.dead) return;
          i++;
          break;
        }
      }
    }
    const context = this.context;
    for (; i < length; i++) {
      if (this.errors !== undefined && !isBatchAlive(batch, i)) continue;
      if (this.deadlineMisses) return [i, undefined];
      const source = sources[i];
      const data = datas[i];
      try {
        const value = resolve
          ? resolve(source, this.argumentsFor(field, args), context)
          : useProperty
            ? readFieldProperty(source, name)
            : this.metaField(field, source, args);
        if (this.rootPosition.dead) {
          quiet(value);
          return;
        }
        if (value == null ? required : typeof value === 'object' || typeof value === 'function') {
          return [i, value, undefined];
        }
        if (this.deadlineMisses) return [i, value, undefined];

        const output =
          value == null
            ? null
            : builtin === canonicalStringResult
              ? canonicalStringResult(value)
              : builtin === canonicalIDResult
                ? canonicalIDResult(value)
                : (coerce ??= this.coercion.leafCoercer(leaf))(value);
        if (this.deadlineMisses) return [i, value, undefined];
        data[key] = output;
      } catch (cause) {
        const failed = createPosition(batchPosition(batch, i), key, required, data);
        if (this.deadlineMisses) {
          return [i, fieldFailure(cause), failed];
        }
        this.fail(failed, field, cause);
        if (this.rootPosition.dead) return;
      }
    }
  }

  private completeRichScalarBatch(
    field: FieldPlan,
    batch: ColumnBatch,
    leaf: Leaf,
    args: Arguments,
    rich: FieldResolver<unknown, Arguments, Context>,
  ): ScalarResume | undefined {
    const builtin = primitive(leaf);
    let coerce: LeafCoercer | undefined = builtin;
    const key = field.responseKey;
    const required = !field.nullable;
    const state = this.resolverState();
    const sources = batch.sources;
    const datas = batch.datas;
    const length = datas.length;
    const context = this.context;
    for (let i = 0; i < length; i++) {
      if (this.errors !== undefined && !isBatchAlive(batch, i)) continue;
      if (this.deadlineMisses) return [i, undefined];

      const data = datas[i];
      const given = this.argumentsFor(field, args);
      const view = new LazyPositionResolverView(field, given, state, batch, i);
      try {
        const value = rich(sources[i], given, context, view);
        if (this.rootPosition.dead) {
          quiet(value);
          return;
        }
        const owned = viewPosition(view, false)?.ownedSignals;
        if (value == null ? required : typeof value === 'object' || typeof value === 'function') {
          return [i, value, viewPosition(view, true)];
        }
        if (owned) this.releaseSignals(owned);
        if (this.deadlineMisses) {
          return [i, value, viewPosition(view, true)];
        }

        const output = value == null ? null : (coerce ??= this.coercion.leafCoercer(leaf))(value);
        if (this.deadlineMisses) {
          return [i, value, viewPosition(view, true)];
        }
        data[key] = output;
      } catch (cause) {
        const failed = viewPosition(view, true)!;
        if (this.deadlineMisses) {
          return [i, fieldFailure(cause), failed];
        }
        if (failed.ownedSignals) this.releaseSignals(failed.ownedSignals);
        this.fail(failed, field, cause);
        if (this.rootPosition.dead) return;
      }
    }
  }

  private enqueueChildBatch(
    field: FieldPlan,
    batch: ColumnBatch,
    objectType: ObjectType,
    indices: number[] | undefined,
    childSources: unknown[],
    childDatas: Data[],
    count: number,
  ): void {
    if (!count) return;
    childSources.length = count;
    childDatas.length = count;
    this.enqueueBatch(
      field.children!,
      objectType,
      createColumnBatch(
        batch,
        field.responseKey,
        !field.nullable,
        batch.datas,
        childSources,
        childDatas,
        indices,
      ),
    );
  }

  private completeDirectObjectBatch(
    field: FieldPlan,
    batch: ColumnBatch,
    objectType: ObjectType,
    binder: DirectColumnBinder<Context>,
  ): ScalarResume | undefined {
    const key = field.responseKey;
    const required = !field.nullable;
    const returnedErrors = this.returnedErrors;
    const state = this.resolverState();
    const sources = batch.sources;
    const datas = batch.datas;
    const length = datas.length;
    const wide = wideResponse(field.children, objectType);
    const childSources = new Array<unknown>(length);
    const childDatas = new Array<Data>(length);
    let indices: number[] | undefined;
    let count = 0;
    const access = new DirectColumnAccess(field, batch, state);
    const invoke = binder(this.context, access);
    for (let i = 0; i < length; i++) {
      if (this.errors !== undefined && !isBatchAlive(batch, i)) {
        indices ??= initBatchIndices(count);
        continue;
      }
      if (this.deadlineMisses) {
        this.enqueueChildBatch(field, batch, objectType, indices, childSources, childDatas, count);
        return [i, undefined];
      }
      const data = datas[i];
      access.begin(i);
      try {
        const value = invoke(sources[i], i);
        access.activeIndex = -1;
        if (this.rootPosition.dead) {
          quiet(value);
          return;
        }
        const pos = access.activePosition;
        const owned = pos?.ownedSignals;
        if (this.deadlineMisses) {
          this.enqueueChildBatch(
            field,
            batch,
            objectType,
            indices,
            childSources,
            childDatas,
            count,
          );
          return [i, value, pos];
        }
        if (value == null) {
          if (required) {
            this.enqueueChildBatch(
              field,
              batch,
              objectType,
              indices,
              childSources,
              childDatas,
              count,
            );
            return [i, value, pos];
          }
          if (owned) this.releaseSignals(owned);
          data[key] = null;
          indices ??= initBatchIndices(count);
          continue;
        }
        if (
          typeof value !== 'object' ||
          isFieldFailure(value) ||
          isLazy(value) ||
          pending(value) ||
          (returnedErrors && value instanceof Error)
        ) {
          this.enqueueChildBatch(
            field,
            batch,
            objectType,
            indices,
            childSources,
            childDatas,
            count,
          );
          return [i, value, pos];
        }
        if (owned) this.releaseSignals(owned);
        const childData = responseRecord(wide);
        data[key] = childData;
        childSources[count] = value;
        childDatas[count] = childData;
        if (indices) indices.push(i);
        count++;
      } catch (cause) {
        access.activeIndex = -1;
        const failed =
          access.activePosition ?? createPosition(batchPosition(batch, i), key, required, data);
        if (this.deadlineMisses) {
          this.enqueueChildBatch(
            field,
            batch,
            objectType,
            indices,
            childSources,
            childDatas,
            count,
          );
          return [i, fieldFailure(cause), failed];
        }
        if (failed.ownedSignals) this.releaseSignals(failed.ownedSignals);
        this.fail(failed, field, cause);
        if (this.rootPosition.dead) return;
        indices ??= initBatchIndices(count);
      }
    }

    this.enqueueChildBatch(field, batch, objectType, indices, childSources, childDatas, count);
  }

  private completeObjectPrefixBatch(
    field: FieldPlan,
    batch: ColumnBatch,
    objectType: ObjectType,
    resolve: PlainFieldResolver<unknown, Arguments, Context> | undefined,
    args: Arguments,
    rich?: FieldResolver<unknown, Arguments, Context>,
  ): ScalarResume | undefined {
    const key = field.responseKey;
    const name = field.name;
    const required = !field.nullable;
    const returnedErrors = this.returnedErrors;
    const state = rich ? this.resolverState() : undefined;
    const sources = batch.sources;
    const datas = batch.datas;
    const length = datas.length;
    const context = this.context;
    const wide = wideResponse(field.children, objectType);
    const childSources = new Array<unknown>(length);
    const childDatas = new Array<Data>(length);
    let indices: number[] | undefined;
    let count = 0;
    for (let i = 0; i < length; i++) {
      if (this.errors !== undefined && !isBatchAlive(batch, i)) {
        indices ??= initBatchIndices(count);
        continue;
      }
      if (this.deadlineMisses) {
        this.enqueueChildBatch(field, batch, objectType, indices, childSources, childDatas, count);
        return [i, undefined];
      }
      const source = sources[i];
      const data = datas[i];
      let view: LazyPositionResolverView | undefined;
      try {
        let value: unknown;
        if (rich) {
          const given = this.argumentsFor(field, args);
          view = new LazyPositionResolverView(field, given, state!, batch, i);
          value = rich(source, given, context, view);
        } else if (resolve) value = resolve(source, this.argumentsFor(field, args), context);
        else value = readFieldProperty(source, name);
        if (this.rootPosition.dead) {
          quiet(value);
          return;
        }
        const owned = view && viewPosition(view, false)?.ownedSignals;
        if (this.deadlineMisses) {
          this.enqueueChildBatch(
            field,
            batch,
            objectType,
            indices,
            childSources,
            childDatas,
            count,
          );
          return [i, value, view && viewPosition(view, true)];
        }
        if (value == null) {
          if (required) {
            this.enqueueChildBatch(
              field,
              batch,
              objectType,
              indices,
              childSources,
              childDatas,
              count,
            );
            return [i, value, view && viewPosition(view, true)];
          }
          if (owned) this.releaseSignals(owned);
          data[key] = null;
          indices ??= initBatchIndices(count);
          continue;
        }
        if (
          typeof value !== 'object' ||
          isFieldFailure(value) ||
          isLazy(value) ||
          pending(value) ||
          (returnedErrors && value instanceof Error)
        ) {
          this.enqueueChildBatch(
            field,
            batch,
            objectType,
            indices,
            childSources,
            childDatas,
            count,
          );
          return [i, value, view && viewPosition(view, true)];
        }
        if (owned) this.releaseSignals(owned);
        const childData = responseRecord(wide);
        data[key] = childData;
        childSources[count] = value;
        childDatas[count] = childData;
        if (indices) indices.push(i);
        count++;
      } catch (cause) {
        const failed = view
          ? viewPosition(view, true)!
          : createPosition(batchPosition(batch, i), key, required, data);
        if (this.deadlineMisses) {
          this.enqueueChildBatch(
            field,
            batch,
            objectType,
            indices,
            childSources,
            childDatas,
            count,
          );
          return [i, fieldFailure(cause), failed];
        }
        if (failed.ownedSignals) this.releaseSignals(failed.ownedSignals);
        this.fail(failed, field, cause);
        if (this.rootPosition.dead) return;
        indices ??= initBatchIndices(count);
      }
    }

    this.enqueueChildBatch(field, batch, objectType, indices, childSources, childDatas, count);
  }

  private completeScalarPrefix(
    field: FieldPlan,
    records: readonly Target[],
    leaf: Leaf,
    resolve: PlainFieldResolver<unknown, Arguments, Context> | undefined,
    args: Arguments,
    rich?: FieldResolver<unknown, Arguments, Context>,
    useProperty = true,
  ): ScalarResume | undefined {
    const builtin = primitive(leaf);
    let coerce: LeafCoercer | undefined = builtin;
    const key = field.responseKey;
    const required = !field.nullable;
    const state = rich && this.resolverState();
    for (let i = 0; i < records.length; i++) {
      const { position, source, data } = records[i];
      if (this.errors !== undefined && !isAlive(position)) continue;
      if (this.deadlineMisses) return [i, undefined];
      let view: LazyPositionResolverView | undefined;
      try {
        let value: unknown;
        if (rich) {
          const given = this.argumentsFor(field, args);
          view = new LazyPositionResolverView(field, given, state!, position, data);
          value = rich(source, given, this.context, view);
        } else if (resolve) value = resolve(source, this.argumentsFor(field, args), this.context);
        else {
          value = useProperty
            ? readFieldProperty(source, field.name)
            : this.metaField(field, source, args);
        }
        if (this.rootPosition.dead) {
          quiet(value);
          return;
        }
        const owned = view && viewPosition(view, false)?.ownedSignals;
        if (value == null ? required : typeof value === 'object' || typeof value === 'function') {
          return [i, value, view && viewPosition(view, true)];
        }
        if (owned) this.releaseSignals(owned);
        if (this.deadlineMisses) {
          return [i, value, view && viewPosition(view, true)];
        }

        const output = value == null ? null : (coerce ??= this.coercion.leafCoercer(leaf))(value);
        if (this.deadlineMisses) {
          return [i, value, view && viewPosition(view, true)];
        }
        data[key] = output;
      } catch (cause) {
        const failed = view
          ? viewPosition(view, true)!
          : createPosition(position, key, required, data);
        if (this.deadlineMisses) {
          return [i, fieldFailure(cause), failed];
        }
        if (failed.ownedSignals) this.releaseSignals(failed.ownedSignals);
        this.fail(failed, field, cause);
        if (this.rootPosition.dead) return;
      }
    }
  }

  private resolvePerObject(
    field: FieldPlan,
    records: readonly Target[],
    valueArgs: Arguments,
    resolve: FieldResolver<unknown, Arguments, Context> | undefined,
  ): void {
    const coordinates = field.coordinate;
    if (coordinates === undefined && field.name === '__typename') {
      for (const record of records) {
        if (this.errors && !isAlive(record.position)) continue;
        record.data[field.responseKey] = field.parentType.name;
      }
      return;
    }
    const plain =
      !resolve && coordinates ? lookup(this.options.plainResolvers, coordinates) : undefined;
    const useProperty = coordinates !== undefined && !field.parentType.name.startsWith('__');
    const type = field.definition.type;
    const namedType = field.namedReturnType;
    const leaf =
      (type.kind === Kind.NonNullType ? type.type : type).kind === Kind.NamedType &&
      (namedType?.kind === Kind.ScalarType || namedType?.kind === Kind.EnumType)
        ? namedType
        : undefined;
    let prefetched: ScalarResume | undefined;
    if (leaf && (!resolve || (useProperty && records.length > 1))) {
      prefetched = this.completeScalarPrefix(
        field,
        records,
        leaf,
        plain,
        valueArgs,
        resolve,
        useProperty,
      );
      if (!prefetched) return;
    }
    this.resolveRows(field, records, valueArgs, plain, resolve, leaf, prefetched, useProperty);
  }

  private resolveRows(
    field: FieldPlan,
    records: readonly Target[],
    valueArgs: Arguments,
    plain: PlainFieldResolver<unknown, Arguments, Context> | undefined,
    resolve: FieldResolver<unknown, Arguments, Context> | undefined,
    leaf?: Leaf,
    prefetched?: ScalarResume,
    useProperty = true,
  ): void {
    const responseKey = field.responseKey;
    const required = !field.nullable;
    const builtin = leaf && primitive(leaf);
    let coerce: LeafCoercer | undefined = builtin;
    let pendingCount = 0;
    let column: PendingColumn | undefined;
    for (let index = prefetched?.[0] ?? 0; index < records.length; index++) {
      const record = records[index];
      if (this.errors !== undefined && !isAlive(record.position)) {
        if (prefetched?.[0] === index) quiet(prefetched[1]);
        if (this.rootPosition.dead) return;
        continue;
      }
      const first = prefetched?.[0] === index;
      const position =
        (first && prefetched[2]) ||
        createPosition(record.position, responseKey, required, record.data);
      if (this.deadlineMisses) {
        this.missDeadline([position]);
        if (first) quiet(prefetched[1]);
        continue;
      }

      const parent = record.source;
      try {
        let value: unknown;
        if (first && (plain || resolve || !useProperty)) {
          value = prefetched[1];
        } else if (plain) {
          value = plain(parent, this.argumentsFor(field, valueArgs), this.context);
        } else if (resolve) {
          const args = this.argumentsFor(field, valueArgs);
          value = resolve(parent, args, this.context, this.resolverFieldAt(field, args, position));
        } else if (!useProperty) {
          value = this.metaField(field, parent, valueArgs);
        } else {
          const property = first ? prefetched[1] : readFieldProperty(parent, field.name);
          if (typeof property === 'function') {
            const args = this.argumentsFor(field, valueArgs);
            const view = this.resolverFieldAt(field, args, position);
            const adapter = (this.options as ExecutionIntegrationOptions<Context>)[defaultMethod];
            value = adapter
              ? adapter(property, parent, args, this.context, view)
              : property.call(parent, args, this.context, view);
          } else {
            value = property;
          }
        }
        if (this.rootPosition.dead) {
          quiet(value);
          this.closeUnread(value, field.definition.type);
          return;
        }
        if (this.deadlineMisses) {
          this.missDeadline([position]);
          quiet(value);
          this.closeUnread(value, field.definition.type);
          continue;
        }
        if (!pending(value)) {
          if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
          // @ref LLP 0009#executor
          if (column?.prefix) column = undefined;
          if (!leaf || value == null) {
            this.complete(field.definition.type, position, value, field, valueArgs, true, true);
            continue;
          }
          if (typeof value === 'object' || typeof value === 'function') {
            if (!this.canComplete(position, value)) continue;
            if (
              this.completeSpecial(
                field.definition.type,
                position,
                value,
                field,
                valueArgs,
                true,
                true,
              )
            ) {
              continue;
            }
            if (!this.canComplete(position, value)) continue;
          }
          const output = (coerce ??= this.coercion.leafCoercer(leaf))(value);
          if (this.deadlineMisses) this.missDeadline([position]);
          else write(position, output);
          continue;
        }
        write(position, null);
        if (
          records.length >= pendingColumnMinRows &&
          !this.rootPosition.dead &&
          !this.scannedPending &&
          !this.pendingIndex &&
          !column?.tickets &&
          ++pendingCount >= 2
        ) {
          if (!column || pendingCount === pendingColumnTail) {
            column = { positions: [], remaining: 0, prefix: pendingCount < pendingColumnTail };
          }
          this.settleColumn(value, column, position, field, valueArgs);
          continue;
        }
        this.settleField(value, position, field, valueArgs);
      } catch (cause) {
        if (this.deadlineMisses) {
          this.missDeadline([position]);
          continue;
        }
        if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
        this.fail(position, field, cause);
        if (this.rootPosition.dead) return;
      }
    }
  }

  private metaField(field: FieldPlan, source: unknown, args: Arguments): unknown {
    if (field.name === '__schema') return introspectSchema(this.plan.schema);
    if (field.name === '__type') return introspectType(this.plan.schema, args.name as string);
    return isIntrospection(source)
      ? source.read(field.name, args.includeDeprecated === true)
      : undefined;
  }

  private returnedErrorCause(value: Error): Error {
    if ((this.options as ExecutionIntegrationOptions<Context>)[returnedErrors] === true) {
      return value;
    }
    return markSafeError(
      new TypeError('A resolver returned an Error. Throw it or return fieldFailure(error).'),
    );
  }

  private completeSpecial(
    type: TypeRef,
    position: Position,
    value: unknown,
    field: FieldPlan,
    args: Arguments,
    fieldValue: boolean,
    synchronous: boolean,
  ): boolean {
    if (isFieldFailure(value)) {
      this.fail(position, field, failureCause(value));
      return true;
    }
    if (isLazy<Context>(value)) {
      this.completeLazy(type, position, value, field, args, fieldValue);
      return true;
    }
    if (!synchronous && pending(value)) {
      this.completePending(type, position, value, field, args, fieldValue);
      return true;
    }
    if (this.returnedErrors && value instanceof Error) {
      this.fail(position, field, this.returnedErrorCause(value));
      return true;
    }
    return false;
  }

  // @ref LLP 0009#discarded-resolver-values
  private closeUnread(value: unknown, type: TypeRef): void {
    if (!this.asyncLists || value === null || typeof value !== 'object') return;
    const list = type.kind === Kind.NonNullType ? type.type : type;
    if (list.kind !== Kind.ListType) return;
    try {
      if (value instanceof Promise) {
        void Promise.prototype.then.call(
          value,
          resolved => this.closeUnread(resolved, type),
          () => undefined,
        );
      } else if (isSourceStream(value)) {
        closeIterator(value[Symbol.asyncIterator](), this.delivery?.onCleanup);
      } else if (isList(list.type)) this.closeUnreadEntries(value, list.type);
    } catch {}
  }

  private closeUnreadEntries(values: unknown, type: TypeRef): void {
    if (!this.asyncLists || !Array.isArray(values)) return;
    const length = Math.min(values.length, maxUnreadEntries);
    for (let i = 0; i < length; i++) this.closeUnread(quietEntry(values, i, -1), type);
  }

  private canComplete(position: Position, value: unknown): boolean {
    if (this.errors !== undefined && !isAlive(position)) {
      quiet(value);
      return false;
    }
    if (this.deadlineMisses) {
      this.missDeadline([position]);
      quiet(value);
      return false;
    }
    return true;
  }

  private complete(
    type: TypeRef,
    position: Position,
    value: unknown,
    field: FieldPlan,
    args: Arguments,
    fieldValue = true,
    synchronous = false,
  ): void {
    if (!this.canComplete(position, value)) return this.closeUnread(value, type);
    try {
      if (this.completeSpecial(type, position, value, field, args, fieldValue, synchronous)) return;
      if (value == null) {
        if (
          position.required ||
          (this.paths.itemBoundary && position.parent === this.rootPosition)
        ) {
          this.failNull(position, field);
        } else {
          write(position, null);
          if (fieldValue) markNonCursor(position);
        }
        return;
      }
      if (type.kind === Kind.NonNullType) type = type.type;
      if (type.kind === Kind.ListType) {
        if (
          this.asyncLists &&
          this.completeCursor(type.type, position, value, field, args, fieldValue)
        ) {
          return;
        }
        if (fieldValue) markNonCursor(position);

        const iterator =
          typeof value === 'object' && Symbol.iterator in value && value[Symbol.iterator];
        if (this.errors !== undefined && !isAlive(position)) {
          quiet(value);
          return;
        }
        if (this.deadlineMisses) {
          this.expireList(position, value);
          return;
        }
        if (typeof iterator !== 'function') {
          throw new TypeError('A list field must return an iterable.');
        }

        const itemType = type.type;
        const required = itemType.kind === Kind.NonNullType;
        const named =
          (required ? itemType.type : itemType).kind === Kind.NamedType
            ? field.namedReturnType
            : undefined;
        let leaf: Leaf | undefined;
        if (named && Array.isArray(value)) {
          const loaders = this.options.objectLoaders;
          if (named.kind === Kind.ObjectType && !hasObjectLoader(loaders, named)) {
            this.completeObjectArray(
              itemType,
              required,
              position,
              value,
              field,
              args,
              named,
              iterator as () => Iterator<unknown>,
            );
            if (fieldValue) markNonCursor(position);
            return;
          }
          if (named.kind === Kind.InterfaceType || named.kind === Kind.UnionType) {
            const resolve = lookup(this.options.abstractResolvers, named.name);
            if (
              resolve ||
              !loaders ||
              !hasObjectLoader(loaders, this.plan.schema.possibleTypes.get(named.name))
            ) {
              this.completeObjectArray(
                itemType,
                required,
                position,
                value,
                field,
                args,
                named.name,
                iterator as () => Iterator<unknown>,
                resolve,
              );
              if (fieldValue) markNonCursor(position);
              return;
            }
          }
          if (named.kind === Kind.ScalarType || named.kind === Kind.EnumType) {
            if (
              iterator === arrayIterator &&
              canProjectArrays() &&
              this.completeLeafArray(itemType, required, position, value, field, args, named)
            ) {
              if (fieldValue) markNonCursor(position);
              return;
            }
            leaf = named;
          }
        }
        const result: unknown[] = [];
        write(position, result);
        const timed = this.deadline !== undefined;
        let count = 0;
        const nested = position.listDepth > 0 || isList(itemType);
        const isPlainArray = Array.isArray(value) && iterator === arrayIterator;
        const cursorOwner = this.asyncLists && isList(itemType) ? fieldOwner(position) : undefined;
        let heldNestedList = cursorOwner !== undefined;
        if (heldNestedList) cursorOwner!.openCursors++;
        try {
          for (const entry of boundIterable(value, iterator as () => Iterator<unknown>)) {
            if (this.expansion && !this.reserve(field, 1, nested ? 1 : 0)) {
              quiet(entry);
              quiet(value);
              break;
            }
            if (
              this.deadlineMisses ||
              (timed &&
                (++count & (iterableDeadlineStride - 1)) === 0 &&
                deadlinePassed(this.deadline))
            ) {
              this.expireList(position, entry);
              quiet(value);
              break;
            }
            const index = result.length;
            if (heldNestedList && isPlainArray && index === value.length - 1) {
              heldNestedList = false;
              releaseCursorOwner(cursorOwner);
            }
            result.push(null);
            const child = createPosition(position, index, required, result);
            if (leaf && entry != null && typeof entry !== 'object' && typeof entry !== 'function') {
              try {
                const output = this.coercion.leaf(leaf, entry);
                if (this.deadlineMisses) {
                  this.expireList(position);
                  quiet(value);
                  break;
                }
                result[index] = output;
              } catch (cause) {
                this.fail(child, field, cause);
              }
            } else this.complete(itemType, child, entry, field, args, false);
            if (this.errors !== undefined && !isAlive(position)) {
              quiet(value);
              break;
            }
          }
        } finally {
          if (heldNestedList) releaseCursorOwner(cursorOwner);
          finishCursorOwner(cursorOwner);
        }

        if (fieldValue) markNonCursor(position);
        return;
      }
      if (!this.canComplete(position, value)) return;

      const schemaType = field.namedReturnType;
      if (!schemaType) throw new TypeError('Unknown field type ' + type.name + '.');
      if (schemaType.kind === Kind.ScalarType || schemaType.kind === Kind.EnumType) {
        const output = this.coercion.leaf(schemaType, value);
        if (this.deadlineMisses) this.missDeadline([position]);
        else {
          write(position, output);
          if (fieldValue) markNonCursor(position);
        }
      } else if (schemaType.kind === Kind.ObjectType) {
        const loadable =
          this.options.objectLoaders &&
          position.loadedObject !== schemaType.name &&
          lookup(this.options.objectLoaders, schemaType.name);
        if (loadable && loadable.isKey(value)) {
          position.loadedObject = schemaType.name;
          this.completeLazy(
            type,
            position,
            lazy<unknown, Context, unknown>(loadable.loader, value),
            field,
            args,
            fieldValue,
          );
          return;
        }
        if (fieldValue) markNonCursor(position);
        if (!field.children || !this.projectRoot(position, field, value)) {
          this.completeObject(position, value, schemaType, field.children);
        }
      } else if (schemaType.kind === Kind.InterfaceType || schemaType.kind === Kind.UnionType) {
        if (fieldValue) markNonCursor(position);
        this.resolveAbstract(position, value, field, args, schemaType.name);
      } else {
        throw new TypeError('A field cannot return an input object type.');
      }
    } catch (cause) {
      if (type.kind === Kind.ListType) quiet(value);
      if (this.deadlineMisses) {
        if (type.kind === Kind.ListType) this.expireList(position);
        else this.missDeadline([position]);
        return;
      }
      if (
        type.kind === Kind.ListType &&
        this.deadline !== undefined &&
        this.listExpired(position)
      ) {
        return;
      }
      this.fail(position, field, cause);
    }
  }

  private resolveAbstract(
    position: Position,
    value: NonNullable<unknown>,
    field: FieldPlan,
    args: Arguments,
    abstractName: string,
  ): void {
    this.useQueue();
    if (typeof value !== 'object' && typeof value !== 'function') {
      throw new TypeError('Abstract type ' + abstractName + ' must resolve from an object.');
    }
    write(position, null);
    const resolve = lookup(this.options.abstractResolvers, abstractName);
    if (!resolve) {
      const name = '__typename' in value ? value.__typename : undefined;
      if (typeof name === 'string') {
        this.completeAbstract(position, value, field, abstractName, name);
        return;
      }
      this.settleAbstractName(position, value, field, abstractName, name);
      return;
    }
    const name = resolve(
      value,
      this.context,
      new AbstractResolverView(field, args, this.resolverState(), position),
    );
    this.settleAbstractName(position, value, field, abstractName, name);
  }

  private settleAbstractName(
    position: Position,
    value: unknown,
    field: FieldPlan,
    abstractName: string,
    named: unknown,
  ): void {
    if (!pending(named)) {
      if (this.deadlineMisses) {
        this.missDeadline([position]);
        quiet(named);
        return;
      }
      if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
      this.completeAbstract(position, value, field, abstractName, named);
      return;
    }
    this.settlePending(
      named,
      [position],
      name => {
        if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
        this.completeAbstract(position, value, field, abstractName, name);
      },
      cause => {
        if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
        this.complete(field.definition.type, position, fieldFailure(cause), field, EMPTY_VALUES);
      },
    );
  }

  private abstractObject(
    position: Position,
    field: FieldPlan,
    abstractName: string,
    name: unknown,
  ): ObjectType | undefined {
    const object = typeof name === 'string' ? this.plan.schema.types.get(name) : undefined;
    if (
      object?.kind !== Kind.ObjectType ||
      !hasPossibleType(this.plan.schema.possibleTypes.get(abstractName), object)
    ) {
      this.fail(
        position,
        field,
        'Abstract type ' + abstractName + ' must resolve to one of its possible object types.',
      );
      return;
    }
    return object;
  }

  private completeAbstract(
    position: Position,
    value: unknown,
    field: FieldPlan,
    abstractName: string,
    name: unknown,
  ): void {
    if (this.errors !== undefined && !isAlive(position)) return;
    const object = this.abstractObject(position, field, abstractName, name);
    if (object && this.acceptsAbstractValue(position, field, abstractName, object, value)) {
      this.completeObject(position, value, object, field.children);
    }
  }

  private acceptsAbstractValue(
    position: Position,
    field: FieldPlan,
    abstractName: string,
    object: ObjectType,
    value: unknown,
  ): boolean {
    const loadable = this.options.objectLoaders && lookup(this.options.objectLoaders, object.name);
    if (!loadable?.isKey(value)) return true;
    this.fail(
      position,
      field,
      'Abstract type ' + abstractName + ' cannot return a bare loader key.',
    );
    return false;
  }

  private completeLazy(
    type: TypeRef,
    position: Position,
    value: LazyValue<unknown, Context>,
    field: FieldPlan,
    args: Arguments,
    fieldValue: boolean,
  ): void {
    this.useQueue();
    validateLazy(value);
    write(position, null);
    const lazyQueue: LoaderQueue<Context> = (this.lazyQueue ??= {});
    const wave: NonNullable<LoaderQueue<Context>['pending']> = (lazyQueue.pending ??= {
      sources: new Map(),
      ordered: [],
    });
    let list = wave.sources.get(value.loader);
    if (!list) wave.sources.set(value.loader, (list = []));
    const tracked =
      this.asyncLists &&
      (!fieldValue ||
        (isList(type) &&
          (position.sharedSignal !== undefined || position.ownedSignals !== undefined)))
        ? fieldOwner(position)
        : undefined;
    const cursorOwner = tracked && (tracked.openCursors > 0 || isList(type)) ? tracked : undefined;
    let ownerTicket: Pending | undefined;
    if (cursorOwner) {
      cursorOwner.openCursors++;
      setCursorState(cursorOwner, PositionFlag.CursorOpen);
      this.retainOwnerSignals(cursorOwner);
      ownerTicket = { positions: [position], cursorOwner };
      (this.active ??= new Set()).add(ownerTicket);
      if (this.pendingIndex) this.indexTicket(ownerTicket, this.pendingIndex);
    }
    const entry: Deferred<Context> = {
      lazy: value,
      position,
      type,
      field,
      args,
      fieldValue,
      ownerTicket,
      result: unsettled,
    };
    list.push(entry);
    wave.ordered.push(entry);
  }

  private completePending(
    type: TypeRef,
    position: Position,
    value: PromiseLike<unknown>,
    field: FieldPlan,
    args: Arguments,
    fieldValue: boolean,
  ): void {
    const tracked =
      this.asyncLists &&
      (!fieldValue ||
        (isList(type) &&
          (position.sharedSignal !== undefined || position.ownedSignals !== undefined)))
        ? fieldOwner(position)
        : undefined;
    const owner = tracked && (tracked.openCursors > 0 || isList(type)) ? tracked : undefined;
    if (owner) {
      owner.openCursors++;
      setCursorState(owner, PositionFlag.CursorOpen);
      this.retainOwnerSignals(owner);
    }
    this.settlePending(
      value,
      [position],
      resolved => this.complete(type, position, resolved, field, args, fieldValue),
      cause => this.complete(type, position, fieldFailure(cause), field, args, fieldValue),
      1,
      undefined,
      undefined,
      owner,
      this.asyncLists && isList(type) ? value => this.closeUnread(value, type) : undefined,
    );
  }

  private projectRoot(position: Position, field: FieldPlan, value: unknown): boolean {
    if (
      position.parent !== this.rootPosition ||
      this.delivery ||
      this.plan.delivery ||
      this.plan.operation.operation !== 'query' ||
      field !== rootFieldSchedule(this.plan)
    ) {
      return false;
    }
    // NOTE(@kitten): Timed async-list and meta-field completion needs individual response positions.
    if (this.deadline !== undefined && (this.asyncLists || requiresTimedPositions(this.plan))) {
      return false;
    }

    const projected = tryDepthCompletion(
      this.plan,
      field,
      value,
      this.options,
      this.coercion,
      this.returnedErrors,
      this.asyncLists,
      this.expansion,
    );
    const error = this.expansion?.projectionError();
    if (error) {
      this.tripLimit(error);
      return true;
    }
    if (projected === undefined) return false;
    if (this.deadline !== undefined && (this.deadlineMisses || deadlinePassed(this.deadline))) {
      this.missDeadline([position]);
      return true;
    }
    write(position, projected);
    position.target = releasedTarget;
    return true;
  }

  private completeObjectArray(
    type: TypeRef,
    required: boolean,
    position: Position,
    entries: readonly unknown[],
    field: FieldPlan,
    args: Arguments,
    object: ObjectType | string,
    iterator: () => Iterator<unknown>,
    resolve?: AbstractResolver<Context>,
  ): void {
    const scope = field.children;
    if (typeof object !== 'string' && scope && this.projectRoot(position, field, entries)) return;

    const rawLength = iterator === arrayIterator ? entries.length : 0;
    const standardIterator = iterator === arrayIterator && isArrayLength(rawLength);
    const isFailedEntry = isFieldFailure;
    const isLazyEntry = isLazy<Context>;
    const isPendingEntry = pending;
    const returnedErrors = this.returnedErrors;
    const length = standardIterator ? rawLength : 0;
    if (this.errors !== undefined && !isAlive(position)) {
      quiet(entries);
      return;
    }
    if (this.deadlineMisses) {
      this.expireList(position, entries);
      return;
    }
    const nested = position.listDepth > 0;
    if (this.expansion && standardIterator && !this.reserve(field, length, nested ? length : 0)) {
      quiet(entries);
      return;
    }
    const capacity = standardIterator ? arrayCapacity(length) : 0;
    const result = new Array<unknown>(capacity);
    const groups =
      typeof object === 'string'
        ? new Map<string, { type: ObjectType; records: Target[] }>()
        : undefined;
    let count = 0;
    let size = 0;
    write(position, result);
    const timed = this.deadline !== undefined;
    if (typeof object !== 'string' && scope && standardIterator && !resolve) {
      const wide = wideResponse(scope, object);
      const sources = new Array<unknown>(capacity);
      let first: unknown;
      let i = 0;
      for (; i < length; i++) {
        const entry = entries[i];
        if (
          entry == null ||
          typeof entry !== 'object' ||
          isFailedEntry(entry) ||
          isLazyEntry(entry) ||
          isPendingEntry(entry) ||
          (returnedErrors && entry instanceof Error)
        ) {
          if (this.deadlineMisses) {
            quiet(entry);
            this.expireList(position, entries);
            return;
          }
          first = entry;
          break;
        }
        if (this.deadlineMisses) {
          quiet(entry);
          this.expireList(position, entries);
          return;
        }
        sources[i] = entry;
        result[i] = responseRecord(wide);
      }

      if (i === length) {
        result.length = length;
        if (length && (this.errors === undefined || isAlive(position))) {
          sources.length = length;
          this.enqueueBatch(
            scope,
            object,
            createColumnBatch(position, undefined, required, result, sources, result as Data[]),
          );
        }
        return;
      }
      const records = new Array<Target>(capacity);
      for (let k = 0; k < i; k++) {
        const data = result[k] as Data;
        records[count++] = {
          position: createPosition(position, k, required, result),
          source: sources[k],
          data,
        };
      }

      size = i;
      for (let firstRead = true; i < length; i++) {
        const entry = firstRead ? first : entries[i];
        firstRead = false;
        if (this.deadlineMisses) {
          this.expireList(position, entry);
          quiet(entries);
          break;
        }
        const index = size++;
        const child = createPosition(position, index, required, result);
        try {
          if (entry == null) {
            result[index] = null;
            if (required) this.failNull(child, field);
          } else if (isFailedEntry(entry)) {
            result[index] = null;
            this.fail(child, field, failureCause(entry));
          } else if (isLazyEntry(entry)) {
            result[index] = null;
            this.completeLazy(type, child, entry, field, args, false);
          } else if (isPendingEntry(entry)) {
            result[index] = null;
            this.completePending(type, child, entry, field, args, false);
          } else if (returnedErrors && entry instanceof Error) {
            result[index] = null;
            this.fail(child, field, this.returnedErrorCause(entry));
          } else {
            const data = responseRecord(wide);
            result[index] = data;
            records[count++] = { position: child, source: entry, data };
          }
        } catch (cause) {
          result[index] = null;
          if (this.deadlineMisses) this.missDeadline([child]);
          else this.fail(child, field, cause);
        }
        if (this.errors !== undefined && !isAlive(position)) {
          quiet(entries);
          break;
        }
      }

      result.length = size;
      if (count && (this.errors === undefined || isAlive(position))) {
        records.length = count;
        this.enqueueRecords(scope, object, records);
      }
      return;
    }
    const records = !groups && scope ? new Array<Target>(capacity) : undefined;
    const iterable = standardIterator
      ? boundedArray(entries, length)
      : boundIterable(entries, iterator);
    let iterated = 0;
    for (const entry of iterable) {
      if (this.expansion && !standardIterator && !this.reserve(field, 1, nested ? 1 : 0)) {
        quiet(entry);
        quiet(entries);
        break;
      }
      if (
        this.deadlineMisses ||
        (timed &&
          !standardIterator &&
          (++iterated & (iterableDeadlineStride - 1)) === 0 &&
          deadlinePassed(this.deadline))
      ) {
        this.expireList(position, entry);
        quiet(entries);
        break;
      }
      if (resolve && this.errors !== undefined && !isAlive(position)) {
        quiet(entry);
        quiet(entries);
        break;
      }
      const index = size++;
      const child = createPosition(position, index, required, result);
      try {
        if (entry == null) {
          result[index] = null;
          if (required) this.failNull(child, field);
        } else if (isFailedEntry(entry)) {
          result[index] = null;
          this.fail(child, field, failureCause(entry));
        } else if (isLazyEntry(entry)) {
          result[index] = null;
          this.completeLazy(type, child, entry, field, args, false);
        } else if (isPendingEntry(entry)) {
          result[index] = null;
          this.completePending(type, child, entry, field, args, false);
        } else if (returnedErrors && entry instanceof Error) {
          result[index] = null;
          this.fail(child, field, this.returnedErrorCause(entry));
        } else if (typeof object === 'string') {
          result[index] = null;
          if (resolve) this.useQueue();
          if (typeof entry !== 'object' && typeof entry !== 'function') {
            throw new TypeError('Abstract type ' + object + ' must resolve from an object.');
          }
          const name = resolve
            ? resolve(
                entry,
                this.context,
                new AbstractResolverView(field, args, this.resolverState(), child),
              )
            : '__typename' in entry
              ? entry.__typename
              : undefined;
          if (typeof name !== 'string') {
            this.settleAbstractName(child, entry, field, object, name);
          } else if (this.deadlineMisses) {
            this.missDeadline([child]);
          } else {
            if (child.ownedSignals) this.releaseSignals(child.ownedSignals);
            if (this.errors && !isAlive(child)) {
              quiet(entries);
              break;
            }
            const group = groups!.get(name);
            const type = group?.type ?? this.abstractObject(child, field, object, name);
            if (type && this.acceptsAbstractValue(child, field, object, type, entry)) {
              const data: Data = { ...emptyResponse, __proto__: null };
              result[index] = data;
              const record = { position: child, source: entry, data };
              if (group) group.records.push(record);
              else {
                // NOTE(@kitten): Explicit resolution commits the group even if a later item nulls the list.
                const records =
                  resolve && scope ? this.enqueueRecords(scope, type, record) : [record];
                groups!.set(name, { type, records });
              }
            }
          }
        } else {
          const data: Data = { ...emptyResponse, __proto__: null };
          result[index] = data;
          if (records) records[count++] = { position: child, source: entry, data };
        }
      } catch (cause) {
        result[index] = null;
        if (this.deadlineMisses) this.missDeadline([child]);
        else this.fail(child, field, cause);
      }
      if (this.errors !== undefined && !isAlive(position)) {
        quiet(entries);
        break;
      }
    }

    result.length = size;
    if (resolve || !scope || (this.errors !== undefined && !isAlive(position))) return;
    if (typeof object === 'string') {
      for (const group of groups!.values()) this.enqueueRecords(scope, group.type, group.records);
    } else if (count) {
      records!.length = count;
      this.enqueueRecords(scope, object, records!);
    }
  }

  private completeLeafArray(
    type: TypeRef,
    required: boolean,
    position: Position,
    entries: readonly unknown[],
    field: FieldPlan,
    args: Arguments,
    leaf: Leaf,
  ): boolean {
    const length = entries.length;
    if (this.errors !== undefined && !isAlive(position)) {
      quiet(entries);
      return true;
    }
    if (this.deadlineMisses) {
      this.expireList(position, entries);
      return true;
    }
    if (!isArrayLength(length)) return false;
    if (this.expansion && !this.reserve(field, length, position.listDepth ? length : 0)) {
      quiet(entries);
      return true;
    }

    const result = new Array<unknown>(arrayCapacity(length));
    write(position, result);
    const builtin = primitive(leaf);
    let coerce: LeafCoercer | undefined = builtin;
    let index = 0;
    let resume = -1;
    let first: unknown;
    if (builtin === canonicalIntResult) {
      for (; index < length; index++) {
        const entry = entries[index];
        if (
          this.deadlineMisses ||
          this.errors !== undefined ||
          typeof entry !== 'number' ||
          (entry | 0) !== entry
        ) {
          resume = index;
          first = entry;
          break;
        }
        result[index] = entry;
      }
      if (index === length && result.length === length) return true;
    }
    for (; index < length; index++) {
      const entry = index === resume ? first : entries[index];
      if (this.deadlineMisses) {
        quiet(entry);
        this.expireList(position, entries);
        return true;
      }
      if (entry != null && typeof entry !== 'object' && typeof entry !== 'function') {
        try {
          const output = (coerce ??= this.coercion.leafCoercer(leaf))(entry);
          if (this.deadlineMisses) {
            this.expireList(position, entries);
            return true;
          }
          result[index] = output;
        } catch (cause) {
          this.fail(createPosition(position, index, required, result), field, cause);
        }
      } else {
        result[index] = null;
        if (entry != null || required) {
          this.complete(
            type,
            createPosition(position, index, required, result),
            entry,
            field,
            args,
            false,
          );
        }
      }
      if (this.errors !== undefined && !isAlive(position)) {
        quiet(entries);
        return true;
      }
    }

    result.length = index;
    return true;
  }

  private completeCursor(
    type: TypeRef,
    position: Position,
    value: NonNullable<unknown>,
    field: FieldPlan,
    args: Arguments,
    fieldValue: boolean,
  ): boolean {
    const delivery = this.delivery;
    const stream = fieldValue
      ? delivery?.streamOptions(field, () => this.collectionStopped())
      : undefined;
    if (!isAlive(position) || this.cancellation?.aborted) {
      quiet(value);
      this.closeUnread(value, field.definition.type);
      return true;
    }
    if (stream && 'stopped' in stream) {
      if (stream.stopped === 'timeout') this.expireList(position, value);
      else quiet(value);
      this.closeUnread(value, field.definition.type);
      return true;
    }
    if (stream && 'error' in stream) {
      quiet(value);
      this.closeUnread(value, field.definition.type);
      this.failRecord(position, field, stream.error);
      return true;
    }
    const cursor = ListCursor.open(value, stream !== undefined, position, delivery?.onCleanup);
    if (!cursor) return false;

    this.retainOwnerSignals(fieldOwner(position));

    const result: unknown[] = [];
    write(position, result);
    let limit = stream?.initialCount ?? Infinity;
    const required = type.kind === Kind.NonNullType;

    const nested = position.listDepth > 0 || isList(type);
    const add = (entry: unknown) => {
      if (!isAlive(position)) {
        quiet(entry);
        this.closeUnread(entry, type);
        return;
      }
      if (this.deadlineMisses) {
        this.expireList(position, entry);
        cursor.cancel();
        return;
      }
      if (this.expansion && !this.reserve(field, 1, nested ? 1 : 0)) {
        quiet(entry);
        cursor.cancel();
        return;
      }
      const index = result.length;
      result.push(null);
      const child = createPosition(position, index, required, result);
      this.complete(type, child, entry, field, args, false);
    };
    const fail = (cause: unknown) => {
      const expired = this.deadline !== undefined && this.listExpired(position);
      if (!expired) {
        this.complete(
          field.definition.type,
          position,
          fieldFailure(cause),
          field,
          args,
          fieldValue,
        );
      }
      cursor.cancel();
    };
    const finish = () => {
      if (delivery && stream && isAlive(position) && cursor.hasRemainder()) {
        if (this.stage?.boundaryFailed) {
          cursor.cancel(this.stage.boundaryFailed, false);
          return;
        }
        if (delivery.reservePending()) {
          delivery.stream(
            field,
            type,
            args,
            cursor,
            result.length,
            stream.label,
            this.responsePath(position),
            this.boundaryPath(position),
            this.stage!,
          );
          return;
        }
        if (cursor.bounded) {
          limit = Infinity;
          advance();
          return;
        }
        this.failRecord(position, field, {
          message: 'GraphQL operation exceeds maxPendingIncremental.',
          extensions: { code: 'OPERATION_LIMIT_EXCEEDED' },
        });
        cursor.cancel();
        return;
      }
      if (!isAlive(position)) cursor.cancel();
      else cursor.close();
    };
    let syncReads = 0;
    const settleCursorRead = (item: PromiseLike<CursorStep>): void => {
      this.useQueue();
      if (this.rootPosition.dead || !isAlive(position)) {
        void Promise.resolve(item).then(quietCursorStep, () => {});
        cursor.cancel();
        return;
      }
      const ticket: Pending = { positions: [position], cursor };
      (this.active ??= new Set()).add(ticket);
      if (this.pendingIndex) this.indexTicket(ticket, this.pendingIndex);
      Promise.resolve(item).then(
        step => {
          if (this.finished) {
            if (
              !this.cancelled &&
              !this.limitError &&
              (this.expiredCursors?.has(position) || this.deadlineMisses?.has(position))
            ) {
              discardCursorStep(step);
            } else {
              quietCursorStep(step);
            }
            return;
          }
          if (this.deadline !== undefined && deadlinePassed(this.deadline)) {
            if (this.active?.delete(ticket)) {
              if (this.pendingIndex) this.unindexTicket(ticket, this.pendingIndex);
              discardCursorStep(step);
              this.withActiveCursor(cursor, () => {
                this.expireList(position);
                cursor.cancel();
              });
            } else {
              quietCursorStep(step);
              this.missDeadline();
            }
            this.requestDrain();
            return;
          }
          if (!this.active?.delete(ticket)) {
            quietCursorStep(step);
            return;
          }
          if (this.pendingIndex) this.unindexTicket(ticket, this.pendingIndex);
          this.resume(
            () =>
              this.withActiveCursor(cursor, () => {
                if (step.done) {
                  advance();
                  return;
                }
                if (!isAlive(position)) {
                  quietCursorStep(step);
                  cursor.cancel();
                  return;
                }
                const entry = readCursorValue(step);
                if (
                  this.deadlineMisses ||
                  (this.deadline !== undefined && deadlinePassed(this.deadline))
                ) {
                  this.expireList(position, entry);
                  cursor.cancel();
                  return;
                }
                add(entry);
                advance();
              }),
            undefined,
            cause => this.withActiveCursor(cursor, () => fail(cause)),
          );
          this.requestDrain();
        },
        cause => {
          if (this.finished) return;
          if (this.deadline !== undefined && deadlinePassed(this.deadline)) {
            if (this.active?.delete(ticket)) {
              if (this.pendingIndex) this.unindexTicket(ticket, this.pendingIndex);
              this.withActiveCursor(cursor, () => {
                this.expireList(position);
                cursor.cancel();
              });
            } else {
              this.missDeadline();
            }
            this.requestDrain();
            return;
          }
          if (!this.active?.delete(ticket)) return;
          if (this.pendingIndex) this.unindexTicket(ticket, this.pendingIndex);
          this.resume(cause => this.withActiveCursor(cursor, () => fail(cause)), cause);
          this.requestDrain();
        },
      );
    };
    const advance = (): void => {
      while (isAlive(position) && result.length < limit && !cursor.done) {
        const item = cursor.read();
        if (pending(item)) {
          syncReads = 0;
          if (this.deadlineMisses) {
            this.expireList(position);
            void Promise.resolve(item).then(quietCursorStep, () => {});
            cursor.cancel();
            return;
          }
          settleCursorRead(item);
          return;
        }
        const sampled =
          this.deadline !== undefined && (++syncReads & (iterableDeadlineStride - 1)) === 0;
        if (this.deadlineMisses || (sampled && deadlinePassed(this.deadline))) {
          quietCursorStep(item);
          this.expireList(position);
          cursor.cancel();
          return;
        }
        if (item.done) break;
        if (!isAlive(position)) {
          quietCursorStep(item);
          cursor.cancel();
          return;
        }

        const entry = readCursorValue(item);
        if (this.deadlineMisses || (sampled && deadlinePassed(this.deadline))) {
          this.expireList(position, entry);
          cursor.cancel();
          return;
        }
        add(entry);
      }
      if (this.deadlineMisses) {
        this.expireList(position);
        cursor.cancel();
        return;
      }
      finish();
    };
    try {
      this.withActiveCursor(cursor, advance);
    } catch (cause) {
      this.withActiveCursor(cursor, () => fail(cause));
    }
    return true;
  }

  private withActiveCursor<T>(cursor: ListCursor, run: () => T): T {
    const cursors = (this.currentCursors ??= []);
    cursors.push(cursor);
    try {
      return run();
    } finally {
      cursors.pop();
    }
  }

  private retainOwnerSignals(owner: Position): void {
    if (owner.sharedSignal) owner.sharedSignal.hasCursors = true;
    const signals = this.views?.signals;
    if (!signals) return;
    if (owner.ownedSignals) {
      for (let i = 0; i < owner.ownedSignals.length; i++) signals.add(owner.ownedSignals[i]);
    }
    if (owner.sharedSignal) signals.add(owner.sharedSignal);
  }

  private completeObject(
    position: Position,
    source: unknown,
    type: ObjectType,
    scope: SelectionScope | undefined,
  ): void {
    const data = responseRecord(wideResponse(scope, type));
    write(position, data);
    if (scope) this.enqueueRecords(scope, type, { position, source, data });
  }

  private settle<T>(
    value: PromiseOrValue<T>,
    positions: readonly Position[],
    success: (value: T) => void,
    failure: (cause: unknown) => void,
    depth = 1,
    unread?: (value: unknown) => void,
  ): void {
    if (!pending(value, depth)) {
      if (deadlinePassed(this.deadline)) {
        this.missDeadline(positions);
        quiet(value, depth);
        unread?.(value);
        return;
      }
      success(value);
      return;
    }
    this.settlePending(
      value,
      positions,
      success,
      failure,
      depth,
      undefined,
      undefined,
      undefined,
      unread,
    );
  }

  private settlePending<T>(
    value: PromiseLike<T>,
    positions: readonly Position[],
    success: (value: T) => void,
    failure: (cause: unknown) => void,
    depth = 1,
    cursor?: ListCursor,
    abandoned?: () => void,
    cursorOwner?: Position,
    unread?: (value: unknown) => void,
  ): void {
    this.useQueue();
    if (this.rootPosition.dead) {
      quiet(value, depth);
      if (unread) void Promise.resolve(value).then(unread, () => undefined);
      abandonCursorOwner(cursorOwner);
      return;
    }
    const ticket: Pending = cursor
      ? { positions, cursor, cursorOwner }
      : cursorOwner
        ? { positions, cursorOwner }
        : { positions };
    (this.active ??= new Set()).add(ticket);
    if (this.pendingIndex) this.indexTicket(ticket, this.pendingIndex);
    try {
      Promise.resolve(value).then(
        value => {
          if (!this.takeTicket(ticket)) {
            quiet(value, depth);
            unread?.(value);
            releaseTicketOwner(ticket, true);
            abandoned?.();
            return;
          }
          const owner = ticket.cursorOwner;
          releaseTicketOwner(ticket);
          try {
            this.resume(success, value, failure);
          } finally {
            finishCursorOwner(owner);
          }
          this.requestDrain();
        },
        cause => {
          if (!this.takeTicket(ticket)) {
            releaseTicketOwner(ticket, true);
            abandoned?.();
            return;
          }
          const owner = ticket.cursorOwner;
          releaseTicketOwner(ticket);
          try {
            this.resume(failure, cause);
          } finally {
            finishCursorOwner(owner);
          }
          this.requestDrain();
        },
      );
    } catch (cause) {
      this.takeTicket(ticket);
      releaseTicketOwner(ticket, true);
      quiet(value, depth);
      throw cause;
    }
  }

  private settleField(
    value: PromiseLike<unknown>,
    position: Position,
    field: FieldPlan,
    args: Arguments,
  ): void {
    this.useQueue();
    if (this.rootPosition.dead) {
      quiet(value);
      this.closeUnread(value, field.definition.type);
      return;
    }

    const ticket = { positions: [position] };
    (this.active ??= new Set()).add(ticket);
    if (this.pendingIndex) this.indexTicket(ticket, this.pendingIndex);
    try {
      Promise.resolve(value).then(
        value => {
          if (!this.takeTicket(ticket)) {
            quiet(value);
            this.closeUnread(value, field.definition.type);
            return;
          }
          try {
            if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
            this.complete(field.definition.type, position, value, field, args);
          } catch (cause) {
            this.resumeFieldFailure(position, field, cause);
          }
          this.requestDrain();
        },
        cause => {
          if (!this.takeTicket(ticket)) return;
          this.resumeFieldFailure(position, field, cause);
          this.requestDrain();
        },
      );
    } catch (cause) {
      this.takeTicket(ticket);
      quiet(value);
      throw cause;
    }
  }

  private resumeFieldFailure(position: Position, field: FieldPlan, cause: unknown): void {
    this.resume(error => {
      if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
      this.fail(position, field, error);
    }, cause);
  }

  private settleColumn(
    value: PromiseLike<unknown>,
    column: PendingColumn,
    position: Position,
    field: FieldPlan,
    args: Arguments,
  ): void {
    this.useQueue();
    const slot = column.positions.length;
    column.positions.push(position);
    if (column.remaining++ === 0) (this.active ??= new Set()).add(column);
    Promise.resolve(value).then(
      value => {
        if (!this.takeColumnPosition(column, slot, position)) {
          quiet(value);
          this.closeUnread(value, field.definition.type);
          return;
        }
        if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
        try {
          this.complete(field.definition.type, position, value, field, args);
        } catch (cause) {
          this.resume(error => this.fail(position, field, error), cause);
        }
        this.requestDrain();
      },
      cause => {
        if (!this.takeColumnPosition(column, slot, position)) return;
        if (position.ownedSignals) this.releaseSignals(position.ownedSignals);
        this.resume(error => this.fail(position, field, error), cause);
        this.requestDrain();
      },
    );
  }

  private takeColumnPosition(column: PendingColumn, slot: number, position: Position): boolean {
    if (this.finished) return false;
    if (deadlinePassed(this.deadline)) {
      this.missDeadline();
      this.requestDrain();
      return false;
    }
    if (column.tickets) {
      const ticket = column.tickets.get(position);
      column.tickets.delete(position);
      if (!ticket || !this.active?.delete(ticket)) return false;
      if (this.pendingIndex) this.unindexTicket(ticket, this.pendingIndex);
      return true;
    }
    if (column.positions[slot] === undefined) return false;
    column.positions[slot] = undefined;
    if (--column.remaining === 0) this.active?.delete(column);
    return true;
  }

  private resume<T>(
    callback: (value: T) => void,
    value: T,
    failure?: (cause: unknown) => void,
  ): void {
    try {
      callback(value);
    } catch (cause) {
      if (failure) return this.resume(failure, cause);
      this.abort();
      this.completion?.reject(cause);
    }
  }

  private takeTicket(ticket: Pending): boolean {
    if (this.finished) return false;
    if (deadlinePassed(this.deadline)) {
      this.missDeadline();
      this.requestDrain();
      return false;
    }
    if (!this.active?.delete(ticket)) return false;
    if (this.pendingIndex) this.unindexTicket(ticket, this.pendingIndex);
    return true;
  }

  private failCollection(
    position: Position,
    failure: FragmentArgumentError,
    coordinate?: string,
  ): void {
    if (!isAlive(position)) return;
    if (!this.recordFieldError()) return;
    const errorPath = this.responsePath(position);
    (this.errors ??= []).push({
      ...failure.error,
      coordinate,
      ...(errorPath.length ? { path: errorPath } : {}),
    });
    this.nullPosition(position);
  }

  private failRecord(position: Position, field: FieldPlan, error: ErrorRecord): void {
    if (!isAlive(position)) return;
    if (!this.recordFieldError()) return;
    (this.errors ??= []).push({
      ...error,
      path: this.responsePath(position),
      coordinate: field.coordinate,
    });
    this.nullPosition(position);
  }

  private failNull(position: Position, field: FieldPlan): void {
    this.fail(
      position,
      field,
      'Cannot return null for non-nullable field ' + (field.coordinate ?? field.name) + '.',
    );
  }

  private fail(
    position: Position,
    field: FieldPlan,
    cause: unknown,
    extensions?: ErrorRecord['extensions'],
  ): void {
    if (!isAlive(position)) return;
    if (!this.recordFieldError()) return;
    if (cause instanceof Error && 'extensions' in cause) {
      const value = cause.extensions;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        extensions = value as Readonly<Record<string, unknown>>;
      }
    }
    (this.errors ??= []).push({
      message: message(cause),
      path: this.responsePath(position),
      coordinate: field.coordinate,
      cause,
      extensions,
    });
    this.nullPosition(position);
  }

  private nullPosition(position: Position): void {
    let nullable = position;
    // @ref LLP 0009#subscription-source-failures
    if (
      position.required &&
      (this.options as ExecutionIntegrationOptions<Context>)[disableErrorPropagation]
    ) {
      // NOTE(@kitten): Required positions are absent from the nullable boundary indexes.
      this.pendingIndex = undefined;
      this.scannedPending = false;
    } else {
      while (nullable.required && nullable.parent) nullable = nullable.parent;
    }
    nullable.dead = true;
    write(nullable, null);
    let suffixes: Position[] | undefined;
    if (this.itemPositions && nullable.parent === this.rootPosition) {
      const start = (nullable.slot as number) + 1;
      for (let i = start; i < this.itemPositions.length; i++) {
        const suffix = this.itemPositions[i];
        if (!suffix) break;
        if (suffix.dead) continue;
        suffix.dead = true;
        write(suffix, null);
        (suffixes ??= []).push(suffix);
      }
    }
    this.cancelDeadWork(nullable);
    if (
      !this.deadlineMisses &&
      this.delivery &&
      (this.paths.boundary || this.paths.origin) &&
      this.stage
    ) {
      if (nullable === this.rootPosition) {
        this.delivery.onBoundaryFailed(this.boundaryPath(nullable), this.stage);
      } else if (
        this.paths.boundary &&
        this.itemPositions &&
        nullable.parent === this.rootPosition
      ) {
        this.delivery.onItemsFailed(this.paths.boundary, this.stage);
      }
    }
    if (suffixes) {
      for (let i = 0; i < suffixes.length; i++) this.cancelDeadWork(suffixes[i]);
    }
  }

  private indexTicket(ticket: Pending, index: PendingIndex): void {
    if (ticket.dynamic || ticket.positions.length !== 1 || !isAlive(ticket.positions[0])) {
      index.unindexed.add(ticket);
      return;
    }
    for (let position = ticket.positions[0]; position.parent; position = position.parent) {
      if (position.required) continue;
      let tickets = index.byBoundary.get(position);
      if (!tickets) index.byBoundary.set(position, (tickets = new Set()));
      tickets.add(ticket);
    }
  }

  private unindexTicket(ticket: Pending, index: PendingIndex): void {
    if (index.unindexed.delete(ticket)) return;
    for (let position = ticket.positions[0]; position.parent; position = position.parent) {
      if (position.required) continue;
      const tickets = index.byBoundary.get(position)!;
      tickets.delete(ticket);
      if (!tickets.size) index.byBoundary.delete(position);
    }
  }

  private releaseEntryOwner(entry: Deferred<Context>, abandon = false): Position | undefined {
    const ticket = entry.ownerTicket;
    if (!ticket) return undefined;
    entry.ownerTicket = undefined;
    if (this.active?.delete(ticket) && this.pendingIndex) {
      this.unindexTicket(ticket, this.pendingIndex);
    }
    const owner = ticket.cursorOwner;
    releaseTicketOwner(ticket, abandon);
    return owner;
  }

  private abandonEntryOwners(entries: readonly Deferred<Context>[]): void {
    for (let i = 0; i < entries.length; i++) this.releaseEntryOwner(entries[i], true);
  }

  private cancelDeadWork(boundary: Position): void {
    if (this.claims) this.delivery!.nullClaims(this.claims, boundary);
    this.views?.signals?.cancelUnder(boundary);
    if (boundary.parent) this.delivery?.discardSources(boundary);
    else this.delivery?.discardDeadSources();
    let cancelledCursors: ListCursor[] | undefined;
    const detachCursor = (cursor: ListCursor | undefined) => {
      if (cursor?.detach()) (cancelledCursors ??= []).push(cursor);
    };
    let active = this.active;
    const index = this.pendingIndex;
    if (this.rootPosition.dead) {
      if (active) {
        for (const ticket of active) {
          if ('remaining' in ticket) ticket.positions.length = 0;
          else {
            releaseTicketOwner(ticket, true);
            detachCursor(ticket.cursor);
          }
        }
        active.clear();
      }
      this.pendingIndex = undefined;
    } else if (index && active) {
      const tickets = index.byBoundary.get(boundary);
      if (tickets) {
        for (const ticket of tickets) {
          active.delete(ticket);
          this.unindexTicket(ticket, index);
          releaseTicketOwner(ticket, true);
          detachCursor(ticket.cursor);
        }
      }
      for (const ticket of index.unindexed) {
        if (!someAlive(ticket)) {
          active.delete(ticket);
          index.unindexed.delete(ticket);
          releaseTicketOwner(ticket, true);
          detachCursor(ticket.cursor);
        }
      }
    } else if (active?.size) {
      let prefixes = false;
      for (const ticket of active) {
        if ('remaining' in ticket) {
          if (ticket.prefix) {
            if (pruneColumn(ticket)) prefixes = true;
            else active.delete(ticket);
          } else {
            active.delete(ticket);
            splitColumn(ticket, active);
          }
        } else if (!someAlive(ticket)) {
          active.delete(ticket);
          releaseTicketOwner(ticket, true);
          detachCursor(ticket.cursor);
        }
      }
      if (this.scannedPending && active.size) {
        const index: PendingIndex = { byBoundary: new Map(), unindexed: new Set() };
        // @ref LLP 0009#executor
        if (prefixes) {
          const ordered = new Set<Pending | PendingColumn>();
          for (const ticket of active) {
            if ('remaining' in ticket) splitColumn(ticket, ordered);
            else ordered.add(ticket);
          }
          this.active = active = ordered;
        }
        for (const ticket of active) {
          if (!('remaining' in ticket)) this.indexTicket(ticket, index);
        }
        this.pendingIndex = index;
      }
      this.scannedPending = active.size > 0;
    }
    if (this.currentCursors?.length) {
      for (let i = 0; i < this.currentCursors.length; i++) {
        const cursor = this.currentCursors[i];
        if (!cursor.done && !isAlive(cursor.scope)) detachCursor(cursor);
      }
    }
    if (cancelledCursors) {
      for (let i = 0; i < cancelledCursors.length; i++) cancelledCursors[i].finishCancel(true);
    }
  }

  private cancelDeadSignals(signals: readonly SignalScope[]): void {
    for (const signal of signals) {
      if (this.views?.signals?.has(signal) && !someAlive(signal)) this.views.signals.cancel(signal);
    }
  }

  private settleLoader<T>(
    value: PromiseOrValue<T>,
    positions: Position[],
    success: (value: T) => void,
    failure: (cause: unknown) => void,
    signals: readonly SignalScope[],
    depth = 1,
  ): Pending | undefined {
    if (this.rootPosition.dead) {
      quiet(value, depth);
      return;
    }
    if (!pending(value, depth)) {
      if (!this.finished && deadlinePassed(this.deadline)) this.missDeadline(positions);
      success(value);
      return;
    }
    return this.settlePendingLoader(value, positions, success, failure, signals);
  }

  private settlePendingLoader<T>(
    value: PromiseLike<T>,
    positions: Position[],
    success: (value: T) => void,
    failure: (cause: unknown) => void,
    signals: readonly SignalScope[],
  ): Pending {
    const ticket: Pending = { positions, dynamic: true };
    if (!this.finished && !this.deadlineMisses && positions.some(isAlive)) {
      (this.active ??= new Set()).add(ticket);
      if (this.pendingIndex) this.indexTicket(ticket, this.pendingIndex);
    }
    const finish = <V>(
      callback: (value: V) => void,
      value: V,
      onError?: (cause: unknown) => void,
    ) => {
      if (!this.finished && deadlinePassed(this.deadline)) this.missDeadline(positions);
      if (this.active?.delete(ticket) && this.pendingIndex) {
        this.unindexTicket(ticket, this.pendingIndex);
      }
      this.resume(callback, value, onError);
      this.cancelDeadSignals(signals);
      if (!this.finished) this.requestDrain();
    };
    Promise.resolve(value).then(
      result => finish(success, result, failure),
      cause => finish(failure, cause),
    );
    return ticket;
  }

  private deliverLoader(entry: Deferred<Context>, value: unknown): void {
    const { type, position, field, args, fieldValue } = entry;
    if (this.finished || ((this.errors || this.deadlineMisses) && !isAlive(position))) {
      quiet(value);
      this.releaseEntryOwner(entry, true);
      return;
    }
    if (this.deadlineMisses) {
      this.missDeadline([position]);
      quiet(value);
      this.releaseEntryOwner(entry, true);
      return;
    }
    const owner = this.releaseEntryOwner(entry);
    try {
      const select = getLazySelect(entry.lazy);
      this.complete(
        type,
        position,
        isFieldFailure(value) || !select ? value : select(value),
        field,
        args,
        fieldValue,
      );
    } catch (cause) {
      this.complete(type, position, fieldFailure(cause), field, args, fieldValue);
    } finally {
      finishCursorOwner(owner ?? (fieldValue ? position : undefined));
    }
  }

  private publishLoaders(entries: readonly Deferred<Context>[]): void {
    for (const entry of entries) {
      const value = entry.result;
      if (value === unsettled) continue;
      entry.result = unsettled;
      this.deliverLoader(entry, value);
    }
  }

  private drainLoaders(): void {
    const lazyQueue = this.lazyQueue!;
    const { sources, ordered } = lazyQueue.pending!;
    lazyQueue.pending = undefined;
    const flush = { collecting: true };
    for (const [source, requests] of sources) {
      if (this.rootPosition.dead) {
        this.abandonEntryOwners(ordered);
        break;
      }

      const alive =
        this.errors || this.deadlineMisses
          ? requests.filter(entry => {
              if (isAlive(entry.position)) return true;
              this.releaseEntryOwner(entry, true);
              return false;
            })
          : requests;
      if (!alive.length) continue;
      if (this.deadlineMisses || deadlinePassed(this.deadline)) {
        this.missDeadline(alive.map(entry => entry.position));
        this.abandonEntryOwners(alive);
        continue;
      }
      const configuration = loaderConfiguration(source);
      let cache: Map<unknown, LoaderEntry<Context>> | undefined;
      if (configuration?.cache) {
        const epoch = this.serial?.index ?? 0;
        if (lazyQueue.cacheEpoch !== epoch) {
          lazyQueue.cache = undefined;
          lazyQueue.cacheEpoch = epoch;
        }
        const caches = (lazyQueue.cache ??= new Map());
        cache = caches.get(source);
        if (!cache) caches.set(source, (cache = new Map()));
      }
      const misses = new Map<unknown, LoaderPending<Context>>();
      const keys: unknown[] = [];
      const fresh: Deferred<Context>[] = [];
      for (const entry of alive) {
        if (this.rootPosition.dead) {
          this.abandonEntryOwners(alive);
          break;
        }
        if (this.deadlineMisses) {
          this.missDeadline([entry.position]);
          this.releaseEntryOwner(entry, true);
          continue;
        }
        try {
          const key = configuration?.cacheKey
            ? configuration.cacheKey(entry.lazy.key)
            : entry.lazy.key;
          if (this.deadlineMisses) {
            this.missDeadline([entry.position]);
            this.releaseEntryOwner(entry, true);
            continue;
          }

          let prior = cache?.get(key);
          if (prior && !('value' in prior) && prior.batch?.signal.aborted) {
            cache!.delete(key);
            prior = undefined;
          }
          if (prior && 'value' in prior) {
            entry.result = prior.value;
            continue;
          }
          let slot = prior ?? misses.get(key);
          if (!slot) {
            slot = { requests: [], positions: [], batch: undefined };
            misses.set(key, slot);
            keys.push(entry.lazy.key);
            cache?.set(key, slot);
          }
          slot.requests.push(entry);
          slot.positions.push(entry.position);
          if (slot.batch) {
            slot.batch.positionIndices?.set(entry.position, slot.batch.positions.length);
            slot.batch.positions.push(entry.position);
            slot.batch.requests.push(entry);
            markSharedAncestors(entry.position);
            if (slot.batch.scope) {
              this.views?.signals?.widenShared(slot.batch.scope, entry.position);
            }
          } else fresh.push(entry);
          if (slot.ticket && !this.active?.has(slot.ticket)) {
            (this.active ??= new Set()).add(slot.ticket);
            if (this.pendingIndex) this.indexTicket(slot.ticket, this.pendingIndex);
          }
        } catch (cause) {
          entry.result = fieldFailure(cause);
        }
      }

      if (!this.rootPosition.dead && (this.deadlineMisses || deadlinePassed(this.deadline))) {
        for (const [key, slot] of misses) if (cache?.get(key) === slot) cache.delete(key);
        this.missDeadline(alive.map(entry => entry.position));
        this.abandonEntryOwners(alive);
        continue;
      }
      if (this.rootPosition.dead) {
        this.abandonEntryOwners(alive);
        continue;
      }
      if (misses.size && !this.rootPosition.dead) {
        const positions: Position[] = [];
        for (const slot of misses.values()) {
          for (const position of slot.positions) positions.push(position);
        }

        const owned: SignalScope[] = [];
        const batch: LoaderBatch<Context> = {
          requests: fresh,
          positions,
          signal: signalFor(positions, owned, this.resolverState()),
          scope: owned[0],
          remaining: misses.size,
        };
        for (const slot of misses.values()) slot.batch = batch;
        const finish = (key: unknown, slot: LoaderPending<Context>, value: unknown) => {
          if (cache?.get(key) === slot) {
            if (
              !this.finished &&
              !this.deadlineMisses &&
              !isFieldFailure(value) &&
              !isLazy(value) &&
              !batch.signal.aborted &&
              (!this.errors || slot.positions.some(isAlive))
            ) {
              cache.set(key, { value });
            } else cache.delete(key);
          }
          if (batch.positionIndices) {
            for (const position of slot.positions) {
              const index = batch.positionIndices.get(position);
              if (index === undefined) continue;
              const last = batch.positions.pop()!;
              batch.positionIndices.delete(position);
              if (index < batch.positions.length) {
                batch.positions[index] = last;
                batch.positionIndices.set(last, index);
              }
            }
          }
          slot.ticket = undefined;
          if (--batch.remaining === 0) this.releaseSignals(owned);
          for (const entry of slot.requests) entry.result = value;
          if (batch.positionIndices) this.publishLoaders(slot.requests);
          slot.requests.length = 0;
        };
        const fail = (cause: unknown) => {
          for (const [key, slot] of misses) finish(key, slot, fieldFailure(cause));
          if (!flush.collecting) this.publishLoaders(batch.requests);
        };
        try {
          const load = typeof source === 'function' ? source : source.batch;
          if (this.deadlineMisses || deadlinePassed(this.deadline)) {
            for (const [key, slot] of misses) if (cache?.get(key) === slot) cache.delete(key);
            this.releaseSignals(owned);
            this.missDeadline(positions);
            this.abandonEntryOwners(fresh);
            continue;
          }
          const values = load(keys, this.context, batch.signal);
          const ticket = this.settleLoader(
            values,
            positions,
            result => {
              if (!Array.isArray(result) || result.length !== misses.size) {
                quiet(result, 2);
                fail(new TypeError('A loader must return one result per key.'));
                return;
              }
              let index = 0;
              for (const [key, slot] of misses) {
                if (
                  this.finished ||
                  this.deadlineMisses ||
                  (this.errors !== undefined && !slot.positions.some(isAlive))
                ) {
                  if (!this.finished && this.deadlineMisses) this.missDeadline(slot.positions);
                  quietEntry(result, index++);
                  this.abandonEntryOwners(slot.requests);
                  slot.requests.length = 0;
                  finish(key, slot, undefined);
                  continue;
                }
                try {
                  const entry = result[index++];
                  if (this.rootPosition.dead) {
                    quiet(entry);
                    this.abandonEntryOwners(slot.requests);
                    slot.requests.length = 0;
                    finish(key, slot, undefined);
                  } else if (!pending(entry)) {
                    finish(key, slot, entry);
                  } else {
                    slot.ticket = this.settlePendingLoader(
                      entry,
                      slot.positions,
                      value => finish(key, slot, value),
                      cause => finish(key, slot, fieldFailure(cause)),
                      owned,
                    );
                  }
                } catch (cause) {
                  finish(key, slot, fieldFailure(cause));
                }
              }
              // NOTE(@kitten): Only pending rows can lose subscribers after distribution.
              if (batch.remaining) {
                positions.length = 0;
                const indices = (batch.positionIndices = new Map<Position, number>());
                for (const slot of misses.values()) {
                  if (slot.ticket) {
                    for (const position of slot.positions) {
                      indices.set(position, positions.length);
                      positions.push(position);
                    }
                  }
                }
              }
              if (!flush.collecting) this.publishLoaders(batch.requests);
            },
            fail,
            owned,
            2,
          );
          if (ticket) for (const slot of misses.values()) slot.ticket = ticket;
        } catch (cause) {
          if (!this.finished && deadlinePassed(this.deadline)) this.missDeadline(positions);
          fail(cause);
        }
      }
    }

    flush.collecting = false;
    this.publishLoaders(ordered);
    if (this.deadlineMisses) {
      const current = ordered.filter(entry => this.deadlineMisses!.has(entry.position));
      const positions = new Set(current.map(entry => entry.position));
      const previous = [...this.deadlineMisses].filter(position => !positions.has(position));
      this.deadlineMisses = new Set([...previous, ...positions]);
    }
  }

  private enqueueRecords(
    scope: SelectionScope,
    type: ObjectType,
    target: Target | Target[],
  ): Target[] {
    if (this.mode === DispatchMode.Cursor) {
      const ready = this.ready;
      const depth = (Array.isArray(target) ? target[0] : target).position.depth;
      if (ready) {
        if (ready.depth === depth && ready.scope === scope && ready.type === type) {
          appendRecords(flushWorkBatch(ready), target);
          return ready.records;
        }
      } else {
        const fields = scope instanceof RecipeScope ? scope.fields(type) : undefined;
        if (fields) {
          this.ready = createWork(depth, scope, type, recordsOf(target), fields);
          return this.ready.records;
        }
      }
      this.useQueue();
    }
    return this.queueRecords(scope, type, target);
  }

  private enqueueBatch(scope: SelectionScope, type: ObjectType, batch: ColumnBatch): void {
    if (this.mode === DispatchMode.Cursor && !this.ready) {
      const fields = scope instanceof RecipeScope ? scope.fields(type) : undefined;
      if (fields) {
        this.ready = createWork(batch.depth, scope, type, emptyTargets, fields, batch);
        return;
      }
    }
    this.useQueue();
    this.queueBatch(scope, type, batch);
  }

  private drainCursor(): void {
    while (this.ready) {
      if (this.rootPosition.dead) {
        this.ready = undefined;
        break;
      }
      this.checkDepthDeadline();
      const { fields, records, batch } = this.ready;
      this.ready = undefined;
      if (batch) {
        for (let i = 0; i < fields.length; i++) this.resolveBatchField(fields[i], batch);
      } else if (records.length === 1) {
        this.dispatchSingle(fields, records[0]);
      } else {
        for (let i = 0; i < fields.length; i++) this.resolveField(fields[i], records);
      }
      if (this.lazyQueue?.pending) this.drainLoaders();
    }
  }

  private canContinueDirectly(): boolean {
    return !this.ready && this.mode === DispatchMode.Cursor;
  }

  private useQueue(): void {
    if (this.mode !== DispatchMode.Cursor) return;
    this.mode = DispatchMode.Columns;
    const ready = this.ready;
    if (!ready) return;
    this.ready = undefined;
    if (ready.batch) this.queueBatch(ready.scope, ready.type, ready.batch);
    else this.queueRecords(ready.scope, ready.type, ready.records);
  }
}
