// @ref LLP 0009#field-plans
import {
  Kind,
  type Argument,
  type Directive,
  type Field,
  type Fragment,
  type FragmentSpread,
  type InputValueDefinition,
  type Operation,
  type SelectionSet,
  type Value,
  type VariableDefinition,
} from '@gqqql/ast';
import { requiresFragmentArguments, requiresIncrementalDelivery } from '@gqqql/ast/internal';
import {
  getField,
  hasPossibleType,
  rootType,
  schemaForUse,
  schemaProfile,
  type Field as SchemaField,
  type NamedType,
  type Object as ObjectType,
  type Schema,
} from '@gqqql/schema/internal';
import { EMPTY_VALUES, type ScalarHooks, type ValueMap } from '@gqqql/values';
import { builtinArguments, compileArgumentCoercion, InputPlan } from '@gqqql/values/internal';
import type { ErrorRecord } from '@gqqql/errors';
import type { ValidationDocument } from '@gqqql/validation';
import { fieldRecord, RecipeScope, recipeKey, type RecipeScopeIndex } from './operation-recipe';
import type { SelectionIndex } from './selection';
import { RequestScope, RequestScopeIndex } from './request-scope';
import { fieldShape, fieldShapes } from './request-field';

/** A problem selecting or preparing an operation for execution. */
export interface RequestProblem {
  readonly kind: 'execution-request';
  readonly message: string;
}

export function requestProblem(message: string): RequestProblem {
  return { kind: 'execution-request', message };
}

/** Checks for the `execution-request` marker on a thrown value. */
export function isRequestProblem(error: unknown): error is RequestProblem {
  return (
    typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    error.kind === 'execution-request'
  );
}

/** Selects the named operation or the only operation in a document. */
export function getOperation(
  document: ValidationDocument,
  operationName?: string | null,
): Operation {
  let operation: Operation | undefined;
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.Operation) continue;
    if (operationName != null) {
      if (definition.name === operationName) return definition;
    } else {
      if (operation) {
        throw requestProblem(
          'An operation name is required for a document with multiple operations.',
        );
      }
      operation = definition;
    }
  }
  if (operation) return operation;
  throw requestProblem(
    operationName == null ? 'The document has no operation.' : 'Unknown operation.',
  );
}

/** A selected field with its schema definition, response key and child selections. */
export interface FieldPlan {
  readonly name: string;
  readonly responseKey: string;
  readonly parentType: ObjectType;
  readonly definition: SchemaField;
  readonly namedReturnType: NamedType | undefined;
  readonly coordinate: string | undefined;
  readonly nullable: boolean;
  readonly node: Field;
  readonly mergedNodes?: readonly Field[];
  readonly children: SelectionScope | undefined;
}

export function streamSuppressed(field: FieldPlan): boolean | undefined {
  return (field as FieldPlan & { readonly streamSuppressed?: boolean }).streamSuppressed;
}

interface ScopeBranch {
  readonly set: SelectionSet;
  readonly condition: string | null;
  readonly fragment: string | undefined;
}

type CompiledSelection =
  | { readonly field: FieldPlan; readonly directives: readonly Directive[] }
  | { readonly unknownField: true; readonly directives: readonly Directive[] }
  | { readonly branch: ScopeBranch; readonly directives: readonly Directive[] };

/** Maps an ordered sequence of selection sets to its scope. */
export interface ScopeIndex {
  readonly rest: WeakMap<SelectionSet, ScopeIndex>;
  scope?: SelectionScope;
}

/** Selection sets grouped for evaluation against concrete object types. */
export interface SelectionScope {
  readonly sets: readonly SelectionSet[];
  readonly coordinate?: string;
  readonly sharing?: ScopeSharing;
  readonly concrete: WeakMap<ObjectType, WeakMap<SelectionSet, readonly CompiledSelection[]>>;
}

/** An operation with its schema, root selections and fragment definitions. */
export interface OperationPlan {
  readonly schema: Schema;
  readonly document: ValidationDocument;
  readonly operation: Operation;
  readonly rootType: ObjectType;
  readonly root: SelectionScope;
  readonly fragments: ReadonlyMap<string, Fragment>;
  readonly scopes: ScopeIndex;
  readonly hasFragmentArguments?: boolean;
  readonly delivery?: boolean;
  readonly directiveSchema?: Schema;
  readonly inputs?: InputPlan;
  readonly bindings?: FragmentBindings;
}

export function scopeFor(index: ScopeIndex, sets: readonly SelectionSet[]): SelectionScope {
  const recipe = (index as RecipeScopeIndex)[recipeKey];
  if (recipe) {
    const baked = recipe.program.read?.(sets);
    if (baked) return baked;
  }
  const local = index instanceof RequestScopeIndex ? index : undefined;
  if (local && sets.length === 1) {
    const set = sets[0];
    let scope = local.singles.get(set);
    if (!scope) local.singles.set(set, (scope = local.make(sets)));
    return scope;
  }
  for (const set of sets) {
    let next = index.rest.get(set);
    if (!next) index.rest.set(set, (next = { rest: new WeakMap() }));
    index = next;
  }

  return (index.scope ??= local ? local.make(sets) : { sets, concrete: new WeakMap() });
}

/** Builds a field selection plan for an operation without running resolvers. */
export function plan(
  schema: Schema,
  document: ValidationDocument,
  operationName?: string | null,
): OperationPlan {
  const active = schemaForUse(schema);
  return planOperation(
    active,
    document,
    getOperation(document, operationName),
    false,
    false,
    schemaProfile(active)?.incrementalDelivery === true,
  );
}

const emptyFragments: ReadonlyMap<string, Fragment> = new Map();

function reachableFeature(
  operation: Operation,
  fragments: ReadonlyMap<string, Fragment>,
  delivery: boolean,
): boolean {
  const seen = new Set<SelectionSet>();
  const pending = [operation.selectionSet];
  while (pending.length) {
    const set = pending.pop()!;
    if (seen.has(set)) continue;
    seen.add(set);
    for (const node of set.selections) {
      if (delivery && node.directives.some(d => d.name === 'defer' || d.name === 'stream')) {
        return true;
      }
      if (node.kind === Kind.FragmentSpread) {
        const fragment = fragments.get(node.name);
        if (!delivery && (node.arguments.length || fragment?.variables.length)) return true;
        if (fragment) pending.push(fragment.selectionSet);
      } else if (node.selectionSet) pending.push(node.selectionSet);
    }
  }
  return false;
}

