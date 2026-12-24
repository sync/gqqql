// @ref LLP 0009#resolver-selections
import { Kind, type Fragment, type FragmentSpread } from '@gqqql/ast';
import { hasPossibleType, type Object as ObjectType } from '@gqqql/schema/internal';
import type { ValueMap } from '@gqqql/values';
import { RecipeScope, recipeResolverViews, type RecipeResolverViews } from './operation-recipe';
import {
  bindFragmentArguments,
  collectFields,
  literal,
  type CollectionStop,
  type IncrementalSelection,
  type FragmentBindings,
  type FieldPlan,
  type OperationPlan,
  type SelectionScope,
} from './plan';
import { RequestScope, resolverScope } from './request-scope';
import type { ResolverField } from './resolvers';

export const selectionKey = Symbol.for('@gqqql/execution/v1/selection');

/** Returns the requested children of a native resolver field. */
export function getSelection<TArgs extends object>(info: ResolverField<TArgs>): ResolverSelection {
  if (selectionKey in info && typeof info[selectionKey] === 'function') {
    return info[selectionKey]();
  }
  throw new TypeError('Expected native resolver field metadata.');
}

/** Requested children by schema name, across aliases and possible concrete results. */
export interface ResolverSelection extends Iterable<readonly [string, ResolverSelection]> {
  readonly has: (...path: string[]) => boolean;
  readonly at: (...path: string[]) => ResolverSelection;
  readonly names: () => readonly string[];
  readonly forType: (concreteName: string) => ResolverSelection;
}

/** Inspection exceeded the request's selection work limit. */
export class SelectionLimitError extends RangeError {
  constructor() {
    super('Resolver selection work limit exceeded.');
    this.name = 'SelectionLimitError';
  }
}

export type CollectedFields = Map<
  SelectionScope,
  {
    readonly type: ObjectType;
    readonly fields: readonly FieldPlan[];
    others: Map<ObjectType, readonly FieldPlan[]> | undefined;
  }
>;

interface FieldCache {
  fields?: CollectedFields;
  indexedTypes?: ObjectType[];
  indexedFields?: (readonly FieldPlan[])[];
}

export interface SelectionSource extends FieldCache {
  readonly plan: OperationPlan;
  readonly variables: ValueMap;
  readonly scopes?: FragmentBindings['scopes'];
  collection?: RequestFields;
  recipe?: RecipeResolverViews;
}

export function resolverChildren(
  source: SelectionSource,
  field: FieldPlan,
): SelectionScope | undefined {
  if (!field.children) return;
  const recipe = (source.recipe ??= recipeResolverViews(source.plan));
  return recipe ? recipe.children(field) : resolverScope(field.children);
}

export function selectionFor(source: SelectionSource, field: FieldPlan): ResolverSelection {
  if (!field.children) return empty;
  let collection = source.collection;
  if (!collection) {
    collection = source.collection = new RequestFields(source.plan, source.variables);
    collection.fields = source.fields;
    collection.indexedTypes = source.indexedTypes;
    collection.indexedFields = source.indexedFields;
  }
  return collection.selection(field, source.scopes);
}

export class RequestFields implements FieldCache {
  fields: CollectedFields | undefined;
  indexedTypes: ObjectType[] | undefined;
  indexedFields: (readonly FieldPlan[])[] | undefined;
  private selections?: SelectionIndex;
  private partitions?: WeakMap<SelectionScope, WeakMap<ObjectType, IncrementalSelection>>;

  constructor(
    readonly plan: OperationPlan,
    readonly variables: ValueMap,
    readonly partition = false,
  ) {}

  selection(field: FieldPlan, scopes?: FragmentBindings['scopes']): ResolverSelection {
    return (this.selections ??= new SelectionIndex(this)).view(field, scopes);
  }

  partitionFor(scope: SelectionScope, type: ObjectType): IncrementalSelection | undefined {
    return this.partitions?.get(scope)?.get(type);
  }

  storePartition(scope: SelectionScope, type: ObjectType, selection: IncrementalSelection): void {
    const scopes = (this.partitions ??= new WeakMap());
    let concrete = scopes.get(scope);
    if (!concrete) scopes.set(scope, (concrete = new WeakMap()));
    concrete.set(type, selection);
  }

