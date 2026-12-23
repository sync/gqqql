import {
  argumentLayout,
  builtinArguments,
  type ArgumentLayout,
  compileVariableArguments as compileArgumentRecipe,
  coerceVariableArguments as coerceArgumentRecipe,
} from '@gqqql/values/internal';
// @ref LLP 0009#operation-recipes
import { Kind, type Field, type Operation, type SelectionSet, type Value } from '@gqqql/ast';
import {
  hasPossibleType,
  type InputType,
  type Object as ObjectType,
  type Schema,
} from '@gqqql/schema/internal';
import { EMPTY_VALUES, type CoercionResult, type ValueMap } from '@gqqql/values';
import type { FieldShape } from './request-field';
import type {
  appliesTo as acceptsTypeCondition,
  collectFields,
  collectIncrementalFields,
  DeferredSelection,
  FieldPlan,
  OperationPlan,
  ScopeIndex,
  SelectionScope,
} from './plan';
import type { DepthPlan } from './depth-plan';
import type { ValidationDocument } from '@gqqql/validation';

export const dispatchStep = Symbol('prepared dispatch step');
type DispatchLeaf = Extract<InputType, { kind: typeof Kind.ScalarType | typeof Kind.EnumType }>;
const builtinStep = Symbol('built-in arguments');
const inputStep = Symbol('prepared argument layout');
type DispatchField = FieldPlan & {
  readonly streamSuppressed?: boolean;
  readonly [dispatchStep]?: true | DispatchLeaf;
  readonly [builtinStep]?: boolean;
  readonly [inputStep]?: ArgumentLayout;
};

export function hasBuiltinArguments(field: FieldPlan) {
  return (field as DispatchField)[builtinStep];
}

export function preparedArguments(field: FieldPlan) {
  return (field as DispatchField)[inputStep];
}

function step(field: FieldPlan): DispatchField[typeof dispatchStep] {
  if (field.coordinate === undefined || field.parentType.name.startsWith('__')) return;

  const type = field.definition.type;
  if ((type.kind === Kind.NonNullType ? type.type : type).kind !== Kind.NamedType) return;

  const named = field.namedReturnType;
  if (named?.kind === Kind.ObjectType) return true;
  if (named?.kind === Kind.ScalarType || named?.kind === Kind.EnumType) return named;
}

export interface IncrementalGroup {
  readonly type: ObjectType;
  readonly fields: readonly FieldPlan[];
  readonly deferred: readonly DeferredSelection[];
}

export class RecipeScope implements SelectionScope {
  readonly groups: { readonly type: ObjectType; readonly fields: readonly FieldPlan[] }[] = [];
  incrementalGroups?: IncrementalGroup[];
  conditional?: { readonly type: ObjectType; readonly fields: readonly FieldPlan[] }[];

  constructor(
    readonly sets: readonly SelectionSet[],
    readonly coordinate?: string,
  ) {}

  get concrete(): SelectionScope['concrete'] {
    throw new TypeError('Expected a request-local selection scope.');
  }

  fields(type: ObjectType): readonly FieldPlan[] | undefined {
    const groups = this.groups;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (group.type === type) return group.fields;
    }
  }

  incremental(type: ObjectType): IncrementalGroup | undefined {
    const groups = this.incrementalGroups;
    if (!groups) return;
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (group.type === type) return group;
    }
  }
}

type RecipeIndex = WeakMap<SelectionSet, RecipeScope[]>;
type OperationRecipe = (sets: readonly SelectionSet[]) => RecipeScope | undefined;

export const recipeKey = Symbol('operation recipe');
export type RecipeScopeIndex = ScopeIndex & { [recipeKey]?: RecipeScopeMap };

interface Attempt {
  readonly operation: Operation;
  readonly program?: Program;
  readonly fallback?: InputRecipe;
}

interface SharedPlan extends Attempt {
  readonly schema: WeakRef<Schema>;
  readonly sole: boolean;
  readonly budget: { remaining: number };
  others?: Attempt[];
  recent?: boolean;
}