export function planOperation(
  schema: Schema,
  document: ValidationDocument,
  operation: Operation,
  validated = false,
  indexed = false,
  checkDelivery = false,
  directiveSchema?: Schema,
): OperationPlan {
  const profile = schemaProfile(schema);
  let hasFragmentArguments =
    (!validated || profile?.fragmentArguments === true) && requiresFragmentArguments(document);
  if (hasFragmentArguments && profile?.fragmentArguments !== true) {
    throw requestProblem('Fragment arguments are disabled.');
  }

  const root = rootType(schema, operation.operation);
  if (!root) throw requestProblem('The schema has no ' + operation.operation + ' root.');

  let fragments: Map<string, Fragment> | undefined;
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.Fragment) continue;
    fragments ??= new Map();
    if (!fragments.has(definition.name)) fragments.set(definition.name, definition);
  }

  if (hasFragmentArguments && document.definitions.length > 1) {
    hasFragmentArguments = reachableFeature(operation, fragments ?? emptyFragments, false);
  }
  const delivery =
    checkDelivery &&
    requiresIncrementalDelivery(document) &&
    (document.definitions.length === 1 ||
      reachableFeature(operation, fragments ?? emptyFragments, true));
  const scopes =
    indexed && !delivery && !hasFragmentArguments && operation.operation === 'query'
      ? new RequestScopeIndex()
      : { rest: new WeakMap<SelectionSet, ScopeIndex>() };
  const rootScope =
    scopes instanceof RequestScopeIndex
      ? { sets: [operation.selectionSet], concrete: new WeakMap() }
      : scopeFor(scopes, [operation.selectionSet]);
  return {
    schema,
    document,
    operation,
    rootType: root,
    root: rootScope,
    fragments: fragments ?? emptyFragments,
    scopes,
    hasFragmentArguments,
    delivery,
    ...(delivery && directiveSchema && directiveSchema !== schema ? { directiveSchema } : {}),
  };
}

function fieldPlan(
  operation: OperationPlan,
  type: ObjectType,
  node: Field,
  definition: SchemaField,
  shapes = fieldShapes(operation.schema, type),
  variables?: ValueMap,
): FieldPlan {
  const shape = fieldShape(shapes, operation.schema, type, definition);
  const child = !node.selectionSet
    ? undefined
    : variables
      ? boundScope(operation.bindings!, [{ set: node.selectionSet, variables }], shape.coordinate)
      : scopeFor(operation.scopes, [node.selectionSet]);
  return fieldRecord(node, definition, type, shape, child);
}

export function appliesTo(schema: Schema, type: ObjectType, condition: string | null): boolean {
  return (
    condition === null ||
    condition === type.name ||
    hasPossibleType(schema.possibleTypes.get(condition), type)
  );
}

export function literal(
  value: Value | undefined,
  variables: Readonly<Record<string, unknown>>,
): unknown {
  if (!value) return undefined;
  return value.kind === Kind.Variable
    ? InputPlan.variable(variables, value.name)
    : value.kind === Kind.Boolean || value.kind === Kind.String
      ? value.value
      : undefined;
}

// @ref LLP 0009#field-plans
function condition(
  directives: readonly Directive[],
  variables: ValueMap,
  budget?: SelectionIndex,
  partialLocals?: ReadonlyMap<string, unknown>,
): boolean | null {
  budget?.charge(directives.length);
  let skip: unknown = false;
  let include: unknown = true;
  for (const directive of directives) {
    if (directive.name !== 'skip' && directive.name !== 'include') continue;
    budget?.charge(directive.arguments.length);
    let value: unknown;
    for (const arg of directive.arguments) {
      if (arg.name === 'if') {
        const input = arg.value;
        if (input.kind === Kind.Null) value = null;
        else if (input.kind === Kind.Variable && partialLocals?.has(input.name)) {
          value = partialLocals.get(input.name);
        } else value = literal(input, variables);
        break;
      }
    }
    if (directive.name === 'skip') skip = value;
    else include = value;
  }

  if (skip === null) return null;
  if (skip === true) return false;
  return include === null ? null : include === true || include === unknownVariable;
}

function allows(
  directives: readonly Directive[],
  variables: Readonly<Record<string, unknown>>,
  budget?: SelectionIndex,
): boolean {
  const allowed = condition(directives, variables, budget);
  if (allowed !== null) return allowed;
  if (budget) {
    budget.failed = true;
    return false;
  }
  throw new FragmentArgumentError({
    message: 'Expected a non-null input value.',
    extensions: { inputPath: ['if'] },
  });
}

export type CollectionStop = 'abort' | 'timeout' | undefined;
export const requestAborted = Symbol('GraphQL request aborted');

const coercionStopped = Symbol('coercionStopped');

export function guardedScalars(
  scalars: ReadonlyMap<string, ScalarHooks> | undefined,
  stopped: () => CollectionStop,
  onInvoke?: () => void,
): ReadonlyMap<string, ScalarHooks> | undefined {
  if (!scalars?.size) return scalars;

  return {
    size: scalars.size,
    get(name: string): ScalarHooks | undefined {
      const hooks = scalars.get(name);
      if (!hooks) return hooks;

      const wrapped = Object.create(hooks) as Record<string, unknown>;
      for (const key of ['coerceLiteral', 'coerceInput', 'coerceConstant'] as const) {
        Object.defineProperty(wrapped, key, {
          enumerable: true,
          configurable: true,
          get() {
            const fn = (hooks as Record<string, unknown>)[key];
            if (typeof fn !== 'function') return fn;
            return (...args: unknown[]) => {
              if (stopped()) throw coercionStopped;
              onInvoke?.();
              return Reflect.apply(fn, hooks, args);
            };
          },
        });
      }
      return wrapped;
    },
  } as unknown as ReadonlyMap<string, ScalarHooks>;
}

export function guardedInputs(
  inputs: InputPlan | undefined,
  stopped: () => CollectionStop,
): InputPlan | undefined {
  if (!inputs || !inputs.scalars?.size) return inputs;

  const guarded = Object.create(inputs) as InputPlan;
  Object.defineProperties(guarded, {
    scalars: { value: guardedScalars(inputs.scalars, stopped) },
    program: { value: inputs.program.bind(inputs) },
  });
  return guarded;
}

type DeferOutcome = { readonly active: boolean; readonly label: string | undefined } | undefined;
type DeferOutcomeCache = Map<Directive, Map<ValueMap, DeferOutcome | FragmentArgumentError>>;

function hasCustomDefer(operation: OperationPlan): boolean {
  if (!operation.delivery) return false;
  const activeSchema = operation.directiveSchema ?? operation.schema;
  const definition = activeSchema.directives.get('defer');
  return definition !== undefined && !builtinArguments(activeSchema, definition.arguments);
}

const stringIsWellFormed = (String.prototype as { isWellFormed?: (this: string) => boolean })
  .isWellFormed;

function isValidString(value: string): boolean {
  if (typeof stringIsWellFormed === 'function') return stringIsWellFormed.call(value);

  for (let index = 0; index < value.length; index++) {
    const first = value.charCodeAt(index);
    if (first < 0xd800 || first > 0xdfff) continue;
    if (first > 0xdbff || index + 1 >= value.length) return false;
    const second = value.charCodeAt(++index);
    if (second < 0xdc00 || second > 0xdfff) return false;
  }
  return true;
}

function isStandardDefer(args: readonly InputValueDefinition[]): boolean {
  if (args.length !== 2) return false;
  let hasIf = false;
  let hasLabel = false;
  for (const arg of args) {
    if (arg.name === 'if') {
      if (
        arg.type.kind !== Kind.NonNullType ||
        arg.type.type.kind !== Kind.NamedType ||
        arg.type.type.name !== 'Boolean' ||
        arg.defaultValue?.kind !== Kind.Boolean ||
        !arg.defaultValue.value
      ) {
        return false;
      }
      hasIf = true;
    } else if (arg.name === 'label') {
      if (
        arg.type.kind !== Kind.NamedType ||
        arg.type.name !== 'String' ||
        arg.defaultValue !== null
      ) {
        return false;
      }
      hasLabel = true;
    } else {
      return false;
    }
  }
  return hasIf && hasLabel;
}

