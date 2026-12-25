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
  readonly inherited?: {
    readonly immediate: readonly SelectionSet[];
    readonly groups: readonly { owners: readonly DeferOwner[]; sets: readonly SelectionSet[] }[];
  };
  readonly sets: readonly SelectionSet[];
  readonly coordinate?: string;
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

function scopeFor(index: ScopeIndex, sets: readonly SelectionSet[]): SelectionScope {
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
type DeferOutcomeCache = Map<Directive, Map<ValueMap, DeferOutcome>>;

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
  if (byScope?.has(variables)) return byScope.get(variables);

  const inputs = operation.bindings?.inputs ?? operation.inputs;
  const result = compileArgumentCoercion(
    activeSchema,
    definition.arguments,
    directive.arguments,
    custom && stopped ? guardedInputs(inputs, stopped) : inputs,
  ).coerce(variables);
  if (custom && stopped?.()) return undefined;
  if (!result.ok) {
    if (!inspection) throw new FragmentArgumentError(result.error);
    inspection.failed = true;
    return { active: true, label: undefined };
  }
  const outcome: DeferOutcome = {
    active: result.value.if !== false,
    label: typeof result.value.label === 'string' ? result.value.label : undefined,
  };
  if (deferCache) {
    if (!byScope) deferCache.set(directive, (byScope = new Map()));
    byScope.set(variables, outcome);
  }
  return outcome;
}

export interface DeferOwner {
  readonly order: number;
  readonly directive: Directive;
  readonly label: string | undefined;
  readonly depth: number;
}

export interface DeferredSelection {
  readonly scope: SelectionScope;
  readonly label: string | undefined;
  readonly owners?: readonly DeferOwner[];
  readonly directive?: Directive;
  readonly entry?: number;
  readonly positions?: readonly number[];
  readonly insertion?: { readonly before: number; readonly order: number };
}