type VariableArguments = NonNullable<ReturnType<typeof compileArgumentRecipe>>;
type ArgumentRecipes = ReadonlyMap<FieldPlan, VariableArguments>;

export interface ChildCost {
  readonly perItem: number;
  readonly scopes: number;
}

export type CostPlan =
  | ChildCost
  | { readonly total: number; readonly scopes: number; readonly pagination?: true }
  | { readonly variable: string; yes?: CostPlan; no?: CostPlan };

export interface InputRecipe {
  cost?: CostPlan;
  inputs?: CostPlan;
  readonly policyFree: boolean;
  readonly policyScopes: number | undefined;
  readonly budget: { remaining: number };
  readonly fieldInputs?: ArgumentRecipes;
}

export interface CompiledRecipe extends InputRecipe {
  readonly expansion: 'flat' | 'ordinary' | 'unknown';
  readonly root: RecipeScope;
  readonly read: OperationRecipe | undefined;
}

interface Program extends CompiledRecipe {
  readonly hasFragmentArguments: boolean;
  readonly asyncLists: boolean;
  readonly delivery: boolean;
  projection?: DepthPlan | null;
  timedPositions?: boolean;
  readonly cursorTarget: ObjectType | undefined;
  readonly operation: Operation;
  readonly rootType: ObjectType;
  readonly fragments: OperationPlan['fragments'];
}

type RecipeEntry = 1 | 2 | SharedPlan;
export type RecipeCache = WeakMap<ValidationDocument, RecipeEntry>;

// @ref LLP 0009#operation-recipes
class HostRecipeCache extends WeakMap<ValidationDocument, RecipeEntry> {
  readonly slots: WeakRef<ValidationDocument>[] = [];
  next = 0;
  stride = 0;

  constructor(readonly capacity: number) {
    super();
  }

  override set(document: ValidationDocument, entry: RecipeEntry): this {
    if (typeof entry === 'object') {
      const slots = this.slots;
      if (slots.length < this.capacity) slots.push(new WeakRef(document));
      else {
        let index = this.next;
        this.stride = (this.stride + 1) % this.capacity;
        this.next = (index + this.stride) % this.capacity;
        for (;;) {
          const previous = slots[index].deref();
          if (previous) {
            const plan = super.get(previous);
            if (typeof plan === 'object' && plan.recent) {
              plan.recent = false;
              index = index === 0 ? this.capacity - 1 : index - 1;
              continue;
            }
            super.delete(previous);
          }
          slots[index] = new WeakRef(document);
          break;
        }
      }
    }
    return super.set(document, entry);
  }
}

export function createHostRecipeCache(capacity: number): RecipeCache {
  return new HostRecipeCache(capacity);
}

const programs: RecipeCache = new WeakMap();
const maxAttempts = 8;

export function findOperationRecipe(
  document: ValidationDocument,
  schema: Schema,
  selector: string | null,
  selected?: Operation,
  host?: RecipeCache,
): Program | null | undefined {
  const cache = host ?? programs;
  const entry = cache.get(document);
  if (entry === undefined) {
    if (!selected) return null;
    cache.set(document, 1);
    return;
  }
  if (entry === 2 || (!selected && entry === 1)) return null;
  if (entry === 1) {
    cache.set(document, 2);
    return;
  }
  if (entry.schema.deref() !== schema) return;
  if (
    selected
      ? entry.operation === selected
      : selector === null
        ? entry.sole
        : entry.operation.name === selector
  ) {
    if (host && entry.program) entry.recent = true;
    return entry.program;
  }
  if (entry.sole || (!selected && selector === null)) return;
  if (entry.others) {
    for (const other of entry.others) {
      if (selected ? other.operation === selected : other.operation.name === selector) {
        if (host && other.program) entry.recent = true;
        return other.program;
      }
    }
    if (entry.others.length >= maxAttempts - 1) return;
  }
  if (entry.budget.remaining >= 160) return null;
}