function coerceDefer(
  operation: OperationPlan,
  directive: Directive,
  variables: ValueMap,
  inspection?: SelectionIndex,
  deferCache?: DeferOutcomeCache,
  stopped?: () => CollectionStop,
): DeferOutcome {
  if (!operation.delivery) return undefined;

  const activeSchema = operation.directiveSchema ?? operation.schema;
  const definition = activeSchema.directives.get('defer');
  if (!definition) return undefined;

  if (isStandardDefer(definition.arguments)) {
    let active = true;
    let label: string | undefined;
    let matched = true;
    for (const arg of directive.arguments) {
      if (arg.name === 'if') {
        if (arg.value.kind === Kind.Boolean) active = arg.value.value;
        else if (arg.value.kind === Kind.Variable) {
          const val = InputPlan.variable(variables, arg.value.name);
          if (val === undefined) active = true;
          else if (typeof val === 'boolean') active = val;
          else {
            matched = false;
            break;
          }
        } else {
          matched = false;
          break;
        }
      } else if (arg.name === 'label') {
        if (arg.value.kind === Kind.String) {
          if (isValidString(arg.value.value)) label = arg.value.value;
          else {
            matched = false;
            break;
          }
        } else if (arg.value.kind === Kind.Null) label = undefined;
        else if (arg.value.kind === Kind.Variable) {
          const val = InputPlan.variable(variables, arg.value.name);
          if (val === undefined || val === null) label = undefined;
          else if (typeof val === 'string' && isValidString(val)) label = val;
          else {
            matched = false;
            break;
          }
        } else {
          matched = false;
          break;
        }
      } else {
        matched = false;
        break;
      }
    }
    if (matched) return { active, label };
  }

  const custom = !builtinArguments(activeSchema, definition.arguments);
  if (inspection && custom) return { active: true, label: undefined };

  let byScope = deferCache?.get(directive);
  if (byScope?.has(variables)) {
    const known = byScope.get(variables);
    if (known instanceof FragmentArgumentError) throw known;
    return known;
  }

  const inputs = operation.bindings?.inputs ?? operation.inputs;
  const result = compileArgumentCoercion(
    activeSchema,
    definition.arguments,
    directive.arguments,
    custom && stopped ? guardedInputs(inputs, stopped) : inputs,
  ).coerce(variables);
  if (custom && stopped?.()) return undefined;
  if (!result.ok && inspection) {
    inspection.failed = true;
    return { active: true, label: undefined };
  }

  const outcome = result.ok
    ? {
        active: result.value.if !== false,
        label: typeof result.value.label === 'string' ? result.value.label : undefined,
      }
    : new FragmentArgumentError(result.error);
  if (deferCache) {
    if (!byScope) deferCache.set(directive, (byScope = new Map()));
    byScope.set(variables, outcome);
  }
  if (outcome instanceof FragmentArgumentError) throw outcome;
  return outcome;
}

export interface DeferredSelection {
  readonly scope: SelectionScope;
  readonly label: string | undefined;
  readonly directive?: Directive;
}

export interface IncrementalSelection {
  readonly fields: readonly FieldPlan[];
  readonly deferred: readonly DeferredSelection[];
  readonly overlap?: OverlapSelection;
}

// @ref LLP 0010#overlapping-fragments
export interface KeyIndex<Value> {
  after?: Map<unknown, KeyIndex<Value>>;
  value?: Value;
}

export function indexAt<Value>(index: KeyIndex<Value>, keys: readonly unknown[]): KeyIndex<Value> {
  let found = index;
  for (const key of keys) {
    const after = (found.after ??= new Map());
    let next = after.get(key);
    if (!next) after.set(key, (next = {}));
    found = next;
  }
  return found;
}

// @ref LLP 0010#overlapping-fragments
export class DeferUsage {
  readonly depth: number;
  scopes?: KeyIndex<SelectionScope>;
  nested?: DeferUsage[];
  private readonly skip: DeferUsage | undefined;

  constructor(readonly parent: DeferUsage | undefined) {
    this.depth = parent ? parent.depth + 1 : 0;
    const near = parent?.skip;
    const far = near?.skip;
    this.skip = far && parent!.depth - near.depth === near.depth - far.depth ? far : parent;
  }

  within(outer: DeferUsage | undefined): boolean {
    if (!outer) return true;

    let current: DeferUsage = this;
    while (current.depth > outer.depth) {
      current = current.skip!.depth < outer.depth ? current.parent! : current.skip!;
    }
    return current === outer;
  }
}

// @ref LLP 0010#overlapping-fragments
export type DeferUsages = Pick<DeferUsage, 'nested'>;

export type FragmentHosts = ReadonlyMap<DeferUsage, DeferUsage | undefined>;

// @ref LLP 0010#overlapping-fragments
interface ScopeSharing {
  readonly usages: readonly (DeferUsage | undefined)[];
  readonly current: readonly DeferUsage[];
}

export interface OverlapGroup {
  readonly usages: readonly DeferUsage[];
  readonly fields: readonly FieldPlan[];
  readonly failure?: FragmentArgumentError;
  readonly coordinate?: string;
}

// @ref LLP 0010#overlapping-fragments
export interface OverlapSelection {
  readonly enclosing: readonly DeferUsage[];
  readonly usages: readonly { readonly usage: DeferUsage; readonly label: string | undefined }[];
  readonly groups: readonly OverlapGroup[];
  readonly coerced?: CoercedFragments;
}

interface CoercedFragments {
  readonly defers: DeferOutcomeCache | undefined;
  readonly spreads: FragmentBindings['prepared'];
}

class DirectSchedule extends WeakMap<SelectionSet, readonly CompiledSelection[]> {
  constructor(
    set: SelectionSet,
    readonly fields: readonly FieldPlan[],
  ) {
    super();
    this.set(set, []);
  }

  override get(set: SelectionSet): readonly CompiledSelection[] | undefined {
    let items = super.get(set);
    if (items?.length === 0) {
      this.set(
        set,
        (items = this.fields.map(field => ({ field, directives: field.node.directives }))),
      );
    }
    return items;
  }
}