  fieldsFor(
    scope: SelectionScope,
    type: ObjectType,
    inspection?: SelectionIndex,
  ): readonly FieldPlan[] {
    if (
      inspection &&
      scope instanceof RecipeScope &&
      scope.groups.length === 1 &&
      scope.groups[0].type === type
    ) {
      inspection.charge(scope.sets.length + 1);
      return scope.groups[0].fields;
    }
    const partition = this.partition && this.partitionFor(scope, type);
    if (partition && !partition.deferred.length && !partition.overlap) return partition.fields;
    return cachedFields(this, this.plan, this.variables, scope, type, inspection);
  }
}

export function cachedFields(
  cache: FieldCache,
  plan: OperationPlan,
  variables: ValueMap,
  scope: SelectionScope,
  type: ObjectType,
  inspection?: SelectionIndex,
  stopped?: (pollClock?: boolean) => CollectionStop,
): readonly FieldPlan[] {
  let halted = false;
  const trackStop = stopped
    ? (pollClock?: boolean): CollectionStop => {
        const reason = stopped(pollClock);
        if (reason !== undefined) halted = true;
        return reason;
      }
    : undefined;
  if (scope instanceof RequestScope) {
    const types = (cache.indexedTypes ??= []);
    const stored = (cache.indexedFields ??= []);
    const index = scope.index;
    if (types[index] === type) return stored[index];
    if (types[index] === undefined) {
      const fields = collectFields(
        plan,
        scope,
        type,
        variables,
        false,
        undefined,
        false,
        inspection,
        false,
        false,
        undefined,
        trackStop,
      );
      if (!halted && !inspection?.failed) {
        types[index] = type;
        stored[index] = fields;
      }
      return fields;
    }
  }
  const groups = (cache.fields ??= new Map());
  const concrete = groups.get(scope);
  if (!concrete) {
    const fields = collectFields(
      plan,
      scope,
      type,
      variables,
      false,
      undefined,
      false,
      inspection,
      false,
      false,
      undefined,
      trackStop,
    );
    if (!halted && !inspection?.failed) groups.set(scope, { type, fields, others: undefined });
    return fields;
  }
  if (concrete.type === type) return concrete.fields;

  const others = (concrete.others ??= new Map());
  let fields = others.get(type);
  if (!fields) {
    fields = collectFields(
      plan,
      scope,
      type,
      variables,
      false,
      undefined,
      false,
      inspection,
      false,
      false,
      undefined,
      trackStop,
    );
    if (!halted && !inspection?.failed) others.set(type, fields);
  }
  return fields;
}

export class SelectionIndex {
  readonly fields: RequestFields;
  // @ref LLP 0009#field-plans
  failed = false;
  private readonly views = new WeakMap<FieldPlan, View>();

  constructor(
    source: RequestFields,
    private remaining = 65_536,
  ) {
    const { plan, variables } = source;
    this.fields = plan.bindings
      ? new RequestFields(bindFragmentArguments(plan, variables, plan.bindings.inputs), variables)
      : plan.delivery && !source.partition
        ? new RequestFields(plan, variables)
        : source;
  }

  view(field: FieldPlan, scopes?: FragmentBindings['scopes']): View {
    let view = this.views.get(field);
    if (!view) {
      const entries = scopes?.get(field.children!);
      if (entries) this.fields.plan.bindings!.scopes.set(field.children!, entries);
      this.views.set(field, (view = new View(this, [field])));
    }
    return view;
  }

  directiveVariables(
    bindings: FragmentBindings,
    spread: FragmentSpread,
    fragment: Fragment,
    caller: ValueMap,
  ): ValueMap {
    if (!fragment.variables.length) return bindings.variables;

    this.charge(fragment.variables.length + spread.arguments.length);
    const supplied = new Map<string, unknown>();
    for (const { name, value } of spread.arguments) {
      supplied.set(name, value.kind === Kind.Null ? null : literal(value, caller));
    }

    const locals: Record<string, unknown> = { __proto__: null };
    for (const { name, defaultValue } of fragment.variables) {
      const value = supplied.get(name);
      locals[name] =
        value === undefined && defaultValue?.kind === Kind.Boolean ? defaultValue.value : value;
    }

    return bindings.inputs.fragmentScope(fragment.variables, bindings.variables, locals);
  }