// @ref LLP 0018#before-execution
export function fallbackInputs(plan: OperationPlan, host?: RecipeCache): InputRecipe | undefined {
  const entry = (host ?? programs).get(plan.document);
  if (typeof entry !== 'object' || entry.schema.deref() !== plan.schema) return;
  const attempt =
    entry.operation === plan.operation
      ? entry
      : entry.others?.find(item => item.operation === plan.operation);
  if (host && attempt?.fallback) entry.recent = true;
  return attempt?.fallback;
}

export function rememberOperationRecipe(
  template: OperationPlan,
  asyncLists: boolean,
  valid: boolean,
  collect: typeof collectFields,
  appliesTo: typeof acceptsTypeCondition,
  collectIncremental?: typeof collectIncrementalFields,
  host?: RecipeCache,
): Program | undefined {
  const cache = host ?? programs;
  const previous = cache.get(template.document);
  const existing = typeof previous === 'object' ? previous : undefined;
  if (existing) {
    const current = findOperationRecipe(
      template.document,
      template.schema,
      null,
      template.operation,
      host,
    );
    if (current !== null) return current;
  }

  const budget = existing?.budget ?? { remaining: valid ? documentBudget(template.document) : 0 };
  let compiled: CompiledRecipe | undefined;
  if (valid) {
    const nested = { tried: false, polymorphic: false };
    compiled = buildOperationRecipe(
      template,
      budget,
      collect,
      appliesTo,
      collectIncremental,
      nested,
    );
    if (!compiled && nested.polymorphic) {
      compiled = buildOperationRecipe(
        template,
        budget,
        collect,
        appliesTo,
        undefined,
        nested,
        true,
      );
    }
    if (!compiled && nested.tried) {
      compiled = buildOperationRecipe(template, budget, collect, appliesTo, collectIncremental);
    }
  }
  let program: Program | undefined;
  if (compiled) {
    const { root } = compiled;
    let cursorTarget: ObjectType | undefined;
    if (!collectIncremental) {
      const fields = root.fields(template.rootType);
      if (fields) {
        for (const { namedReturnType: type } of fields) {
          if (
            type?.kind === Kind.InterfaceType ||
            type?.kind === Kind.UnionType ||
            (type?.kind === Kind.ObjectType && cursorTarget)
          ) {
            cursorTarget = undefined;
            break;
          }
          if (type?.kind === Kind.ObjectType) cursorTarget = type;
        }
      }
    }
    program = {
      ...compiled,
      cost: undefined,
      hasFragmentArguments: !!template.hasFragmentArguments,
      asyncLists,
      delivery: collectIncremental !== undefined,
      projection: undefined,
      operation: template.operation,
      rootType: template.rootType,
      fragments: template.fragments,
      cursorTarget,
    };
  }
  let fallback: InputRecipe | undefined;
  if (!program) {
    budget.remaining = Math.max(0, budget.remaining - 64);
    const { operation } = template;
    // @ref LLP 0018#before-execution
    if (
      valid &&
      budget.remaining >= 128 &&
      !template.hasFragmentArguments &&
      !collectIncremental &&
      operation.operation !== 'subscription' &&
      (!operation.variables.length ||
        operation.selectionSet.selections.every(
          node => node.kind === Kind.Field && !node.directives.length,
        ))
    ) {
      budget.remaining -= 64;
      fallback = { budget, policyFree: false, policyScopes: undefined };
    }
  }
  if (existing) {
    (existing.others ??= []).push({ operation: template.operation, program, fallback });
  } else {
    cache.set(template.document, {
      schema: new WeakRef(template.schema),
      sole: !template.document.definitions.some(
        node => node.kind === Kind.Operation && node !== template.operation,
      ),
      operation: template.operation,
      budget,
      program,
      fallback,
    });
  }
  return program;
}

export function bindArgumentRecipes(
  inputs: ArgumentRecipes,
  variables: ValueMap,
  fallback: (field: FieldPlan) => CoercionResult<ValueMap>,
): (field: FieldPlan) => CoercionResult<ValueMap> {
  return field => {
    const program = inputs.get(field);
    return program ? coerceArgumentRecipe(program, variables) : fallback(field);
  };
}