export function collectFields(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
  variables: ValueMap,
  requireKnownFields = false,
  deferred?: DeferredSelection[],
  incremental = deferred !== undefined,
  inspection?: SelectionIndex,
  prepareSiblings = false,
  ignoreDefer = false,
  deferCache?: DeferOutcomeCache,
  stopped?: (pollClock?: boolean) => CollectionStop,
): readonly FieldPlan[] {
  let immediate = inspection?.fields.partition && !scope.sharing ? scope : undefined;
  if (inspection) {
    inspection.failed = false;
    inspection.charge(scope.sets.length);
  }
  if (scope instanceof RecipeScope) {
    if (!incremental && !requireKnownFields) {
      inspection?.charge(scope.groups.length);
      const prepared = scope.fields(type);
      if (prepared) return prepared;
      if (!inspection && scope.conditional) {
        const group = scope.conditional.find(group => group.type === type);
        if (group) {
          return group.fields.filter(
            field => !field.node.directives.length || allows(field.node.directives, variables),
          );
        }
      }
    }
  }
  const bindings = operation.bindings;
  const local = scope instanceof RequestScope ? scope : undefined;
  if (!(scope instanceof RecipeScope) && !bindings && scope.sets.length === 1) {
    const concrete = local ? local.compiled : scope.concrete;
    const scheduled = concrete?.get(type);
    if (scheduled instanceof DirectSchedule) return scheduled.fields;
  }
  const customDefer = stopped !== undefined && hasCustomDefer(operation);
  let stoppedReason: CollectionStop;
  const checkStop = stopped
    ? (pollClock = false): CollectionStop => (stoppedReason ??= stopped(pollClock))
    : undefined;
  const entries = bindings && entriesFor(bindings, scope);
  const fields: FieldPlan[] = [];
  let indexes: Map<string, number> | undefined;
  let duplicates: Map<number, FieldPlan[]> | undefined;
  let visited: Set<string> | undefined;
  let visitedDefers: Set<Directive> | undefined;
  let pending: { set: SelectionSet; variables: ValueMap; index: number }[] | undefined;
  const shapes = fieldShapes(operation.schema, type);
  for (let entry = 0; entry < scope.sets.length; entry++) {
    let set = scope.sets[entry];
    let currentVariables = entries?.[entry].variables ?? variables;
    let nodes = set.selections;
    inspection?.charge(nodes.length);
    let index = 0;
    if (bindings) {
      visited = undefined;
      visitedDefers = undefined;
    }
    for (;;) {
      if (index === nodes.length) {
        const parent = pending?.pop();
        if (!parent) break;
        ({ set, variables: currentVariables, index } = parent);
        nodes = set.selections;
        continue;
      }
      const node = nodes[index++];
      if (node.kind === Kind.Field) {
        if (
          !prepareSiblings &&
          node.directives.length &&
          !allows(node.directives, currentVariables, inspection)
        ) {
          continue;
        }

        const definition = getField(operation.schema, type, node.name);
        if (!definition) {
          if (requireKnownFields) {
            throw requestProblem(
              'Undefined subscription root field "' + type.name + '.' + node.name + '".',
            );
          }
          continue;
        }
        const field = fieldPlan(
          operation,
          type,
          node,
          definition,
          shapes,
          bindings && currentVariables,
        );
        bindings?.fields.set(field, currentVariables);
        const key = field.responseKey;
        let slot = 0;
        if (indexes) slot = indexes.get(key) ?? fields.length;
        else {
          while (slot < fields.length && fields[slot].responseKey !== key) slot++;
          if (slot === fields.length && slot === 8) {
            indexes = new Map();
            for (let i = 0; i < fields.length; i++) indexes.set(fields[i].responseKey, i);
          }
        }
        if (slot === fields.length) {
          indexes?.set(key, slot);
          fields.push(field);
        } else {
          duplicates ??= new Map();
          const group = duplicates.get(slot);
          if (group) group.push(field);
          else duplicates.set(slot, [fields[slot], field]);
        }
        continue;
      }
      if (node.directives.length && !allows(node.directives, currentVariables, inspection)) {
        continue;
      }

      const fragment =
        node.kind === Kind.FragmentSpread ? operation.fragments.get(node.name) : undefined;
      if (node.kind === Kind.FragmentSpread && !fragment) continue;

      const target = node.kind === Kind.InlineFragment ? node : fragment!;
      if (!appliesTo(operation.schema, type, target.typeCondition)) continue;

      const defer =
        !ignoreDefer && operation.delivery && node.directives.length
          ? node.directives.find(directive => directive.name === 'defer')
          : undefined;
      let coerced: DeferOutcome;
      if (defer) {
        if (checkStop && checkStop(customDefer) === 'abort') {
          if (deferred) deferred.length = 0;
          return [];
        }
        if (stoppedReason !== 'timeout') {
          inspection?.charge(defer.arguments.length);
          coerced = coerceDefer(
            operation,
            defer,
            currentVariables,
            inspection,
            deferCache,
            customDefer ? () => checkStop!(true) : undefined,
          );
          if (customDefer) {
            const after = checkStop!(true);
            if (after === 'abort') {
              if (deferred) deferred.length = 0;
              return [];
            }
            if (after === 'timeout') coerced = undefined;
          }
        }
      }
      const active = coerced?.active === true;
      if (active) immediate = undefined;
      if (node.kind === Kind.FragmentSpread && visited?.has(node.name)) continue;

      const staged = deferred && active;
      if (staged && visitedDefers?.has(defer!)) continue;

      const customFragment =
        checkStop !== undefined &&
        bindings !== undefined &&
        node.kind === Kind.FragmentSpread &&
        !inspection &&
        fragment!.variables.length > 0 &&
        !builtinArguments(operation.schema, fragment!.variables);
      if (
        checkStop !== undefined &&
        bindings !== undefined &&
        node.kind === Kind.FragmentSpread &&
        !inspection &&
        checkStop(customFragment) === 'abort'
      ) {
        if (deferred) deferred.length = 0;
        return [];
      }
      let nextVariables: ValueMap;
      if (bindings && node.kind === Kind.FragmentSpread) {
        if (inspection) {
          nextVariables = inspection.directiveVariables(
            bindings,
            node,
            fragment!,
            currentVariables,
          );
        } else if (stoppedReason === 'timeout') {
          nextVariables = timeoutFragmentVariables(
            operation,
            node,
            fragment!,
            currentVariables,
            customFragment,
          );
        } else {
          nextVariables = fragmentVariables(
            operation,
            node,
            fragment!,
            currentVariables,
            customFragment ? () => checkStop(true) : undefined,
          );
          if (customFragment && checkStop(true) === 'abort') {
            if (deferred) deferred.length = 0;
            return [];
          }
        }
      } else {
        nextVariables = currentVariables;
      }
      if (staged && stoppedReason !== 'timeout') {
        (visitedDefers ??= new Set()).add(defer!);
        deferred.push({
          scope: bindings
            ? boundScope(
                bindings,
                [{ set: target.selectionSet, variables: nextVariables }],
                scope.coordinate,
              )
            : scopeFor(operation.scopes, [target.selectionSet]),
          label: coerced!.label,
          directive: defer,
        });
      } else {
        if (node.kind === Kind.FragmentSpread) (visited ??= new Set()).add(node.name);
        (pending ??= []).push({ set, variables: currentVariables, index });
        set = target.selectionSet;
        nodes = set.selections;
        inspection?.charge(nodes.length);
        currentVariables = nextVariables;
        index = 0;
      }
    }
  }

  if (duplicates) {
    for (const [slot, group] of duplicates) {
      fields[slot] = mergeFields(operation, group, incremental || !!immediate);
    }
  }
  if (immediate && !stoppedReason && !inspection!.failed) {
    inspection!.fields.storePartition(immediate, type, { fields, deferred: [] });
  }
  return fields;
}

// @ref LLP 0010#overlapping-fragments
interface SharedSet extends ScopedSet {
  readonly usage: DeferUsage | undefined;
}