  charge(count: number): void {
    if ((this.remaining -= count) < 0) throw new SelectionLimitError();
  }
}

const empty: ResolverSelection = {
  has: () => false,
  at: () => empty,
  names: () => [],
  forType: () => empty,
  *[Symbol.iterator]() {},
};

type Branch = FieldPlan | [FieldPlan, FieldPlan] | Set<FieldPlan>;

class View implements ResolverSelection {
  readonly #index: SelectionIndex;
  readonly #branches: readonly FieldPlan[];
  readonly #type?: ObjectType;
  #children?: Map<string, Branch | View>;
  #names?: readonly string[];
  #narrowed?: Map<ObjectType, View>;

  constructor(index: SelectionIndex, branches: readonly FieldPlan[], type?: ObjectType) {
    this.#index = index;
    this.#branches = branches;
    this.#type = type;
  }

  has(...path: string[]): boolean {
    if (!path.length) return false;
    const parent = this.#lookup(path, path.length - 1);
    return parent !== undefined && parent.#fields().has(path[path.length - 1]);
  }

  at(...path: string[]): ResolverSelection {
    return this.#lookup(path, path.length) ?? empty;
  }

  #lookup(path: string[], length: number): View | undefined {
    let view: View = this;
    for (let i = 0; i < length; i++) {
      const child = view.#child(path[i]);
      if (!child) return;
      view = child;
    }
    return view;
  }

  #child(name: string): View | undefined {
    const children = this.#fields();
    const child = children.get(name);
    if (!child || child instanceof View) return child;

    let view: View;
    if (child instanceof Set) view = new View(this.#index, Array.from(child));
    else if (Array.isArray(child)) view = new View(this.#index, child);
    else if (child.children) view = this.#index.view(child);
    else return;
    children.set(name, view);
    return view;
  }

  *[Symbol.iterator](): IterableIterator<readonly [string, ResolverSelection]> {
    for (const name of this.#fields().keys()) yield [name, this.#child(name) ?? empty];
  }

  names(): readonly string[] {
    return (this.#names ??= Array.from(this.#fields().keys()));
  }

  forType(concreteName: string): ResolverSelection {
    if (this.#type) return this.#type.name === concreteName ? this : empty;

    const { fields } = this.#index;
    const schema = fields.plan.schema;
    const type = schema.types.get(concreteName);
    if (type?.kind !== Kind.ObjectType) return empty;

    const cached = this.#narrowed?.get(type);
    if (cached) return cached;

    this.#index.charge(this.#branches.length);
    const branches = this.#branches.filter(
      ({ namedReturnType: result }) =>
        result === type || (result && hasPossibleType(schema.possibleTypes.get(result.name), type)),
    );
    if (!branches.length) return empty;

    const narrowed = new View(this.#index, branches, type);
    (this.#narrowed ??= new Map()).set(type, narrowed);
    return narrowed;
  }

  #fields(): Map<string, Branch | View> {
    if (this.#children) return this.#children;

    const { fields } = this.#index;
    const groups = new Map<string, Branch>();
    for (const { children, namedReturnType: result } of this.#branches) {
      if (!children || !result) continue;

      const concrete = this.#type ?? result;
      if (concrete.kind === Kind.ObjectType) {
        this.#index.charge(1);
        this.#collect(groups, children, concrete);
      } else {
        const possibilities = fields.plan.schema.possibleTypes.get(result.name);
        if (!possibilities) continue;
        this.#index.charge(possibilities.length);
        for (const type of possibilities) this.#collect(groups, children, type);
      }
    }

    return (this.#children = groups);
  }

  #collect(groups: Map<string, Branch>, scope: SelectionScope, type: ObjectType): void {
    const { fields } = this.#index;
    const plans = fields.fieldsFor(scope, type, this.#index);
    this.#index.charge(plans.length);
    for (const field of plans) {
      const group = groups.get(field.name);
      if (!group) groups.set(field.name, field);
      else if (field.children && field !== group) {
        if (group instanceof Set) group.add(field);
        else if (Array.isArray(group)) {
          if (field !== group[0] && field !== group[1]) {
            groups.set(field.name, new Set(group).add(field));
          }
        } else groups.set(field.name, group.children ? [group, field] : field);
      }
    }
  }
}