class RecipeScopeMap implements ScopeIndex {
  #rest?: WeakMap<SelectionSet, ScopeIndex>;
  readonly [recipeKey] = this;

  constructor(readonly program: Program) {}

  get rest(): WeakMap<SelectionSet, ScopeIndex> {
    return (this.#rest ??= new WeakMap());
  }
}

export function useOperationRecipe(
  schema: Schema,
  document: ValidationDocument,
  program: Program,
): OperationPlan {
  const scopes: RecipeScopeIndex = new RecipeScopeMap(program);
  return {
    schema,
    document,
    operation: program.operation,
    rootType: program.rootType,
    root: program.root,
    fragments: program.fragments,
    scopes,
    hasFragmentArguments: program.hasFragmentArguments,
    delivery: program.delivery,
  };
}

// @ref LLP 0009#field-plans
export function fieldRecord(
  node: Field,
  definition: FieldPlan['definition'],
  parentType: ObjectType,
  shape: FieldShape,
  children: SelectionScope | undefined,
  mergedNodes?: readonly Field[],
  streamSuppressed?: boolean,
  dispatch?: DispatchField[typeof dispatchStep],
  layout?: ArgumentLayout,
  builtin = false,
): DispatchField {
  return {
    name: node.name,
    responseKey: node.alias ?? node.name,
    definition,
    parentType,
    namedReturnType: shape.namedReturnType,
    coordinate: shape.coordinate,
    nullable: shape.nullable,
    node,
    children,
    mergedNodes,
    streamSuppressed,
    [dispatchStep]: dispatch,
    [inputStep]: layout,
    [builtinStep]: builtin,
  };
}

class ResolverSelectionScope implements SelectionScope {
  #concrete?: SelectionScope['concrete'];

  constructor(
    readonly sets: readonly SelectionSet[],
    readonly coordinate?: string,
  ) {}

  get concrete(): SelectionScope['concrete'] {
    return (this.#concrete ??= new WeakMap());
  }
}

export class RecipeResolverViews {
  #scopes?: WeakMap<SelectionScope, SelectionScope>;