// @ref LLP 0010#overlapping-fragments
function sharedSets(
  { bindings }: OperationPlan,
  fields: readonly FieldPlan[],
  usages: readonly (DeferUsage | undefined)[],
): SharedSet[] {
  const selected: KeyIndex<Set<DeferUsage | undefined>> = {};
  const sets: SharedSet[] = [];
  for (const [index, { children }] of fields.entries()) {
    if (!children) continue;

    const usage = usages[index];
    const entries = bindings && entriesFor(bindings, children);
    for (let index = 0; index < children.sets.length; index++) {
      const set = children.sets[index];
      const variables = entries?.[index].variables ?? EMPTY_VALUES;
      (indexAt(selected, [set, variables]).value ??= new Set()).add(usage);
      sets.push({ set, variables, usage });
    }
  }
  return sets.filter(
    ({ set, variables, usage }) =>
      !usage || !isCovered(usage, indexAt(selected, [set, variables]).value!),
  );
}

// @ref LLP 0010#overlapping-fragments
function sharedScope(
  { bindings, scopes }: OperationPlan,
  shared: readonly SharedSet[],
  current: readonly DeferUsage[],
  coordinate: string | undefined,
): SelectionScope {
  const sets = shared.map(({ set }) => set);
  const usages = shared.map(({ usage }) => usage);
  if (current.length < 2 && usages.every(usage => usage === current[0])) {
    return bindings ? boundScope(bindings, shared, coordinate) : scopeFor(scopes, sets);
  }

  const owner = usages.find(usage => usage)!;
  const keys = shared.flatMap(({ set, variables, usage }) => [set, variables, usage]);
  const known = indexAt((owner.scopes ??= {}), [coordinate, ...current, ...keys]);
  if (!known.value) {
    known.value = { sets, coordinate, concrete: new WeakMap(), sharing: { usages, current } };
    bindings?.scopes.set(known.value, shared);
  }
  return known.value;
}

function mergeFields(
  operation: OperationPlan,
  fields: readonly FieldPlan[],
  incremental: boolean,
  shared?: { readonly children: SelectionScope | undefined },
): FieldPlan {
  const first = fields[0];
  const mergedNodes = shared
    ? fields.flatMap(field => field.mergedNodes ?? field.node)
    : fields.map(field => field.node);
  const children = !first.children
    ? undefined
    : shared
      ? shared.children
      : operation.bindings
        ? boundScope(
            operation.bindings,
            fields.flatMap(field =>
              field.children ? entriesFor(operation.bindings!, field.children) : [],
            ),
            first.coordinate,
          )
        : scopeFor(
            operation.scopes,
            mergedNodes.flatMap(node => (node.selectionSet ? [node.selectionSet] : [])),
          );
  const merged = fieldRecord(
    first.node,
    first.definition,
    first.parentType,
    first,
    children,
    mergedNodes,
    incremental || undefined,
  );
  if (operation.bindings) {
    operation.bindings.fields.set(
      merged,
      scopedVariables(operation, first, operation.bindings.variables),
    );
  }
  return merged;
}

export function directScopeFields(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
): readonly FieldPlan[] | undefined {
  if (operation.bindings) return;
  if (scope instanceof RecipeScope) return scope.fields(type);
  if (scope.sets.length !== 1) return;

  const set = scope.sets[0];
  for (const node of set.selections) {
    if (node.kind !== Kind.Field || node.directives.length) return;
  }

  const concrete = scope.concrete;
  const scheduled = concrete.get(type);
  if (scheduled instanceof DirectSchedule) return scheduled.fields;

  const fields = collectFields(operation, scope, type, EMPTY_VALUES);
  if (fields.length !== set.selections.length) return;
  concrete.set(type, new DirectSchedule(set, fields));
  return fields;
}

export function rootFieldSchedule(operation: OperationPlan): FieldPlan | undefined {
  if (operation.bindings) return;

  const scope = operation.root;
  const type = operation.rootType;
  if (scope instanceof RecipeScope) {
    const fields = scope.fields(type);
    return fields?.length === 1 ? fields[0] : undefined;
  }
  const set = operation.operation.selectionSet;
  const nodes = set.selections;
  const node = nodes[0];
  if (nodes.length !== 1 || node?.kind !== Kind.Field || node.directives.length) return;

  const concrete = scope.concrete;
  const scheduled = concrete.get(type);
  if (scheduled instanceof DirectSchedule) return scheduled.fields[0];

  const definition = getField(operation.schema, type, node.name);
  if (!definition) return;

  const field = fieldPlan(operation, type, node, definition);
  concrete.set(type, new DirectSchedule(set, [field]));
  return field;
}

const unknownVariable = Symbol();

function buildPartialLocals(
  schema: Schema,
  fragment: Fragment,
  spread: FragmentSpread,
  callerVariables: ValueMap,
  callerPartial?: ReadonlyMap<string, unknown>,
): Map<string, unknown> {
  const locals = new Map<string, unknown>();
  const suppliedByName = new Map(spread.arguments.map(item => [item.name, item]));
  for (const definition of fragment.variables) {
    if (!builtinArguments(schema, [definition])) {
      locals.set(definition.name, unknownVariable);
      continue;
    }

    const supplied = suppliedByName.get(definition.name);
    const probeVars =
      callerPartial && supplied
        ? partialVariables(callerVariables, callerPartial, [supplied])
        : callerVariables;
    if (!probeVars) {
      locals.set(definition.name, unknownVariable);
      continue;
    }

    const coerced = compileArgumentCoercion(
      schema,
      [definition],
      supplied ? [supplied] : [],
    ).coerce(probeVars);
    locals.set(definition.name, coerced.ok ? coerced.value[definition.name] : unknownVariable);
  }
  return locals;
}

function hasDefiniteArgumentFailure(
  schema: Schema,
  definitions: readonly (InputValueDefinition | VariableDefinition)[],
  args: readonly Argument[],
  base: ValueMap,
  partial?: ReadonlyMap<string, unknown>,
): boolean {
  const suppliedByName = new Map(args.map(arg => [arg.name, arg]));
  for (const definition of definitions) {
    if (!builtinArguments(schema, [definition])) continue;

    const supplied = suppliedByName.get(definition.name);
    const probeVars = partial && supplied ? partialVariables(base, partial, [supplied]) : base;
    if (!probeVars) continue;

    const result = compileArgumentCoercion(schema, [definition], supplied ? [supplied] : []).coerce(
      probeVars,
    );
    if (!result.ok) return true;
  }
  return false;
}

function partialVariables(
  base: ValueMap,
  partial: ReadonlyMap<string, unknown>,
  args: readonly { readonly value: Value }[],
): ValueMap | undefined {
  const define = (target: Record<string, unknown>, key: string, value: unknown) => {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true });
  };
  const merged: Record<string, unknown> = {};
  const stack: Value[] = [];
  for (const arg of args) stack.push(arg.value);
  while (stack.length) {
    const current = stack.pop()!;
    if (current.kind === Kind.Variable) {
      const name = current.name;
      if (partial.has(name)) {
        const value = partial.get(name);
        if (value === unknownVariable) return undefined;
        if (value !== undefined) define(merged, name, value);
      } else {
        const value = InputPlan.variable(base, name);
        if (value !== undefined) define(merged, name, value);
      }
    } else if (current.kind === Kind.List) {
      for (const item of current.items) stack.push(item);
    } else if (current.kind === Kind.Object) {
      for (const field of current.fields) stack.push(field.value);
    }
  }

  return merged;
}