export interface IncrementalSelection {
  readonly fields: readonly FieldPlan[];
  readonly deferred: readonly DeferredSelection[];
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

interface Omissions {
  readonly nodes: ReadonlyMap<number, ReadonlyMap<Directive | SelectionSet, DeferredSelection>>;
  readonly insertions: Map<DeferredSelection, NonNullable<DeferredSelection['insertion']>>;
}

function omit(
  { nodes, insertions }: Omissions,
  node: Directive | SelectionSet,
  entry: number,
  before: number,
): boolean {
  const group = nodes.get(entry)?.get(node);
  if (!group) return false;
  if (!insertions.has(group)) insertions.set(group, { before, order: insertions.size });
  return true;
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
  omissions?: Omissions,
): readonly FieldPlan[] {
  let immediate = inspection?.fields.partition && !scope.inherited ? scope : undefined;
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
    if (omissions && omit(omissions, set, bindings ? entry : 0, fields.length)) continue;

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

      if (active && omissions && omit(omissions, defer!, bindings ? entry : 0, fields.length)) {
        continue;
      }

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
          insertion: { before: fields.length, order: deferred.length },
          entry: bindings ? entry : 0,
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

function mergeFields(
  operation: OperationPlan,
  fields: readonly FieldPlan[],
  incremental: boolean,
): FieldPlan {
  const first = fields[0];
  const mergedNodes = fields.map(field => field.node);
  const children = first.children
    ? operation.bindings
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
        )
    : undefined;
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
  if (reused) return reused;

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
  allowSplit: boolean,
  immediate: ReadonlyMap<string, FieldPlan>,
  trackOwners: boolean,
  stagedDirectives?: ReadonlySet<Directive>,
): {
  readonly needsMerge: boolean;
  readonly keys: ReadonlySet<string> | undefined;
  readonly hasFields: boolean;
  readonly hasLiveWork: boolean;
  readonly candidates: readonly Field[] | undefined;
} {
  const bindings = operation.bindings;
  const entries = bindings ? entriesFor(bindings, scope) : undefined;
  const activeSchema = operation.directiveSchema ?? operation.schema;
  const deferDefinition = operation.delivery ? activeSchema.directives.get('defer') : undefined;
  const deferBuiltin =
    deferDefinition !== undefined && builtinArguments(activeSchema, deferDefinition.arguments);
  const keys = trackOwners ? new Set<string>() : undefined;
  let hasFields = false;
  let needsMerge = false;
  let candidates: Field[] | undefined = allowSplit ? [] : undefined;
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

        // @ref LLP 0010#execution-and-validation-decisions
        const key = node.alias ?? node.name;
        hasFields = true;
        keys?.add(key);
        const base = immediate.get(key);
        if (base) needsMerge = true;
        if (!base || base.children) candidates?.push(node);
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
        if (stagedDirectives?.has(defer)) {
          needsMerge = true;
          continue;
        }
        candidates = undefined;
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

  return { keys, hasFields, hasLiveWork, candidates, needsMerge };
}

// @ref LLP 0010#execution-and-validation-decisions
function ownership(group: DeferredSelection): readonly DeferOwner[] {
  return (
    group.owners ?? [
      { directive: group.directive!, label: group.label, depth: 0, order: group.insertion!.order },
    ]
  );
}

function compareOwners(a: DeferOwner, b: DeferOwner): number {
  return b.depth - a.depth || a.order - b.order;
}

interface SplitGroup {
  readonly owners: DeferOwner[];
  readonly nodes: Field[];
  readonly positions: number[];
}

function partitionOverlap(
  operation: OperationPlan,
  type: ObjectType,
  merged: readonly FieldPlan[],
  immediate: ReadonlyMap<string, FieldPlan>,
  remaining: readonly DeferredSelection[],
  overlaps: ReadonlyMap<DeferredSelection, readonly Field[] | undefined>,
  insertions: Omissions['insertions'],
  shared: ReadonlyMap<DeferredSelection, readonly DeferOwner[]>,
): IncrementalSelection {
  const membersOf = (group: DeferredSelection) => shared.get(group) ?? ownership(group);
  const contributors = new Map<string, Map<DeferredSelection, Field[]>>();
  const indices = new Map<DeferredSelection, number>();
  for (const group of remaining) {
    const candidates = overlaps.get(group);
    if (!candidates?.length) continue;

    indices.set(group, indices.size);
    for (const node of candidates) {
      const key = node.alias ?? node.name;
      let groups = contributors.get(key);
      if (!groups) contributors.set(key, (groups = new Map()));
      let nodes = groups.get(group);
      if (!nodes) groups.set(group, (nodes = []));
      nodes.push(node);
    }
  }

  const descendants = new Map<DeferredSelection, Map<number, readonly DeferOwner[]>>();
  const inline: FieldPlan[] = [];
  const splits = new Map<string, SplitGroup>();
  const exclusive = new Map<DeferredSelection, SplitGroup>();
  for (let i = 0; i < merged.length; i++) {
    const field = merged[i];
    const groups = contributors.get(field.responseKey);
    const base = immediate.get(field.responseKey);
    if (!groups) inline.push(field);
    else if (!base) {
      const members = [...groups.keys()];
      const index = members.map(group => indices.get(group)).join(',');
      let split = splits.get(index);
      if (!split) {
        const owners = members.flatMap(membersOf);
        if (members.length > 1) owners.sort(compareOwners);
        split = { owners, nodes: [], positions: [] };
        splits.set(index, split);
        if (owners.length === 1) exclusive.set(members[0], split);
      }
      if (field.mergedNodes) {
        for (const node of field.mergedNodes) split.nodes.push(node);
      } else split.nodes.push(field.node);
      split.positions.push(i);
    } else if (base.children && field.children) {
      let distance = 1;
      let ref = field.definition.type;
      while (ref.kind !== Kind.NamedType) {
        if (ref.kind === Kind.ListType) distance++;
        ref = ref.type;
      }

      const inherited = {
        immediate: base.children.sets,
        groups: Array.from(groups, ([group, nodes]) => {
          let depths = descendants.get(group);
          if (!depths) descendants.set(group, (depths = new Map()));
          let owners = depths.get(distance);
          if (!owners) {
            owners = membersOf(group).map(owner => ({ ...owner, depth: owner.depth + distance }));
            depths.set(distance, owners);
          }
          return {
            owners,
            sets: nodes.map(node => node.selectionSet!),
          };
        }),
      };
      const children = { sets: field.children.sets, concrete: new WeakMap(), inherited };
      inline.push(
        fieldRecord(field.node, field.definition, type, field, children, field.mergedNodes, true),
      );
    } else inline.push(field);
  }

  const staged: DeferredSelection[] = [];
  function stage({ owners, nodes, positions }: SplitGroup) {
    const scope = scopeFor(operation.scopes, [{ kind: Kind.SelectionSet, selections: nodes }]);
    staged.push({ scope, owners, label: owners[0].label, positions });
  }
  for (const group of remaining) {
    if (!overlaps.has(group)) staged.push({ ...group, insertion: insertions.get(group) });
    const split = exclusive.get(group);
    if (split) stage(split);
  }

  for (const split of splits.values()) if (split.owners.length > 1) stage(split);
  return { fields: inline, deferred: staged };
}

// @ref LLP 0010#execution-and-validation-decisions
export function collectMergedFields(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
  variables: ValueMap,
  stopped?: (pollClock?: boolean) => CollectionStop,
): IncrementalSelection {
  if (operation.hasFragmentArguments || hasCustomDefer(operation)) {
    return collectIncrementalFields(operation, scope, type, variables, stopped);
  }
  try {
    return {
      fields: collectFields(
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
        undefined,
        stopped,
      ),
      deferred: [],
    };
  } catch (error) {
    if (!(error instanceof FragmentArgumentError)) throw error;
    return collectIncrementalFields(operation, scope, type, variables, stopped);
  }
}

export function collectIncrementalFields(
  operation: OperationPlan,
  scope: SelectionScope,
  type: ObjectType,
  variables: Readonly<Record<string, unknown>>,
  stopped?: (pollClock?: boolean) => CollectionStop,
): IncrementalSelection {
  const customDefer = hasCustomDefer(operation);
  const deferCache: DeferOutcomeCache | undefined = customDefer ? new Map() : undefined;
  const bindings = operation.bindings;
  const temporaryPrepared = bindings !== undefined && !bindings.prepared;
  if (temporaryPrepared) bindings.prepared = new WeakMap();
  let stop: CollectionStop;
  const trackStop = stopped
    ? (pollClock = false): CollectionStop => (stop ??= stopped(pollClock))
    : undefined;
  try {
    const inherited = scope.inherited;
    const base = inherited ? scopeFor(operation.scopes, inherited.immediate) : scope;
    const deferred: DeferredSelection[] = [];
    if (inherited) {
      for (const { owners, sets } of inherited.groups) {
        deferred.push({
          scope: scopeFor(operation.scopes, sets),
          label: owners[0].label,
          owners,
        });
      }
    }
    const fields = collectFields(
      operation,
      base,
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
    function collectInline(): IncrementalSelection {
      if (stop === 'abort') return { fields: [], deferred: [] };
      return {
        fields: collectFields(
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
        ),
        deferred: [],
      };
    }
    if (stop && deferred.length) return collectInline();
    if (deferred.length === 0) return { fields, deferred };

    const simple = !bindings && !operation.hasFragmentArguments && !customDefer;
    const immediate = new Map(fields.map(field => [field.responseKey, field]));
    const trackOwners = deferred.length > 1;
    const owners = trackOwners
      ? new Map<string, DeferredSelection | DeferredSelection[]>()
      : undefined;
    let stagedDirectives: Set<Directive> | undefined;
    if (simple && trackOwners && operation.fragments.size) {
      stagedDirectives = new Set();
      for (const group of deferred) {
        if (group.directive) stagedDirectives.add(group.directive);
      }
    }
    const allowSplit = simple && (fields.length > 0 || trackOwners);
    const overlaps = new Map<DeferredSelection, readonly Field[] | undefined>();
    const remaining: DeferredSelection[] = [];
    const probes = new Map<DeferredSelection, ReturnType<typeof probeDeferredGroup>>();
    // @ref LLP 0010#execution-and-validation-decisions
    const byScope =
      simple && trackOwners ? new Map<SelectionScope, DeferredSelection>() : undefined;
    const shared = new Map<DeferredSelection, DeferOwner[]>();
    for (const selection of deferred) {
      const first = byScope?.get(selection.scope);
      const cached = first && probes.get(first);
      if (first && cached?.hasFields) {
        let members = shared.get(first);
        if (!members) {
          shared.set(first, (members = [...ownership(first)]));
          overlaps.set(first, cached.candidates);
        }
        for (const owner of ownership(selection)) members.push(owner);
        continue;
      }
      const group =
        cached ??
        probeDeferredGroup(
          operation,
          selection.scope,
          type,
          variables,
          allowSplit,
          immediate,
          trackOwners,
          stagedDirectives,
        );
      if (!first) byScope?.set(selection.scope, selection);
      if (owners) probes.set(selection, group);
      if (!group.hasFields && !group.hasLiveWork && (first || !group.needsMerge)) continue;

      if (group.needsMerge) overlaps.set(selection, group.candidates);
      if (owners && group.keys) {
        for (const key of group.keys) {
          const prior = owners.get(key);
          if (!prior) {
            owners.set(key, selection);
            continue;
          }

          if (Array.isArray(prior)) prior.push(selection);
          else {
            overlaps.set(prior, probes.get(prior)!.candidates);
            owners.set(key, [prior, selection]);
          }
          overlaps.set(selection, group.candidates);
        }
      }

      remaining.push(selection);
    }

    for (const members of shared.values()) members.sort(compareOwners);

    if (owners) {
      const blocked: DeferredSelection[] = [];
      for (const [group, candidates] of overlaps) if (!candidates) blocked.push(group);
      for (const group of blocked) {
        for (const key of probes.get(group)!.keys!) {
          const list = owners.get(key);
          if (!Array.isArray(list)) continue;

          owners.delete(key);
          for (const sibling of list) {
            if (overlaps.get(sibling)) {
              overlaps.set(sibling, undefined);
              blocked.push(sibling);
            }
          }
        }
      }
    }

    if (!overlaps.size && (!inherited || !remaining.length)) return { fields, deferred: remaining };

    const omitted = new Map<number, Map<Directive | SelectionSet, DeferredSelection>>();
    let immediateSets: Set<SelectionSet> | undefined;
    for (const selection of deferred) {
      const representative = byScope?.get(selection.scope) ?? selection;
      if (overlaps.has(representative)) continue;

      const entry = selection.entry ?? 0;
      let nodes = omitted.get(entry);
      if (!nodes) omitted.set(entry, (nodes = new Map()));
      if (selection.directive) nodes.set(selection.directive, selection);
      else {
        // @ref LLP 0010#execution-and-validation-decisions
        immediateSets ??= new Set(base.sets);
        for (const set of selection.scope.sets) {
          if (!immediateSets.has(set)) nodes.set(set, selection);
        }
      }
    }

    const insertions = new Map<DeferredSelection, NonNullable<DeferredSelection['insertion']>>();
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
      { nodes: omitted, insertions },
    );
    if (stop) return collectInline();

    return partitionOverlap(
      operation,
      type,
      merged,
      immediate,
      remaining,
      overlaps,
      insertions,
      shared,
    );
  } finally {
    if (temporaryPrepared) bindings.prepared = undefined;
  }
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
  prepared?: WeakMap<FragmentSpread, WeakMap<ValueMap, ValueMap>>;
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
    throw new FragmentArgumentError(result.error);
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