  children(field: FieldPlan): SelectionScope | undefined {
    const children = field.children;
    if (!children) return;

    const scopes = (this.#scopes ??= new WeakMap());
    let scope = scopes.get(children);
    if (!scope) {
      scopes.set(
        children,
        (scope = new ResolverSelectionScope(children.sets, children.coordinate)),
      );
    }
    return scope;
  }
}

export function recipeResolverViews(operation: OperationPlan): RecipeResolverViews | undefined {
  if ((operation.scopes as RecipeScopeIndex)[recipeKey]) return new RecipeResolverViews();
}

function lookupRecipe(prepared: Iterable<RecipeScope>): OperationRecipe {
  const index: RecipeIndex = new WeakMap();
  for (const scope of prepared) {
    const first = scope.sets[0];
    let bucket = index.get(first);
    if (!bucket) index.set(first, (bucket = []));
    bucket.push(scope);
  }
  return sets => {
    const scopes = index.get(sets[0]);
    if (!scopes) return;
    for (const scope of scopes) {
      if (scope.sets.length !== sets.length) continue;
      let index = 1;
      while (index < sets.length && scope.sets[index] === sets[index]) index++;
      if (index === sets.length) return scope;
    }
  };
}

function valueHasVariable(value: Value): boolean {
  if (value.kind === Kind.Variable) return true;
  if (value.kind !== Kind.List && value.kind !== Kind.Object) return false;

  const stack: Value[] = [value];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.kind === Kind.Variable) return true;
    if (current.kind === Kind.List) {
      for (const item of current.items) stack.push(item);
    } else if (current.kind === Kind.Object) {
      for (const field of current.fields) stack.push(field.value);
    }
  }
  return false;
}

function hasVariableDirective(
  node: SelectionSet['selections'][number],
  delivery: boolean,
  dynamicDefer = false,
): boolean {
  return node.directives.some(
    directive =>
      ((directive.name === 'include' || directive.name === 'skip') &&
        directive.arguments.some(
          argument => argument.name === 'if' && argument.value.kind === Kind.Variable,
        )) ||
      (delivery &&
        directive.name === 'defer' &&
        (dynamicDefer || directive.arguments.some(argument => valueHasVariable(argument.value)))),
  );
}

function concreteBranch(operation: OperationPlan, scope: SelectionScope): ObjectType | undefined {
  if (scope.sets.length !== 1) return;

  const nodes = scope.sets[0].selections;
  if (nodes.length > 2) return;

  let target: ObjectType | undefined;
  for (const node of nodes) {
    if (node.kind === Kind.Field) {
      if (node.name !== '__typename') return;
      continue;
    }
    const condition =
      node.kind === Kind.InlineFragment
        ? node.typeCondition
        : operation.fragments.get(node.name)?.typeCondition;
    const type = condition && operation.schema.types.get(condition);
    if (!type || type.kind !== Kind.ObjectType || target) return;
    target = type;
  }

  return target;
}

function distinctSiblings(set: SelectionSet): boolean {
  const keys = new Set<string>();
  let fixed = false;
  for (const node of set.selections) {
    if (node.kind !== Kind.Field) return false;
    const key = node.alias ?? node.name;
    if (keys.has(key)) return false;
    keys.add(key);
    if (!node.directives.length) fixed = true;
  }
  return fixed;
}

const recipeUnitLimit = 256;

function documentBudget(document: ValidationDocument) {
  let units = document.definitions.length;
  if (units >= recipeUnitLimit) return 512 * recipeUnitLimit;

  const authored: SelectionSet[] = [];
  for (const definition of document.definitions) {
    if (definition.kind === Kind.Operation || definition.kind === Kind.Fragment) {
      authored.push(definition.selectionSet);
    }
  }

  while (authored.length && units < recipeUnitLimit) {
    const set = authored.pop()!;
    units += set.selections.length;
    if (units >= recipeUnitLimit) break;
    for (const node of set.selections) {
      if (node.kind !== Kind.FragmentSpread && node.selectionSet) authored.push(node.selectionSet);
    }
  }

  return 512 * Math.min(recipeUnitLimit, units);
}

function buildOperationRecipe(
  operation: OperationPlan,
  budget: { remaining: number },
  collect: typeof collectFields,
  appliesTo: typeof acceptsTypeCondition,
  collectIncremental?: typeof collectIncrementalFields,
  conditionalChildren?: { tried: boolean; polymorphic: boolean },
  deferPolymorphic = false,
): CompiledRecipe | undefined {
  const delivery = collectIncremental !== undefined;
  let remaining = budget.remaining - 160 - operation.fragments.size * 40;
  let needsIndex = delivery;
  const scopes = new Map<SelectionScope, RecipeScope>();
  function bake(scope: SelectionScope): RecipeScope {
    let baked = scopes.get(scope);
    if (baked) return baked;

    const sets = scope.sets;
    baked = new RecipeScope(sets, scope.coordinate);
    scopes.set(scope, baked);
    return baked;
  }
  let policyFree = true;
  let expansion: CompiledRecipe['expansion'] =
    delivery || operation.hasFragmentArguments ? 'unknown' : 'flat';
  let policyScopes: number | undefined = delivery ? undefined : 0;
  const policies = operation.schema.fieldPolicies;
  const queue: {
    scope: SelectionScope;
    type: ObjectType;
    siblings?: { fixedFields: boolean };
  }[] = [{ scope: operation.root, type: operation.rootType }];
  const activeDeferSchema = operation.directiveSchema ?? operation.schema;
  const deferDef = delivery ? activeDeferSchema.directives.get('defer') : undefined;
  const dynamicDefer =
    deferDef !== undefined && !builtinArguments(activeDeferSchema, deferDef.arguments);
  const visited = new Map<SelectionScope, Set<ObjectType>>();
  const setsSeen = new Set<SelectionSet>();
  const inspection: SelectionSet[] = [];
  function bakeFields(source: readonly FieldPlan[]): DispatchField[] | undefined {
    const fields: DispatchField[] = [];
    for (const shape of source) {
      const { children, coordinate, streamSuppressed }: DispatchField = shape;
      const policy = coordinate && policies?.[coordinate];
      if (policy && (policy.pagination || policy.bulkIds)) policyFree = false;
      remaining -=
        264 +
        (shape.coordinate?.length ?? 0) * 2 +
        ((shape.mergedNodes?.length ?? 0) + (children?.sets.length ?? 0)) * 8;
      if (remaining < 0) return;

      const nested = children && bake(children);
      const definition = shape.definition;
      if (expansion === 'flat') {
        const type =
          definition.type.kind === Kind.NonNullType ? definition.type.type : definition.type;
        if (type.kind === Kind.ListType) {
          const item = type.type.kind === Kind.NonNullType ? type.type.type : type.type;
          if (children || item.kind === Kind.ListType) expansion = 'ordinary';
        }
      }
      let layout: ArgumentLayout | undefined;
      if (definition.arguments.length) {
        const index = fields.length;
        const repeated =
          source[index - 1]?.definition === definition ||
          source[index + 1]?.definition === definition;
        if (repeated && definition.argumentMap.size === definition.arguments.length) {
          layout = argumentLayout(operation.schema, definition.arguments, shape.node.arguments);
        }
      }
      fields.push(
        fieldRecord(
          shape.node,
          definition,
          shape.parentType,
          shape,
          nested,
          shape.mergedNodes,
          streamSuppressed,
          definition.arguments.length ? undefined : step(shape),
          layout,
          layout !== undefined && builtinArguments(operation.schema, definition.arguments),
        ),
      );
      const result = shape.namedReturnType;
      if (!children || !result) continue;
      if (result.kind === Kind.ObjectType) queue.push({ scope: children, type: result });
      else if (result.kind === Kind.InterfaceType || result.kind === Kind.UnionType) {
        policyScopes = undefined;
        const possibilities = operation.schema.possibleTypes.get(result.name);
        if (possibilities) {
          if (possibilities.length > 1 && !delivery && !operation.hasFragmentArguments) {
            if (deferPolymorphic) {
              needsIndex = true;
              policyFree = false;
              expansion = 'unknown';
              const target = concreteBranch(operation, children);
              if (target && hasPossibleType(possibilities, target)) {
                remaining -= 32;
                queue.push({ scope: children, type: target });
              } else remaining -= 96 + children.sets.length * 8;
              if (remaining < 0) return;
              continue;
            }
            if (conditionalChildren) conditionalChildren.polymorphic = true;
          }
          remaining -= possibilities.length * 32;
          if (remaining < 0) return;
          const siblings = possibilities.length > 1 ? { fixedFields: false } : undefined;
          for (const candidate of possibilities) {
            queue.push({ scope: children, type: candidate, siblings });
          }
        }
      }
    }
    return fields;
  }
  while (queue.length) {
    const { scope, type, siblings } = queue.pop()!;
    let types = visited.get(scope);
    if (!types) visited.set(scope, (types = new Set()));
    if (types.has(type)) continue;
    types.add(type);
    remaining -= 96 + scope.sets.length * 8;
    if (remaining < 0) return;

    if (type.name.startsWith('__')) expansion = 'unknown';
    if (scope.sets.length > 1) policyScopes = undefined;
    else if (policyScopes !== undefined) policyScopes++;
    setsSeen.clear();
    if (!siblings?.fixedFields) inspection.push(...scope.sets);
    let fixed = true;
    let fieldsOnly = true;
    let fieldConditionsOnly = true;
    while (inspection.length) {
      const set = inspection.pop()!;
      if (setsSeen.has(set)) continue;
      setsSeen.add(set);
      remaining -= 40 * set.selections.length;
      if (remaining < 0) return;
      for (const node of set.selections) {
        if (node.kind !== Kind.Field) fieldsOnly = false;
        if (hasVariableDirective(node, delivery, dynamicDefer)) {
          fixed = false;
          if (node.kind !== Kind.Field) fieldConditionsOnly = false;
        }
        if (
          node.kind === Kind.InlineFragment &&
          appliesTo(operation.schema, type, node.typeCondition)
        ) {
          inspection.push(node.selectionSet);
        } else if (node.kind === Kind.FragmentSpread) {
          const fragment = operation.fragments.get(node.name);
          if (node.arguments.length || fragment?.variables.length) fixed = false;
          if (fragment && appliesTo(operation.schema, type, fragment.typeCondition)) {
            inspection.push(fragment.selectionSet);
          }
        }
      }
    }

    if (siblings && fixed && fieldsOnly) siblings.fixedFields = true;
    if (!fixed) {
      needsIndex = true;
      policyFree = false;
      const root = scope === operation.root;
      if (
        fieldConditionsOnly &&
        !delivery &&
        !operation.hasFragmentArguments &&
        (root
          ? operation.operation.operation === 'query' && distinctSiblings(scope.sets[0])
          : conditionalChildren)
      ) {
        const candidates = collect(
          operation,
          scope,
          type,
          EMPTY_VALUES,
          false,
          undefined,
          false,
          undefined,
          true,
        );
        if (candidates.some(field => field.mergedNodes?.some(node => node.directives.length))) {
          expansion = 'unknown';
          continue;
        }
        if (!root) conditionalChildren!.tried = true;
        const fields = bakeFields(candidates);
        if (!fields) return;
        (bake(scope).conditional ??= []).push({ type, fields });
      } else {
        expansion = 'unknown';
      }
      continue;
    }
    if (collectIncremental) {
      const partitioned = collectIncremental(operation, scope, type, EMPTY_VALUES);
      // @ref LLP 0010#overlapping-fragments
      if (partitioned.overlap) {
        policyFree = false;
        continue;
      }
      const incFields = bakeFields(partitioned.fields);
      if (!incFields) return;

      const bakedDeferred: DeferredSelection[] = [];
      for (const selection of partitioned.deferred) {
        remaining -= 64 + (selection.label?.length ?? 0) * 2 + selection.scope.sets.length * 8;
        if (remaining < 0) return;
        bakedDeferred.push({ scope: bake(selection.scope), label: selection.label });
        queue.push({ scope: selection.scope, type });
      }

      const target = bake(scope);
      (target.incrementalGroups ??= []).push({
        type,
        fields: incFields,
        deferred: bakedDeferred,
      });
      if (bakedDeferred.length === 0) target.groups.push({ type, fields: incFields });
    } else {
      const fields = bakeFields(collect(operation, scope, type, EMPTY_VALUES));
      if (!fields) return;
      bake(scope).groups.push({ type, fields });
    }
  }

  const root = scopes.get(operation.root);
  if (!root) return;

  let fieldInputs: Map<FieldPlan, VariableArguments> | undefined;
  if (operation.operation.variables.length) {
    const compileFields = (fields: readonly FieldPlan[]) => {
      for (const field of fields) {
        if (fieldInputs?.has(field)) continue;

        const definitions = field.definition.arguments;
        const bytes = (fieldInputs ? 0 : 96) + 64 + definitions.length * 64;
        if (!definitions.length || remaining < bytes) continue;

        const compiled = compileArgumentRecipe(operation.schema, definitions, field.node.arguments);
        if (!compiled) continue;
        (fieldInputs ??= new Map()).set(field, compiled);
        remaining -= bytes;
      }
    };
    for (const scope of scopes.values()) {
      for (const group of scope.groups) compileFields(group.fields);
      if (scope.incrementalGroups) {
        for (const group of scope.incrementalGroups) compileFields(group.fields);
      }
    }
  }
  budget.remaining = remaining;
  return {
    root,
    read: needsIndex ? lookupRecipe(scopes.values()) : undefined,
    fieldInputs,
    expansion,
    policyFree,
    policyScopes,
    budget,
  };
}