function timeoutFragmentVariables(
  operation: OperationPlan,
  spread: FragmentSpread,
  fragment: Fragment,
  caller: ValueMap,
  customFragment: boolean,
): ValueMap {
  const bindings = operation.bindings!;
  if (!fragment.variables.length) return bindings.variables;

  const reused = bindings.prepared?.get(spread)?.get(caller);
  if (reused && !(reused instanceof FragmentArgumentError)) return reused;

  if (!customFragment) {
    const coerced = bindings.inputs
      .arguments(operation.schema, spread, fragment.variables)
      .coerce(caller);
    if (coerced.ok) {
      return bindings.inputs.fragmentScope(fragment.variables, bindings.variables, coerced.value);
    }
  }

  const partial = buildPartialLocals(operation.schema, fragment, spread, caller);
  const locals: Record<string, unknown> = {};
  for (const [name, value] of partial) {
    if (value !== unknownVariable && value !== undefined) {
      Object.defineProperty(locals, name, { value, enumerable: true, configurable: true });
    }
  }

  return bindings.inputs.fragmentScope(fragment.variables, bindings.variables, locals);
}

function probeDeferredGroup(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
  variables: ValueMap,
): { readonly keys: readonly string[]; readonly hasLiveWork: boolean } {
  const bindings = operation.bindings;
  const entries = bindings ? entriesFor(bindings, scope) : undefined;
  const activeSchema = operation.directiveSchema ?? operation.schema;
  const deferDefinition = operation.delivery ? activeSchema.directives.get('defer') : undefined;
  const deferBuiltin =
    deferDefinition !== undefined && builtinArguments(activeSchema, deferDefinition.arguments);
  const keys: string[] = [];
  const seenKeys = new Set<string>();
  let hasLiveWork = false;
  let visited: Set<string> | undefined;
  let pending:
    | {
        set: SelectionSet;
        variables: ValueMap;
        partial: ReadonlyMap<string, unknown> | undefined;
        index: number;
      }[]
    | undefined;

  for (
    let entryIndex = 0;
    entryIndex < (entries ? entries.length : scope.sets.length);
    entryIndex++
  ) {
    let set = entries ? entries[entryIndex].set : scope.sets[entryIndex];
    let currentVariables = entries ? entries[entryIndex].variables : variables;
    let currentPartial: ReadonlyMap<string, unknown> | undefined;
    let nodes = set.selections;
    let index = 0;
    if (bindings) visited = undefined;

    while (true) {
      if (index === nodes.length) {
        if (!pending || pending.length === 0) break;

        const frame = pending.pop()!;
        set = frame.set;
        currentVariables = frame.variables;
        currentPartial = frame.partial;
        nodes = set.selections;
        index = frame.index;
        continue;
      }

      const node = nodes[index++];
      if (node.directives.length) {
        const allowed = condition(node.directives, currentVariables, undefined, currentPartial);
        if (allowed === null) hasLiveWork = true;
        if (!allowed) continue;
      }
      if (node.kind === Kind.Field) {
        if (!getField(operation.schema, type, node.name)) continue;

        const key = node.alias ?? node.name;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          keys.push(key);
        }
        continue;
      }

      const fragment =
        node.kind === Kind.FragmentSpread ? operation.fragments.get(node.name) : undefined;
      if (node.kind === Kind.FragmentSpread && !fragment) continue;

      const target = node.kind === Kind.InlineFragment ? node : fragment!;
      if (!appliesTo(operation.schema, type, target.typeCondition)) continue;

      const defer =
        deferDefinition && node.directives.length
          ? node.directives.find(directive => directive.name === 'defer')
          : undefined;
      if (defer) {
        if (
          hasDefiniteArgumentFailure(
            activeSchema,
            deferDefinition!.arguments,
            defer.arguments,
            currentVariables,
            currentPartial,
          )
        ) {
          hasLiveWork = true;
          continue;
        }
        if (!deferBuiltin) {
          hasLiveWork = true;
        } else {
          const probeVars = currentPartial
            ? partialVariables(currentVariables, currentPartial, defer.arguments)
            : currentVariables;
          if (!probeVars) hasLiveWork = true;
        }
      }

      if (node.kind === Kind.FragmentSpread && visited?.has(node.name)) continue;

      let nextVariables = currentVariables;
      let nextPartial = currentPartial;
      if (bindings && node.kind === Kind.FragmentSpread) {
        if (!fragment!.variables.length) {
          nextVariables = bindings.variables;
          nextPartial = undefined;
        } else if (
          hasDefiniteArgumentFailure(
            operation.schema,
            fragment!.variables,
            node.arguments,
            currentVariables,
            currentPartial,
          )
        ) {
          hasLiveWork = true;
          continue;
        } else if (builtinArguments(operation.schema, fragment!.variables)) {
          const probeVars = currentPartial
            ? partialVariables(currentVariables, currentPartial, node.arguments)
            : currentVariables;
          if (!probeVars) {
            hasLiveWork = true;
            nextVariables = bindings.variables;
            nextPartial = buildPartialLocals(
              operation.schema,
              fragment!,
              node,
              currentVariables,
              currentPartial,
            );
          } else {
            const coerced = bindings.inputs
              .arguments(operation.schema, node, fragment!.variables)
              .coerce(probeVars);
            if (coerced.ok) {
              nextVariables = bindings.inputs.fragmentScope(
                fragment!.variables,
                bindings.variables,
                coerced.value,
              );
              nextPartial = undefined;
            } else {
              hasLiveWork = true;
              continue;
            }
          }
        } else {
          hasLiveWork = true;
          nextVariables = bindings.variables;
          nextPartial = buildPartialLocals(
            operation.schema,
            fragment!,
            node,
            currentVariables,
            currentPartial,
          );
        }
      }

      if (node.kind === Kind.FragmentSpread) (visited ??= new Set()).add(node.name);
      (pending ??= []).push({
        set,
        variables: currentVariables,
        partial: currentPartial,
        index,
      });
      set = target.selectionSet;
      nodes = set.selections;
      currentVariables = nextVariables;
      currentPartial = nextPartial;
      index = 0;
    }
  }

  return { keys, hasLiveWork };
}

export function collectIncrementalFields(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
  variables: Readonly<Record<string, unknown>>,
  stopped?: (pollClock?: boolean) => CollectionStop,
  inline = false,
  coerced?: CoercedFragments,
  hosts?: FragmentHosts,
  usages?: DeferUsages,
): IncrementalSelection {
  const customDefer = hasCustomDefer(operation);
  const deferCache = customDefer ? (coerced?.defers ?? new Map()) : undefined;
  const bindings = operation.bindings;
  const temporaryPrepared = bindings !== undefined && !bindings.prepared;
  if (temporaryPrepared) bindings.prepared = coerced?.spreads ?? new WeakMap();
  let stop: CollectionStop;
  const trackStop = stopped
    ? (pollClock = false): CollectionStop => (stop ??= stopped(pollClock))
    : undefined;
  try {
    if (scope.sharing) {
      const shared =
        collectOverlap(
          operation,
          scope,
          type,
          variables,
          inline,
          deferCache,
          trackStop,
          hosts,
          usages,
        ) ?? collectOverlap(operation, scope, type, variables, true, deferCache, trackStop)!;
      return stop === 'abort' ? { fields: [], deferred: [] } : shared;
    }
    const deferred: DeferredSelection[] | undefined = inline ? undefined : [];
    const fields = collectFields(
      operation,
      scope,
      type,
      variables,
      false,
      deferred,
      true,
      undefined,
      false,
      false,
      deferCache,
      trackStop,
    );
    if (stop === 'abort') return { fields: [], deferred: [] };
    if (stop === 'timeout') {
      return {
        fields: deferred?.length
          ? collectFields(
              operation,
              scope,
              type,
              variables,
              false,
              undefined,
              true,
              undefined,
              false,
              false,
              deferCache,
              trackStop,
            )
          : fields,
        deferred: [],
      };
    }
    if (!deferred?.length) return { fields, deferred: deferred ?? [] };

    const keys = new Set(fields.map(field => field.responseKey));
    const remaining: DeferredSelection[] = [];
    for (const selection of deferred) {
      const group = probeDeferredGroup(operation, selection.scope, type, variables);
      if (!group.keys.length && !group.hasLiveWork) continue;
      for (const key of group.keys) {
        if (keys.has(key)) {
          const overlap = collectOverlap(
            operation,
            scope,
            type,
            variables,
            false,
            deferCache,
            trackStop,
            undefined,
            usages,
          );
          if (stop === 'abort') return { fields: [], deferred: [] };
          if (overlap && stop !== 'timeout') return overlap;

          const merged = collectFields(
            operation,
            scope,
            type,
            variables,
            false,
            undefined,
            true,
            undefined,
            false,
            false,
            deferCache,
            trackStop,
          );
          if (stop === 'abort') return { fields: [], deferred: [] };
          return { fields: merged, deferred: [] };
        }
        keys.add(key);
      }
      remaining.push(selection);
    }

    return { fields, deferred: remaining };
  } finally {
    if (temporaryPrepared) bindings.prepared = undefined;
  }
}

const maxOverlapBranches = 64;
const initialSharing: ScopeSharing = { usages: [undefined], current: [] };

interface OverlapBranch {
  readonly usage: DeferUsage | undefined;
  readonly label?: string;
  readonly scope: SelectionScope;
}

function overlapBranches(
  operation: OperationPlan,
  scope: SelectionScope,
  sharing: ScopeSharing,
  hosts: FragmentHosts | undefined,
): OverlapBranch[] {
  if (sharing === initialSharing) return [{ usage: undefined, scope }];

  const indexes = new Map<DeferUsage | undefined, number[]>();
  for (let index = 0; index < sharing.usages.length; index++) {
    const selected = sharing.usages[index];
    const usage = selected && hosts ? hosts.get(selected) : selected;
    const found = indexes.get(usage);
    if (found) found.push(index);
    else indexes.set(usage, [index]);
  }

  const { bindings } = operation;
  const entries = bindings && entriesFor(bindings, scope);
  return Array.from(indexes, ([usage, found]) => ({
    usage,
    scope: bindings
      ? boundScope(
          bindings,
          found.map(index => entries![index]),
          scope.coordinate,
        )
      : scopeFor(
          operation.scopes,
          found.map(index => scope.sets[index]),
        ),
  }));
}

function isCovered(usage: DeferUsage, selected: ReadonlySet<DeferUsage | undefined>): boolean {
  for (const outer of selected) if (outer !== usage && usage.within(outer)) return true;
  return false;
}

function isReferenced(usage: DeferUsage, referenced: readonly DeferUsage[]): boolean {
  for (const inner of referenced) if (inner.within(usage)) return true;
  return false;
}

// @ref LLP 0010#overlapping-fragments
interface UsageNames {
  readonly root: DeferUsages;
  readonly referenced: readonly DeferUsage[];
  readonly known: Map<DeferUsage, DeferUsage>;
  readonly numbers: Map<DeferUsage | undefined, number>;
}

function nameUsage(names: UsageNames, usage: DeferUsage): DeferUsage {
  const known = names.known.get(usage);
  if (known) return known;

  const parent = usage.parent && nameUsage(names, usage.parent);
  const siblings = ((parent ?? names.root).nested ??= []);
  let number = names.numbers.get(parent) ?? 0;
  while (siblings[number] && isReferenced(siblings[number], names.referenced)) number++;
  const name = (siblings[number] ??= new DeferUsage(parent));
  names.numbers.set(parent, number + 1);
  names.known.set(usage, name);
  return name;
}

function owningUsages(usages: readonly (DeferUsage | undefined)[]): readonly DeferUsage[] {
  const selected = new Set(usages);
  const owners: DeferUsage[] = [];
  if (selected.has(undefined)) return owners;
  for (const usage of selected) if (!isCovered(usage!, selected)) owners.push(usage!);
  return owners;
}

function sameUsages(left: readonly DeferUsage[], right: readonly DeferUsage[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

// @ref LLP 0010#overlapping-fragments
function collectOverlap(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
  variables: ValueMap,
  inline: boolean,
  deferCache: DeferOutcomeCache | undefined,
  stopped: ((pollClock?: boolean) => CollectionStop) | undefined,
  hosts?: FragmentHosts,
  root: DeferUsages = {},
): IncrementalSelection | undefined {
  const sharing = scope.sharing ?? initialSharing;
  const { current } = sharing;
  const branches = overlapBranches(operation, scope, sharing, hosts);
  const existing = branches.length;
  const enclosing = branches.flatMap(({ usage }) => usage ?? []);
  const failures: { usage: DeferUsage; failure: FragmentArgumentError; coordinate?: string }[] = [];
  const grouped: KeyIndex<FieldPlan[]> = {};
  const slots = new Map<
    string,
    { fields: FieldPlan[]; usages: (DeferUsage | undefined)[]; sets?: SharedSet[] }
  >();
  const { bindings } = operation;
  const nested = new Map<
    Directive,
    { readonly parent: DeferUsage | undefined; readonly variables: ValueMap | undefined }[]
  >();
  if (!inline && existing > maxOverlapBranches) return undefined;

  for (let index = 0; index < branches.length; index++) {
    const { usage, scope } = branches[index];
    const deferred: DeferredSelection[] | undefined = inline ? undefined : [];
    let fields: readonly FieldPlan[];
    try {
      fields = collectFields(
        operation,
        scope,
        type,
        variables,
        false,
        deferred,
        true,
        undefined,
        false,
        false,
        deferCache,
        stopped,
      );
    } catch (error) {
      if (!(error instanceof FragmentArgumentError)) throw error;
      if (!usage || (current.length === 1 && current[0] === usage)) throw error;
      failures.push({ usage, failure: error, coordinate: scope.coordinate });
      continue;
    }
    if (deferred) {
      for (const { label, scope, directive } of deferred) {
        const variables = bindings && entriesFor(bindings, scope)[0].variables;
        let repeats = nested.get(directive!);
        if (!repeats) nested.set(directive!, (repeats = []));
        if (
          repeats.some(
            repeat =>
              (!repeat.parent || usage?.within(repeat.parent)) &&
              InputPlan.same(operation.schema, repeat.variables, variables),
          )
        ) {
          continue;
        }
        repeats.push({ parent: usage, variables });
        if (branches.length === maxOverlapBranches) return undefined;

        branches.push({ usage: new DeferUsage(usage), label, scope });
      }
    }
    for (const field of fields) {
      const slot = slots.get(field.responseKey);
      if (slot) {
        slot.fields.push(field);
        slot.usages.push(usage);
      } else slots.set(field.responseKey, { fields: [field], usages: [usage] });
    }
  }

  const referenced = [...enclosing, ...current];
  const names: UsageNames = {
    root,
    referenced,
    known: new Map(referenced.map(usage => [usage, usage])),
    numbers: new Map(),
  };
  for (const slot of slots.values()) {
    if (slot.fields.length === 1 || !slot.fields[0].children) continue;
    slot.sets = sharedSets(operation, slot.fields, slot.usages).map(shared => ({
      ...shared,
      usage: shared.usage && nameUsage(names, shared.usage),
    }));
  }

  const used = new Set<DeferUsage | undefined>();
  const groups: OverlapGroup[] = [];
  for (const { usage, failure, coordinate } of failures) {
    const name = nameUsage(names, usage);
    groups.push({ usages: [name], fields: [], failure, coordinate });
    used.add(name);
  }

  const fields: FieldPlan[] = [];
  for (const slot of slots.values()) {
    slot.usages = slot.usages.map(usage => usage && nameUsage(names, usage));
    let field = slot.fields[0];
    const usages = slot.fields.length === 1 && !slot.usages[0] ? [] : owningUsages(slot.usages);
    if (slot.fields.length > 1) {
      const { coordinate } = field;
      const children =
        slot.sets && sharedScope(operation, slot.sets, usages, bindings && coordinate);
      for (const usage of children?.sharing?.usages ?? []) used.add(usage);
      field = mergeFields(operation, slot.fields, true, { children });
    }
    if (sameUsages(usages, current)) {
      fields.push(field);
      continue;
    }
    for (const usage of usages) used.add(usage);
    const group = indexAt(grouped, usages);
    if (group.value) group.value.push(field);
    else groups.push({ usages, fields: (group.value = [field]) });
  }

  const usages: { usage: DeferUsage; label: string | undefined }[] = [];
  for (let index = branches.length - 1; index >= existing; index--) {
    const { label } = branches[index];
    const usage = nameUsage(names, branches[index].usage!);
    if (!used.has(usage)) continue;
    used.add(usage.parent);
    usages.push({ usage, label });
  }

  usages.reverse();
  return usages.length || groups.length
    ? {
        fields,
        deferred: [],
        overlap: {
          enclosing,
          usages,
          groups,
          coerced: { defers: deferCache, spreads: bindings?.prepared },
        },
      }
    : { fields, deferred: [] };
}

interface ScopedSet {
  readonly set: SelectionSet;
  readonly variables: ValueMap;
}

/** Request variables and input bindings for fragment scopes and their fields. */
export interface FragmentBindings {
  readonly variables: ValueMap;
  readonly inputs: InputPlan;
  scopes: WeakMap<SelectionScope, readonly ScopedSet[]>;
  fields: WeakMap<FieldPlan, ValueMap>;
  prepared?: WeakMap<FragmentSpread, WeakMap<ValueMap, ValueMap | FragmentArgumentError>>;
  shared?: WeakMap<Fragment, SharedBinding>;
}

interface SharedBinding {
  readonly locals: ValueMap;
  scope?: ValueMap;
  branches?: Map<string, Map<unknown, SharedBinding>>;
}

const negativeZero = Symbol();

function sharedBinding(
  shared: WeakMap<Fragment, SharedBinding>,
  fragment: Fragment,
  locals: ValueMap,
): SharedBinding {
  const root = shared.get(fragment);
  if (!root) {
    const binding = { locals };
    shared.set(fragment, binding);
    return binding;
  }

  // NOTE(@kitten): Branch only on differing slots. Each child already matches through this slot.
  let binding: SharedBinding = root;
  for (const { name } of fragment.variables) {
    const value = locals[name];
    if (Object.is(value, binding.locals[name])) continue;

    const branches = (binding.branches ??= new Map<string, Map<unknown, SharedBinding>>());
    let children = branches.get(name);
    if (!children) branches.set(name, (children = new Map()));

    const key = Object.is(value, -0) ? negativeZero : value;
    const child = children.get(key);
    if (!child) {
      children.set(key, (binding = { locals }));
      break;
    }
    binding = child;
  }
  return binding;
}

export class FragmentArgumentError {
  constructor(readonly error: ErrorRecord) {}
}

export function bindFragmentArguments(
  operation: OperationPlan,
  variables: ValueMap,
  inputs: InputPlan,
): OperationPlan {
  return {
    ...operation,
    bindings: {
      variables,
      inputs,
      scopes: new WeakMap(),
      fields: new WeakMap(),
    },
  };
}

export function scopedVariables(
  operation: OperationPlan,
  field: FieldPlan,
  fallback: ValueMap,
): ValueMap {
  return operation.bindings?.fields.get(field) ?? fallback;
}

export function setScope(
  operation: OperationPlan,
  scope: SelectionScope,
  index: number,
): SelectionScope {
  return operation.bindings
    ? boundScope(
        operation.bindings,
        [entriesFor(operation.bindings, scope)[index]],
        scope.coordinate,
      )
    : scopeFor(operation.scopes, [scope.sets[index]]);
}

function entriesFor(bindings: FragmentBindings, scope: SelectionScope): readonly ScopedSet[] {
  return (
    bindings.scopes.get(scope) ?? scope.sets.map(set => ({ set, variables: bindings.variables }))
  );
}

function boundScope(
  bindings: FragmentBindings,
  entries: readonly ScopedSet[],
  coordinate?: string,
): SelectionScope {
  const scope = { sets: entries.map(entry => entry.set), concrete: new WeakMap(), coordinate };
  bindings.scopes.set(scope, entries);
  return scope;
}

function fragmentVariables(
  operation: OperationPlan,
  spread: FragmentSpread,
  fragment: Fragment,
  caller: ValueMap,
  stopped?: () => CollectionStop,
): ValueMap {
  const bindings = operation.bindings!;
  if (!fragment.variables.length) return bindings.variables;

  let prepared = bindings.prepared?.get(spread);
  const reused = prepared?.get(caller);
  if (reused instanceof FragmentArgumentError) throw reused;
  if (reused) return reused;

  const plan = stopped
    ? compileArgumentCoercion(
        operation.schema,
        fragment.variables,
        spread.arguments,
        guardedInputs(bindings.inputs, stopped),
        bindings.inputs.program(spread),
      )
    : bindings.inputs.arguments(operation.schema, spread, fragment.variables);
  const result = plan.coerce(caller);
  const stop = stopped?.();
  if (stop === 'abort') return bindings.variables;
  if (!result.ok) {
    if (stop === 'timeout') {
      return timeoutFragmentVariables(operation, spread, fragment, caller, true);
    }
    const failure = new FragmentArgumentError(result.error);
    if (bindings.prepared) {
      if (!prepared) bindings.prepared.set(spread, (prepared = new WeakMap()));
      prepared.set(caller, failure);
    }
    throw failure;
  }

  const shared = bindings.shared && sharedBinding(bindings.shared, fragment, result.value);
  const values =
    shared?.scope ??
    bindings.inputs.fragmentScope(
      fragment.variables,
      bindings.variables,
      shared?.locals ?? result.value,
    );
  if (shared) shared.scope = values;
  if (bindings.prepared && !stop) {
    if (!prepared) bindings.prepared.set(spread, (prepared = new WeakMap()));
    prepared.set(caller, values);
  }
  return values;
}
