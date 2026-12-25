import {
  defaultMethod,
  directResolver,
  disableErrorPropagation,
  MappedList,
  pending,
  preparedVariables,
  prepareSplitSubscription,
  type SplitSubscription,
  returnedErrors,
  responseLimits,
  type DirectColumnAccessor,
  type DirectColumnBinder,
} from '@gqqql/execution/internal';
// @ref LLP 0011#shapes-at-the-boundary-decided
import {
  Kind,
  type Fragment,
  type Operation as NativeOperation,
  type SelectionSet,
} from '@gqqql/ast';
import { hasPossibleType } from '@gqqql/schema/internal';
import { rootType, unwrapType, type ObjectType as NativeObject, type Schema } from '@gqqql/schema';
import {
  fieldFailure,
  getOperation,
  isRequestProblem,
  execute as executeNative,
  executeIncrementally as executeNativeIncrementally,
  subscribe as subscribeNative,
  type ExecutionRequest,
  type FieldResolver,
  type PromiseOrValue,
  type ResolverField,
} from '@gqqql/execution';
import type {
  GraphQLResult,
  IncrementalPayload,
  InitialIncrementalPayload,
  SubsequentIncrementalPayload,
} from '@gqqql/execution';
import type { ValueMap } from '@gqqql/values';
import { createValueMap, finishInput, inputPlan, type InputPlan } from '@gqqql/values/internal';
import { compatibilitySchema } from './feature-schema';
import { GraphQLError, fromResponseError, type GraphQLFormattedError } from './error';
import {
  getOperationAST,
  toNativeDocument,
  type DocumentNode,
  type NativeDocument,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SubscriptionOperationDefinitionNode,
} from './language/index';
import { scalarHooks, shimInputPlan } from './schema/scalar-hooks';
import { hasPreparedList } from './schema/types';
import { checkedSchema } from './schema/schema';
import { parsedDocument, viewNativeNode } from './language/conversion';
import {
  assertValidSchema,
  GraphQLEnumType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLScalarType,
  GraphQLInputObjectType,
  GraphQLObjectType,
  GraphQLInterfaceType,
  GraphQLUnionType,
  getNamedType,
  toNativeSchema,
  type GraphQLAbstractType,
  type GraphQLField,
  type GraphQLOutputType,
  type GraphQLSchema,
} from './schema/index';
import {
  argumentNamedType,
  type InputIdentity,
  adaptInput,
  getVariableValues,
  variableMetadata,
  type VariableValues,
} from './value';

/** A response key or list index linked to its parent path. */
export interface ResponsePath {
  readonly prev: ResponsePath | undefined;
  readonly key: string | number;
  readonly typename: string | undefined;
}

/** Computes a field value from its parent, arguments, context and execution details. */
export type GraphQLFieldResolver<TSource, TContext, TArgs = any, TResult = unknown> = (
  source: TSource,
  args: ValueMap<TArgs>,
  context: TContext,
  info: GraphQLResolveInfo,
) => TResult;
/** Identifies the concrete object type of an interface or union value. */
export type GraphQLTypeResolver<TSource, TContext> = (
  value: TSource,
  context: TContext,
  info: GraphQLResolveInfo,
  abstractType: GraphQLAbstractType,
) => PromiseOrValue<string | undefined>;
/** Tests whether a runtime value belongs to an object type. */
export type GraphQLIsTypeOfFn<TValue, TContext> = (
  value: TValue,
  context: TContext,
  info: GraphQLResolveInfo,
) => PromiseOrValue<boolean>;

/** Helpers for tracking and awaiting asynchronous resolver work. */
export interface GraphQLResolveInfoHelpers {
  readonly promiseAll: <T>(values: readonly (T | PromiseLike<T>)[]) => Promise<T[]>;
  readonly track: (promises: readonly unknown[]) => void;
}

/** The field, operation, schema and response path visible to a resolver. */
export interface GraphQLResolveInfo {
  readonly fieldName: string;
  readonly fieldNodes: readonly FieldNode[];
  readonly returnType: GraphQLOutputType;
  readonly parentType: GraphQLObjectType;
  readonly path: ResponsePath;
  readonly schema: GraphQLSchema;
  readonly fragments: Readonly<Record<string, FragmentDefinitionNode>>;
  readonly rootValue: unknown;
  readonly operation: OperationDefinitionNode;
  readonly variableValues: VariableValues;
  readonly getAbortSignal: () => AbortSignal | undefined;
  readonly getAsyncHelpers: () => GraphQLResolveInfoHelpers;
}

/** A parsed request with its schema, variables and execution options. */
export interface ExecutionArgs {
  /** @internal */
  readonly [inputPlan]?: InputPlan;
  schema: GraphQLSchema;
  document: DocumentNode;
  rootValue?: unknown;
  contextValue?: unknown;
  variableValues?: Readonly<Record<string, unknown>> | null;
  operationName?: string | null;
  fieldResolver?: GraphQLFieldResolver<any, any> | null;
  typeResolver?: GraphQLTypeResolver<any, any> | null;
  subscribeFieldResolver?: GraphQLFieldResolver<any, any> | null;
  hideSuggestions?: boolean | null;
  abortSignal?: AbortSignal | null;
  enableEarlyExecution?: boolean | null;
  hooks?: ExecutionHooks | null;
  options?: {
    readonly maxCoercionErrors?: number;
    readonly maxFieldErrors?: number;
    readonly maxNestedListExpansion?: number;
    readonly maxResponseNodes?: number;
  };
}

/** A callback that runs when tracked asynchronous work finishes. */
export interface ExecutionHooks {
  readonly asyncWorkFinished?: (info: AsyncWorkFinishedInfo) => void;
}
/** The validated execution arguments passed to `asyncWorkFinished`. */
export interface AsyncWorkFinishedInfo {
  readonly validatedExecutionArgs: ValidatedExecutionArgs;
}

/** The data, errors and extensions returned by an operation. */
export interface ExecutionResult<
  TData = Record<string, unknown>,
  TExtensions = Record<string, unknown>,
> {
  data?: TData | null;
  errors?: readonly GraphQLError[];
  extensions?: TExtensions;
}

/** An operation result with errors in their serialized form. */
export interface FormattedExecutionResult<
  TData = Record<string, unknown>,
  TExtensions = Record<string, unknown>,
> {
  data?: TData | null;
  errors?: readonly GraphQLFormattedError[];
  extensions?: TExtensions;
}

/** Execution inputs with the selected operation, fragments and coerced variables. */
export interface ValidatedExecutionArgs extends Omit<ExecutionArgs, 'variableValues'> {
  readonly operation: OperationDefinitionNode;
  readonly fragmentDefinitions: Record<string, FragmentDefinitionNode>;
  readonly fragments: Record<string, { readonly definition: FragmentDefinitionNode }>;
  readonly rawVariableValues: ExecutionArgs['variableValues'];
  readonly variableValues: VariableValues;
  readonly externalAbortSignal?: AbortSignal;
}

/** Prepared inputs for one subscription, reusable across source events. */
export interface ValidatedSubscriptionArgs extends ValidatedExecutionArgs {
  readonly operation: SubscriptionOperationDefinitionNode;
  readonly fieldResolver: NonNullable<ExecutionArgs['fieldResolver']>;
  readonly subscribeFieldResolver: NonNullable<ExecutionArgs['subscribeFieldResolver']>;
  readonly typeResolver: NonNullable<ExecutionArgs['typeResolver']>;
  readonly rootValue: unknown;
  readonly contextValue: unknown;
  readonly hideSuggestions: boolean;
  readonly enableEarlyExecution: boolean;
  readonly errorPropagation: boolean;
}

/** Lists response keys and indices from the root to the current field. */
export function responsePathAsArray(path: ResponsePath | undefined): (string | number)[] {
  const keys: (string | number)[] = [];
  for (let part = path; part; part = part.prev) keys.push(part.key);
  return keys.reverse();
}

function map<T, U>(
  value: PromiseOrValue<T>,
  convert: (value: T) => PromiseOrValue<U>,
): PromiseOrValue<U> {
  return pending(value) ? Promise.resolve(value).then(convert) : convert(value);
}

function fragmentsOf(document: DocumentNode): Record<string, FragmentDefinitionNode> {
  const fragments = Object.create(null) as Record<string, FragmentDefinitionNode>;
  for (const node of document.definitions) {
    if (node.kind === 'FragmentDefinition') fragments[node.name.value] = node;
  }
  return fragments;
}

/** Reads the matching property or calls it as a method on the parent value. */
export function defaultFieldResolver(
  source: unknown,
  args: Record<string, unknown>,
  context: unknown,
  info: GraphQLResolveInfo,
): unknown {
  if (source !== null && (typeof source === 'object' || typeof source === 'function')) {
    const value = (source as Record<string, unknown>)[info.fieldName];
    return typeof value === 'function' ? value.call(source, args, context, info) : value;
  }
}

function typeName(value: unknown): string | undefined {
  const name =
    typeof value === 'object' && value !== null && '__typename' in value
      ? value.__typename
      : undefined;
  return typeof name === 'string' ? name : undefined;
}

function resolveByPredicate(
  types?: readonly GraphQLObjectType[],
  hooks?: Readonly<Record<string, GraphQLIsTypeOfFn<unknown, unknown>>>,
): GraphQLTypeResolver<unknown, unknown> {
  return (value, context, info, abstract) => {
    const possible = types ?? info.schema.getPossibleTypes(abstract);
    let first = -1;
    let checks: PromiseOrValue<boolean>[] | undefined;
    try {
      for (let i = 0; i < possible.length; i++) {
        const type = possible[i];
        const result =
          (types
            ? hooks?.[type.name]?.(value, context, info)
            : type.isTypeOf?.(value, context, info)) ?? false;
        if (result === true && first < 0) first = i;
        if (typeof result !== 'boolean') {
          (checks ??= new Array(possible.length).fill(false))[i] = result;
        }
      }
      if (!checks?.some(pending)) return possible[first]?.name;
      if (first >= 0) checks[first] = true;
      return Promise.all(checks).then(success => possible[success.indexOf(true)]?.name);
    } catch (error) {
      if (checks) {
        for (const check of checks) {
          try {
            if (pending(check)) Promise.resolve(check).catch(() => undefined);
          } catch {}
        }
      }
      throw error;
    }
  };
}

const checkPossibleTypes = resolveByPredicate();
/** Resolves an interface or union using `__typename` or `isTypeOf`. */
export const defaultTypeResolver: GraphQLTypeResolver<unknown, unknown> = (
  value,
  context,
  info,
  abstract,
) => typeName(value) ?? checkPossibleTypes(value, context, info, abstract);

function checkedObject<T>(
  name: string,
  result: T,
  matches: PromiseOrValue<boolean>,
): PromiseOrValue<T> {
  // NOTE(@kitten): Bind continuations only for pending checks to avoid capturing each synchronous item.
  if (pending(matches)) {
    return Promise.resolve(matches).then((checkedObject<T>).bind(null, name, result));
  }
  if (!matches) throw new GraphQLError('Expected value to resolve to type "' + name + '".');
  return result;
}

function adaptedResult(
  type: GraphQLOutputType,
  value: unknown,
  context: unknown,
  info: (() => GraphQLResolveInfo) | undefined,
  check: GraphQLIsTypeOfFn<unknown, unknown> | undefined,
): unknown {
  if (type instanceof GraphQLNonNull) {
    return adaptedResult(type.ofType, value, context, info, check);
  }
  if (value == null) return value;
  if (type instanceof GraphQLEnumType) {
    if (!pending(value)) return value instanceof Error ? value : type.serialize(value);
    return Promise.resolve(value).then(result =>
      result == null || result instanceof Error ? result : type.serialize(result),
    );
  }
  if (type instanceof GraphQLObjectType && check) {
    return map(value, object =>
      object == null || object instanceof Error
        ? object
        : checkedObject(type.name, object, check(object, context, info!())),
    );
  }
  if (type instanceof GraphQLList) {
    const adaptItem = (entry: unknown) => {
      try {
        return adaptedResult(type.ofType, entry, context, info, check);
      } catch (cause) {
        return fieldFailure(cause);
      }
    };
    return map(value, entries => {
      if (entries === null || typeof entries !== 'object' || entries instanceof Error) {
        return entries;
      }
      if (Symbol.asyncIterator in entries && typeof entries[Symbol.asyncIterator] === 'function') {
        return {
          [Symbol.asyncIterator]() {
            const iterator = (entries as AsyncIterable<unknown>)[Symbol.asyncIterator]();
            return {
              async next() {
                const step = await iterator.next();
                return step.done ? step : { done: false, value: adaptItem(step.value) };
              },
              async return() {
                return (await iterator.return?.()) ?? { done: true, value: undefined };
              },
            } satisfies AsyncIterator<unknown>;
          },
        };
      }
      return Symbol.iterator in entries && typeof entries[Symbol.iterator] === 'function'
        ? new MappedList(entries as Iterable<unknown>, adaptItem)
        : entries;
    });
  }
  return value;
}

interface Adapted {
  readonly request: ExecutionRequest<ExecutionAdapter>;
  readonly adapter: ExecutionAdapter;
}

interface PathEntry {
  readonly path: ResponsePath;
  children: PathIndex | undefined;
}
type PathIndex = Map<string | number, PathEntry>;
class PathScope {
  index: PathIndex | undefined;
}
const emptyCoercedValues: Readonly<Record<string, unknown>> = Object.create(null);

interface FieldRouting {
  readonly coordinate: string;
  readonly parent: GraphQLObjectType;
  readonly name: string;
  readonly fields: ReturnType<GraphQLObjectType['getFields']>;
  readonly object: GraphQLObjectType | undefined;
  readonly enumOutput: boolean;
  readonly composite: boolean;
}

interface PathRecipe {
  readonly typename: string;
  children?: Map<string, PathRecipe>;
}

interface OperationRouting {
  readonly operation?: NativeOperation;
  readonly paths?: PathRecipe;
  dynamic?: Set<FieldRouting>;
  dynamicRoutes?: FieldRouting[];
  abstract?: Set<GraphQLAbstractType>;
  readonly fields: FieldRouting[];
  fieldIndex?: Map<FieldRouting, number>;
  visited?: Map<SelectionSet, Map<NativeObject, PathRecipe | undefined>>;
  bindings?: ResolverBindings;
}

interface BoundField {
  readonly route: FieldRouting;
  readonly definition: GraphQLField;
  readonly hook: ExecutionArgs['fieldResolver'];
  readonly subscribe: ExecutionArgs['subscribeFieldResolver'];
  readonly check: GraphQLIsTypeOfFn<unknown, unknown> | undefined;
}

interface ResolverBindings {
  readonly fields: BoundField[];
  dynamicCount: number;
  readonly subscriptionType: GraphQLObjectType | undefined;
  resolvers?: Record<string, FieldResolver<unknown, Record<string, unknown>, ExecutionAdapter>>;
  directResolvers?: Record<string, DirectColumnBinder<ExecutionAdapter>>;
  subscribeResolvers?: Record<
    string,
    FieldResolver<unknown, Record<string, unknown>, ExecutionAdapter>
  >;
}

interface DocumentRouting {
  readonly operations: Map<string | null, OperationRouting>;
  fragments?: Map<string, Fragment>;
  ordinary?: Schema;
  incremental?: Schema;
}

interface SchemaRouting {
  readonly native: Schema;
  readonly fields: Record<string, FieldRouting | undefined>;
  readonly authored: WeakMap<NativeDocument, DocumentRouting>;
}
const routingBySchema = new WeakMap<GraphQLSchema, SchemaRouting>();

function routing(schema: GraphQLSchema, native: Schema): SchemaRouting {
  let result = routingBySchema.get(schema);
  if (result?.native !== native) {
    result = { native, fields: Object.create(null), authored: new WeakMap() };
    routingBySchema.set(schema, result);
  }
  return result;
}

function fieldRouting(
  schema: GraphQLSchema,
  routes: SchemaRouting,
  coordinate: string,
): FieldRouting {
  let route = routes.fields[coordinate];
  if (!route) {
    const dot = coordinate.indexOf('.');
    const parent = schema.getType(coordinate.slice(0, dot)) as GraphQLObjectType;
    const name = coordinate.slice(dot + 1);
    const fields = parent.getFields();
    const named = getNamedType(fields[name]?.type);
    const object = named instanceof GraphQLObjectType ? named : undefined;
    const composite =
      !!object || named instanceof GraphQLInterfaceType || named instanceof GraphQLUnionType;
    route = routes.fields[coordinate] = {
      coordinate,
      parent,
      name,
      fields,
      composite,
      object,
      enumOutput: named instanceof GraphQLEnumType,
    };
  }
  return route;
}

interface VisitedChange {
  readonly set: SelectionSet;
  readonly parent: NativeObject;
  readonly existed: boolean;
  readonly previous: PathRecipe | undefined;
}

function expandRouting(
  schema: GraphQLSchema,
  native: Schema,
  document: NativeDocument,
  routes: SchemaRouting,
  owner: DocumentRouting,
  plan: OperationRouting,
  work: { parent: NativeObject; set: SelectionSet; path?: PathRecipe }[],
  journal?: VisitedChange[],
): void {
  const fieldIndex = (plan.fieldIndex ??= new Map());

  function expand(parent: NativeObject, set: SelectionSet, path?: PathRecipe) {
    const expanded = (plan.visited ??= new Map());
    let types = expanded.get(set);
    let existed = false;
    let previous: PathRecipe | undefined;
    if (!types) expanded.set(set, (types = new Map()));
    else if (types.has(parent)) {
      // NOTE(@kitten): Revisit a shared fragment at most once to route its descendants dynamically.
      existed = true;
      previous = types.get(parent);
      if (!previous || previous === path) return;
      path = undefined;
    }
    journal?.push({ set, parent, existed, previous });
    types.set(parent, path);
    work.push({ parent, set, path });
  }

  for (const { parent, set, path } of work) {
    for (const node of set.selections) {
      if (node.kind !== Kind.Field) {
        if (node.kind === Kind.FragmentSpread && !owner.fragments) {
          owner.fragments = new Map();
          for (const def of document.definitions) {
            if (def.kind === Kind.Fragment && !owner.fragments.has(def.name)) {
              owner.fragments.set(def.name, def);
            }
          }
        }
        const target = node.kind === Kind.InlineFragment ? node : owner.fragments!.get(node.name);
        if (!target) continue;

        const condition = target.typeCondition;
        if (
          !condition ||
          condition === parent.name ||
          hasPossibleType(native.possibleTypes.get(condition), parent)
        ) {
          expand(parent, target.selectionSet, path);
        }
        continue;
      }
      const field = parent.fieldMap.get(node.name);
      if (!field) continue;

      const route = fieldRouting(schema, routes, parent.name + '.' + node.name);
      if (!fieldIndex.has(route)) {
        fieldIndex.set(route, plan.fields.length);
        plan.fields.push(route);
      }
      if (!path && route.composite) {
        const dynamic = (plan.dynamic ??= new Set());
        if (!dynamic.has(route)) {
          dynamic.add(route);
          (plan.dynamicRoutes ??= []).push(route);
        }
      }
      const type = native.types.get(unwrapType(field.type));
      if (type?.kind === Kind.InterfaceType || type?.kind === Kind.UnionType) {
        (plan.abstract ??= new Set()).add(schema.getType(type.name) as GraphQLAbstractType);
      } else if (type?.kind === Kind.ObjectType && node.selectionSet) {
        if (!path) {
          expand(type, node.selectionSet);
          continue;
        }
        const key = node.alias ?? node.name;
        const children = (path.children ??= new Map());
        let child = children.get(key);
        if (!child) children.set(key, (child = { typename: type.name }));
        if (child.typename === type.name) {
          work.push({ parent: type, set: node.selectionSet, path: child });
        } else expand(type, node.selectionSet);
      }
    }
  }
}

// @ref LLP 0011#resolver-routing-by-coordinate
function operationRouting(
  schema: GraphQLSchema,
  native: Schema,
  document: NativeDocument,
  routes: SchemaRouting,
  owner: DocumentRouting,
  name: string | null,
): OperationRouting {
  let operation: NativeOperation;
  try {
    operation = getOperation(document, name);
  } catch (error) {
    if (!isRequestProblem(error)) throw error;
    return { fields: [] };
  }
  const root = rootType(native, operation.operation);
  if (!root) return { fields: [] };

  const paths: PathRecipe = { typename: root.name };
  const plan: OperationRouting = { operation, paths, fields: [] };
  expandRouting(schema, native, document, routes, owner, plan, [
    { parent: root, set: operation.selectionSet, path: paths },
  ]);
  if (!plan.abstract) {
    plan.fieldIndex = undefined;
    plan.visited = undefined;
    plan.dynamicRoutes = undefined;
  }
  owner.operations.set(name, plan);
  return plan;
}

function bindField(
  binding: BoundField,
  dynamic: boolean,
  resolvers: ResolverBindings['resolvers'],
  directResolvers: ResolverBindings['directResolvers'],
): void {
  const { route, definition } = binding;
  const adapt = binding.check || route.enumOutput || dynamic;
  if (binding.hook || adapt) {
    const hook = binding.hook;
    const isDirect = hook && hook !== defaultFieldResolver && !adapt;
    resolvers![route.coordinate] = isDirect
      ? (source, args, resolve, field) =>
          resolve.resolveDirect(source, args, field, route, definition, hook)
      : (source, args, resolve, field) => resolve.resolve(source, args, field, binding);
    if (isDirect && definition.args.length === 0) {
      directResolvers![route.coordinate] = (resolve, accessor) =>
        resolve.bindDirectBatch(accessor, route, definition, hook);
    } else if (directResolvers) delete directResolvers[route.coordinate];
  }
}

function bindResolvers(
  plan: OperationRouting,
  subscriptionType: GraphQLObjectType | undefined,
  fallback: ExecutionArgs['fieldResolver'],
  subscribeFallback: ExecutionArgs['subscribeFieldResolver'],
): ResolverBindings {
  const custom = fallback && fallback !== defaultFieldResolver;
  const customSubscribe = subscribeFallback && subscribeFallback !== defaultFieldResolver;
  let reusable = !plan.abstract || (!custom && !customSubscribe);
  const dynamicCount = plan.dynamic?.size ?? 0;
  const prior = reusable ? plan.bindings : undefined;
  let fields: BoundField[] | undefined =
    prior && prior.subscriptionType === subscriptionType && prior.dynamicCount === dynamicCount
      ? undefined
      : [];
  for (let i = 0; i < plan.fields.length; i++) {
    const route = plan.fields[i];
    const definition = route.fields[route.name];
    const hook = definition.resolve ?? fallback;
    const check = route.object?.isTypeOf;
    const subscribe =
      route.parent === subscriptionType ? (definition.subscribe ?? subscribeFallback) : undefined;
    if ((custom && hook === fallback) || (customSubscribe && subscribe === subscribeFallback)) {
      reusable = false;
    }
    const previous = prior?.fields[i];
    if (
      previous &&
      previous.definition === definition &&
      previous.hook === hook &&
      previous.check === check &&
      previous.subscribe === subscribe
    ) {
      fields?.push(previous);
    } else {
      fields ??= prior!.fields.slice(0, i);
      fields.push({ route, definition, hook, check, subscribe });
    }
  }

  if (!fields) return prior!;

  let needsResolvers = !!plan.abstract;
  let needsDirect = !!plan.abstract;
  if (!needsResolvers) {
    for (const binding of fields) {
      const { route, definition } = binding;
      const adapt = binding.check || route.enumOutput || plan.dynamic?.has(route);
      if (binding.hook || adapt) {
        needsResolvers = true;
        if (
          binding.hook &&
          binding.hook !== defaultFieldResolver &&
          !adapt &&
          definition.args.length === 0
        ) {
          needsDirect = true;
          break;
        }
      }
    }
  }
  const resolvers: ResolverBindings['resolvers'] = needsResolvers ? Object.create(null) : undefined;
  const directResolvers: ResolverBindings['directResolvers'] = needsDirect
    ? Object.create(null)
    : undefined;
  let subscribeResolvers: ResolverBindings['subscribeResolvers'];
  for (const binding of fields) {
    bindField(binding, !!plan.dynamic?.has(binding.route), resolvers, directResolvers);
    if (binding.route.parent === subscriptionType) {
      const bound: FieldResolver<unknown, Record<string, unknown>, ExecutionAdapter> = (
        source,
        args,
        resolve,
        field,
      ) =>
        map(resolve.resolve(source, args, field, binding, true), value =>
          resolve.subscriptionSource(value),
        );
      (subscribeResolvers ??= Object.create(null))[binding.route.coordinate] = bound;
    }
  }

  const bindings: ResolverBindings = {
    fields,
    dynamicCount,
    subscriptionType,
    resolvers,
    directResolvers,
    subscribeResolvers,
  };
  if (reusable) plan.bindings = bindings;
  return bindings;
}

interface InfoTemplate {
  readonly adapter: ExecutionAdapter;
  readonly fieldName: string;
  readonly parentType: GraphQLObjectType;
  readonly returnType: GraphQLOutputType;
  readonly schema: GraphQLSchema;
  readonly rootValue: unknown;
  readonly pathScope: PathScope | undefined;
}

interface LazyInfoExtra {
  path?: ResponsePath;
  nodes?: readonly FieldNode[];
  signal?: GraphQLResolveInfo['getAbortSignal'];
  descriptors?: Record<PropertyKey, PropertyDescriptor>;
}

// @ref LLP 0011#lazy-resolver-info
class LazyResolverInfo implements GraphQLResolveInfo {
  readonly #template: InfoTemplate;
  readonly #source: ResolverField | DirectColumnAccessor;
  readonly #index: number;
  #extra?: LazyInfoExtra;

  constructor(
    template: InfoTemplate,
    source: ResolverField | DirectColumnAccessor,
    index = -1,
    path?: ResponsePath,
  ) {
    this.#template = template;
    this.#source = source;
    this.#index = index;
    if (path) this.#extra = { path };
    return new Proxy(this, LazyResolverInfo.#handler);
  }

  get fieldName() {
    return this.#template.fieldName;
  }
  get parentType() {
    return this.#template.parentType;
  }
  get returnType() {
    return this.#template.returnType;
  }
  get schema() {
    return this.#template.schema;
  }
  get rootValue() {
    return this.#template.rootValue;
  }

  get fieldNodes() {
    const extra = (this.#extra ??= {});
    return (extra.nodes ??= publicFieldNodes(this.#source));
  }
  get path() {
    const extra = (this.#extra ??= {});
    if (extra.path) return extra.path;

    const template = this.#template;
    const source = this.#source;
    const index = this.#index;
    return (extra.path =
      index >= 0
        ? template.adapter.recordDirectPath(
            source as DirectColumnAccessor,
            index,
            template.parentType,
            template.pathScope,
          )
        : template.adapter.recordPath(
            source as ResolverField,
            template.parentType,
            template.pathScope,
          ));
  }
  get fragments() {
    return this.#template.adapter.readFragments();
  }
  get operation() {
    return this.#template.adapter.readOperation();
  }
  get variableValues() {
    const template = this.#template;
    return template.adapter.variableInfo(this.operation, this.#source.variables);
  }
  get getAbortSignal() {
    const extra = (this.#extra ??= {});
    if (extra.signal) return extra.signal;
    const source = this.#source;
    const index = this.#index;
    return (extra.signal =
      index >= 0
        ? () => (source as DirectColumnAccessor).signal(index)
        : () => (source as ResolverField).signal);
  }
  get getAsyncHelpers() {
    return this.#template.adapter.readAsyncHelpers();
  }

  static #materialize(target: LazyResolverInfo) {
    if (!(target instanceof LazyResolverInfo)) return;
    for (const key of infoKeys) {
      const descriptor = LazyResolverInfo.#handler.getOwnPropertyDescriptor!(target, key)!;
      Object.defineProperty(target, key, descriptor);
    }
    Object.setPrototypeOf(target, Object.prototype);
  }

  static readonly #handler: ProxyHandler<LazyResolverInfo> = {
    get: (target, key) => Reflect.get(target, key),
    ownKeys: target => (target instanceof LazyResolverInfo ? infoKeys : Reflect.ownKeys(target)),
    getOwnPropertyDescriptor(target, key) {
      if (!(target instanceof LazyResolverInfo)) {
        const own = Reflect.getOwnPropertyDescriptor(target, key);
        return own;
      }
      if (key === 'fieldName') {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: target.#template.fieldName,
        };
      }
      if (key === 'returnType') {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: target.#template.returnType,
        };
      }
      if (key === 'parentType') {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: target.#template.parentType,
        };
      }
      if (key === 'schema') {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: target.#template.schema,
        };
      }
      if (key === 'rootValue') {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: target.#template.rootValue,
        };
      }
      if (!Object.hasOwn(infoDescriptors, key)) return;

      const getter = infoDescriptors[key].get;
      if (!getter) return;
      if (key === 'getAbortSignal') {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: target.getAbortSignal,
        };
      }

      const extra = (target.#extra ??= {});
      const descriptors = (extra.descriptors ??= {});
      return (descriptors[key] ??= {
        configurable: true,
        enumerable: true,
        get: getter.bind(target),
      });
    },
    set(target, key, value, receiver) {
      LazyResolverInfo.#materialize(target);
      return Reflect.set(target, key, value, receiver);
    },
    defineProperty(target, key, descriptor) {
      LazyResolverInfo.#materialize(target);
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty(target, key) {
      LazyResolverInfo.#materialize(target);
      return Reflect.deleteProperty(target, key);
    },
    preventExtensions(target) {
      LazyResolverInfo.#materialize(target);
      return Reflect.preventExtensions(target);
    },
  };
}

const infoKeys = [
  'fieldName',
  'fieldNodes',
  'returnType',
  'parentType',
  'path',
  'schema',
  'fragments',
  'rootValue',
  'operation',
  'variableValues',
  'getAbortSignal',
  'getAsyncHelpers',
] satisfies (keyof GraphQLResolveInfo)[];

const infoDescriptors: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(
  LazyResolverInfo.prototype,
);

function publicFieldNodes(
  field: Pick<ResolverField, 'node' | 'mergedNodes'>,
): readonly FieldNode[] {
  return field.mergedNodes
    ? field.mergedNodes.map(node => viewNativeNode(node) as FieldNode)
    : [viewNativeNode(field.node) as FieldNode];
}

interface ArgumentLayout {
  readonly native: ResolverField['definition']['arguments'];
  readonly public: GraphQLField['args'];
  readonly scalar: readonly boolean[] | undefined;
  readonly allScalar: boolean;
  readonly identity?: InputIdentity;
}

class ExecutionAdapter {
  private operation: OperationDefinitionNode | null | undefined;
  private fragments: Record<string, FragmentDefinitionNode> | undefined;
  private variables: VariableValues | undefined;
  preparedInputs: ValueMap | undefined;
  private argumentLayout: ArgumentLayout | undefined;
  private argumentLayouts?: Map<ArgumentLayout['native'], ArgumentLayout>;
  private paths: PathScope | undefined;
  private tracked: Set<Promise<unknown>> | undefined;
  private helpers: GraphQLResolveInfoHelpers | undefined;
  private asyncHelpers: GraphQLResolveInfo['getAsyncHelpers'] | undefined;
  private lastRoute?: FieldRouting;
  private lastTemplate?: InfoTemplate;
  private infoTemplates?: Map<FieldRouting, InfoTemplate>;

  constructor(
    private readonly args: Omit<ExecutionArgs, 'variableValues'>,
    private readonly routes: SchemaRouting,
    private readonly plan: OperationRouting,
    private readonly compactPaths: boolean,
    private subscriptionPaths: PathScope | undefined,
    readonly schema: GraphQLSchema,
    private readonly document: DocumentNode,
    private readonly contextValue: unknown,
    readonly rootValue: unknown,
    private readonly variableValues: ExecutionArgs['variableValues'],
  ) {}

  private getAsyncHelpers(): GraphQLResolveInfoHelpers {
    return (this.helpers ??= {
      promiseAll: values => {
        const result = Promise.all(values);
        if (this.args.hooks?.asyncWorkFinished) this.getAsyncHelpers().track(values);
        return result;
      },
      track: promises => {
        for (const task of promises) {
          if (!pending(task)) continue;
          const work = Promise.resolve(task);
          const active = (this.tracked ??= new Set());
          active.add(work);
          void work.then(
            () => active.delete(work),
            () => active.delete(work),
          );
        }
      },
    });
  }

  private readPathScope(): PathScope {
    return this.subscriptionPaths ?? (this.paths ??= new PathScope());
  }

  private recordPathKeys(
    keys: readonly (string | number)[],
    leaf: boolean,
    parentName: string,
    scope = this.readPathScope(),
  ): ResponsePath {
    const last = keys.length - 1;
    const terminal = this.compactPaths && leaf ? keys[last] : undefined;
    const end = terminal === undefined ? last : last - 1;
    let prev: ResponsePath | undefined;
    let entries = (scope.index ??= new Map());
    let recipe = this.plan.paths;
    for (let index = 0; index <= end; index++) {
      const key = keys[index];
      const isField = typeof key === 'string';
      const recipeType = recipe?.typename;
      if (isField) recipe = recipe?.children?.get(key);
      let entry = entries.get(key);
      if (!entry) {
        const typename = !isField ? undefined : index === last ? parentName : recipeType;
        entry = { path: { prev, key, typename }, children: undefined };
        entries.set(key, entry);
      }
      prev = entry.path;
      if (index < end) entries = entry.children ??= new Map();
    }

    return terminal === undefined ? prev! : { prev, key: terminal, typename: parentName };
  }

  recordPath(
    field: ResolverField,
    parent: GraphQLObjectType,
    scope = this.readPathScope(),
  ): ResponsePath {
    return this.recordPathKeys(field.path(), field.children === undefined, parent.name, scope);
  }

  recordDirectPath(
    accessor: DirectColumnAccessor,
    index: number,
    parent: GraphQLObjectType,
    scope = this.readPathScope(),
  ): ResponsePath {
    return this.recordPathKeys(accessor.path(index), !accessor.hasChildren, parent.name, scope);
  }

  readAsyncHelpers(): GraphQLResolveInfo['getAsyncHelpers'] {
    return (this.asyncHelpers ??= this.getAsyncHelpers.bind(this));
  }

  readFragments(): Record<string, FragmentDefinitionNode> {
    return (this.fragments ??= fragmentsOf(this.document));
  }

  readOperation(): OperationDefinitionNode {
    return (this.operation ??= this.plan.operation
      ? (viewNativeNode(this.plan.operation) as OperationDefinitionNode)
      : getOperationAST(this.document, this.args.operationName))!;
  }

  variableInfo(
    operation: OperationDefinitionNode,
    coerced: Readonly<Record<string, unknown>>,
  ): VariableValues {
    if (this.variables) return this.variables;

    const definitions = operation.variableDefinitions;
    if (!definitions?.length) {
      return (this.variables = {
        sources: Object.create(null),
        coerced: finishInput(createValueMap()),
      });
    }

    let values: VariableValues | undefined;
    const read = () =>
      (values ??= variableMetadata(
        this.schema,
        definitions,
        this.variableValues,
        this.plan.operation!.variables,
        createValueMap(),
        coerced,
      ));
    return (this.variables = {
      get sources() {
        return read().sources;
      },
      get coerced() {
        return read().coerced;
      },
    });
  }

  static adaptMethod(
    method: Function,
    source: unknown,
    coerced: ValueMap,
    adapter: ExecutionAdapter,
    field: ResolverField,
  ): unknown {
    const route = adapter.routes.fields[field.coordinate!]!;
    const definition = route.fields[route.name];
    const args = field.definition.arguments.length
      ? adapter.adaptArguments(definition.args, coerced, field)
      : createValueMap();
    return method.call(
      source,
      args,
      adapter.contextValue,
      adapter.info(field, route.parent, definition.type, undefined),
    );
  }

  private templateFor(route: FieldRouting, type: GraphQLOutputType): InfoTemplate {
    if (
      this.lastRoute === route &&
      this.lastTemplate!.returnType === type &&
      this.lastTemplate!.pathScope === this.subscriptionPaths
    ) {
      return this.lastTemplate!;
    }
    let template = this.infoTemplates?.get(route);
    if (
      !template ||
      template.returnType !== type ||
      template.pathScope !== this.subscriptionPaths
    ) {
      template = {
        adapter: this,
        fieldName: route.name,
        parentType: route.parent,
        returnType: type,
        schema: this.schema,
        rootValue: this.rootValue,
        pathScope: this.subscriptionPaths,
      };
      if (!this.lastRoute || this.lastRoute === route) {
        this.lastRoute = route;
        this.lastTemplate = template;
      } else {
        (this.infoTemplates ??= new Map()).set(route, template);
      }
    }
    return template;
  }

  abstractInfo(field: ResolverField): GraphQLResolveInfo {
    const route = this.routes.fields[field.coordinate!]!;
    return new LazyResolverInfo(this.templateFor(route, route.fields[route.name].type), field);
  }

  bindDirectBatch(
    accessor: DirectColumnAccessor,
    route: FieldRouting,
    definition: GraphQLField,
    hook: GraphQLFieldResolver<unknown, unknown>,
  ): (source: unknown, index: number) => unknown {
    const template = this.templateFor(route, definition.type);
    const contextValue = this.contextValue;
    return (source, index) =>
      hook(source, createValueMap(), contextValue, new LazyResolverInfo(template, accessor, index));
  }

  resolveDirect(
    source: unknown,
    coerced: ValueMap,
    field: ResolverField,
    route: FieldRouting,
    definition: GraphQLField,
    hook: GraphQLFieldResolver<unknown, unknown>,
  ): unknown {
    const type = definition.type;
    const args = field.definition.arguments.length
      ? this.adaptArguments(definition.args, coerced, field)
      : createValueMap();
    return hook(
      source,
      args,
      this.contextValue,
      new LazyResolverInfo(this.templateFor(route, type), field),
    );
  }

  info(
    field: ResolverField,
    parent: GraphQLObjectType,
    type: GraphQLOutputType,
    path: ResponsePath | undefined,
  ): GraphQLResolveInfo {
    return new LazyResolverInfo(
      {
        adapter: this,
        fieldName: field.node.name,
        parentType: parent,
        returnType: type,
        schema: this.schema,
        rootValue: this.rootValue,
        pathScope: this.subscriptionPaths,
      },
      field,
      -1,
      path,
    );
  }

  resolve(
    source: unknown,
    coerced: Readonly<Record<string, unknown>>,
    field: ResolverField,
    binding: BoundField,
    subscription = false,
  ): unknown {
    const { route, definition, check } = binding;
    const hook = subscription ? binding.subscribe : binding.hook;
    const resolver =
      hook === defaultFieldResolver && !field.definition.arguments.length ? undefined : hook;
    const { parent, name, enumOutput } = route;
    const adaptOutput = !subscription && (enumOutput || !!check);
    const type = definition.type;
    const path = this.plan.dynamic?.has(route) ? this.recordPath(field, parent) : undefined;
    let callback: Function | null | undefined = resolver;
    let property: unknown;
    if (
      !callback &&
      source !== null &&
      (typeof source === 'object' || typeof source === 'function')
    ) {
      property = (source as Record<string, unknown>)[name];
      if (typeof property === 'function') callback = property;
    }
    if (!callback) {
      if (!adaptOutput) return property;
      let resolverInfo: GraphQLResolveInfo | undefined;
      return adaptedResult(
        type,
        property,
        this.contextValue,
        check ? () => (resolverInfo ??= this.info(field, parent, type, path)) : undefined,
        check,
      );
    }

    const nativeArgs = field.definition.arguments;
    const argsMap = nativeArgs.length
      ? this.adaptArguments(definition.args, coerced, field)
      : createValueMap();
    const resolverInfo = this.info(field, parent, type, path);
    const value: unknown = resolver
      ? resolver(source, argsMap, this.contextValue, resolverInfo)
      : callback.call(source, argsMap, this.contextValue, resolverInfo);
    return adaptOutput
      ? adaptedResult(type, value, this.contextValue, check ? () => resolverInfo : undefined, check)
      : value;
  }

  private adaptArguments(
    publicArgs: GraphQLField['args'],
    coerced: ValueMap,
    field: ResolverField,
  ): Record<string, unknown> {
    const nativeArgs = field.definition.arguments;
    let layout = this.argumentLayout;
    if (layout && layout.native !== nativeArgs) layout = this.argumentLayouts?.get(nativeArgs);
    if (layout?.public !== publicArgs) {
      const ordered =
        nativeArgs.length === publicArgs.length &&
        nativeArgs.every((argument, index) => argument.name === publicArgs[index].name);
      let composite = false;
      const scalar = ordered
        ? publicArgs.map(argument => {
            const named = argumentNamedType(argument);
            const list = named instanceof GraphQLScalarType && hasPreparedList(argument);
            composite ||= list || named instanceof GraphQLInputObjectType;
            return named instanceof GraphQLScalarType && !list;
          })
        : undefined;
      layout = {
        native: nativeArgs,
        public: publicArgs,
        scalar,
        allScalar: !!scalar?.every(Boolean),
        identity: composite && !scalarHooks(this.schema).size ? {} : undefined,
      };
      if (!this.argumentLayout || this.argumentLayout.native === nativeArgs) {
        this.argumentLayout = layout;
      } else (this.argumentLayouts ??= new Map()).set(nativeArgs, layout);
    }
    if (layout.allScalar) return Object.assign(createValueMap(), coerced);
    if (layout.scalar) {
      return this.writeArguments(publicArgs, coerced, layout.scalar, layout.identity);
    }

    const args = Object.assign(createValueMap(), coerced);
    for (const argument of publicArgs) {
      const name = argument.name;
      if (Object.hasOwn(args, name)) args[name] = adaptInput(argument.type, args[name]);
    }

    return args;
  }

  private writeArguments(
    publicArgs: GraphQLField['args'],
    coerced: ValueMap,
    scalar: readonly boolean[],
    identity?: InputIdentity,
  ): Record<string, unknown> {
    const args = createValueMap();
    for (let index = 0; index < publicArgs.length; index++) {
      const argument = publicArgs[index];
      const name = argument.name;
      const value = coerced[name];
      if (value === undefined && !Object.hasOwn(coerced, name)) continue;
      args[name] = scalar[index] ? value : adaptInput(argument.type, value, identity);
    }
    return args;
  }

  declare private thrown?: { cause: unknown };

  async throwInto(source: AsyncIterableIterator<GraphQLResult>, cause: unknown): Promise<never> {
    this.thrown = { cause };
    await source.return?.().catch(() => undefined);
    throw cause;
  }

  useSubscriptionInputs(args: ValidatedSubscriptionArgs): void {
    this.operation = args.operation;
    this.fragments = args.fragmentDefinitions;
    this.variables = args.variableValues;
  }

  subscriptionSource(value: unknown): unknown {
    if (!this.subscriptionPaths) return value;
    if (
      !value ||
      typeof value !== 'object' ||
      value instanceof Error ||
      !(Symbol.asyncIterator in value) ||
      typeof value[Symbol.asyncIterator] !== 'function'
    ) {
      return value;
    }
    const source = value as AsyncIterable<unknown>;
    return {
      [Symbol.asyncIterator]: () => {
        const iterator = source[Symbol.asyncIterator]();
        // NOTE(@kitten): Native cancellation closes the source through return, even for throw.
        return {
          next: () => iterator.next(),
          return: async () => {
            if (this.thrown && iterator.throw) {
              const step = await iterator.throw(this.thrown.cause);
              if (step.done) return step;
            }
            return iterator.return?.();
          },
        };
      },
    };
  }

  resetPaths(): void {
    this.subscriptionPaths = new PathScope();
  }

  finish(validated?: ValidatedSubscriptionArgs): void {
    const callback = this.args.hooks?.asyncWorkFinished;
    if (!callback) return;
    const notify = () => {
      if (validated) {
        callback({ validatedExecutionArgs: validated });
        return;
      }
      const operation = this.readOperation();
      if (!operation) return;

      const inputs =
        this.preparedInputs ??
        (!operation.variableDefinitions?.length ? emptyCoercedValues : undefined);
      if (!inputs) return;

      const { sources, coerced } = this.variableInfo(operation, inputs);
      callback({
        validatedExecutionArgs: validatedArgs(
          this.args,
          this.variableValues,
          operation,
          this.readFragments(),
          {
            sources,
            coerced,
          },
        ),
      });
    };
    const tracked = this.tracked;
    if (tracked?.size) void Promise.allSettled([...tracked]).then(notify);
    else queueMicrotask(notify);
  }

  bindAbstractResolvers(
    abstractTypes: Set<GraphQLAbstractType>,
    native: Schema,
    nativeDocument: NativeDocument,
    owner: DocumentRouting,
    bindings: ResolverBindings,
    fallback: ExecutionArgs['fieldResolver'],
    subscribeFallback: ExecutionArgs['subscribeFieldResolver'],
  ) {
    const adapter = this;
    const { args, routes, plan: planned, schema, contextValue } = this;
    const { resolvers, directResolvers, subscriptionType } = bindings;
    const abstractResolvers: Record<
      string,
      NonNullable<ExecutionRequest<ExecutionAdapter>['abstractResolvers']>[string]
    > = Object.create(null);
    let registeredAbstract = 0;

    function ensureConcrete(abstractName: string, concreteName: string, field: ResolverField) {
      const concrete = native.types.get(concreteName);
      if (
        concrete?.kind !== Kind.ObjectType ||
        !hasPossibleType(native.possibleTypes.get(abstractName), concrete)
      ) {
        return;
      }

      const parent: NativeObject = concrete;
      const visited = (planned.visited ??= new Map());
      let work: { parent: NativeObject; set: SelectionSet }[] | undefined;
      let journal: VisitedChange[] | undefined;
      function seed(set: SelectionSet | null | undefined) {
        if (!set) return;
        const types = visited.get(set);
        const existed = !!types?.has(parent);
        const previous = existed ? types!.get(parent) : undefined;
        if (!existed || previous) {
          (journal ??= []).push({ set, parent, existed, previous });
          if (!types) visited.set(set, new Map([[parent, undefined]]));
          else types.set(parent, undefined);
          (work ??= []).push({ parent, set });
        }
      }
      const nodes = field.mergedNodes;
      if (nodes) {
        for (const node of nodes) seed(node.selectionSet);
      } else seed(field.node.selectionSet);
      if (work) {
        const priorFields = planned.fields.length;
        const priorDynamic = planned.dynamicRoutes?.length ?? 0;
        const priorAbstract = abstractTypes.size;
        try {
          expandRouting(schema, native, nativeDocument, routes, owner, planned, work, journal);
        } catch (error) {
          for (let i = journal!.length - 1; i >= 0; i--) {
            const entry = journal![i];
            const types = visited.get(entry.set);
            if (!types) continue;
            if (entry.existed) types.set(entry.parent, entry.previous);
            else {
              types.delete(entry.parent);
              if (!types.size) visited.delete(entry.set);
            }
          }

          for (let i = planned.fields.length - 1; i >= priorFields; i--) {
            planned.fieldIndex?.delete(planned.fields[i]);
          }

          planned.fields.length = priorFields;
          if (planned.dynamicRoutes) {
            for (let i = planned.dynamicRoutes.length - 1; i >= priorDynamic; i--) {
              planned.dynamic?.delete(planned.dynamicRoutes[i]);
            }
            planned.dynamicRoutes.length = priorDynamic;
          }
          if (abstractTypes.size > priorAbstract) {
            let index = 0;
            for (const entry of abstractTypes) {
              if (index++ >= priorAbstract) abstractTypes.delete(entry);
            }
          }
          throw error;
        }
      }

      const boundCount = bindings.fields.length;
      let added: BoundField[] | undefined;
      if (boundCount < planned.fields.length) {
        added = [];
        for (let i = boundCount; i < planned.fields.length; i++) {
          const route = planned.fields[i];
          const definition = route.fields[route.name];
          added.push({
            route,
            definition,
            hook: definition.resolve ?? fallback,
            check: route.object?.isTypeOf,
            subscribe:
              route.parent === subscriptionType
                ? (definition.subscribe ?? subscribeFallback)
                : undefined,
          });
        }
      }
      const dynamicRoutes = planned.dynamicRoutes;
      if (dynamicRoutes && bindings.dynamicCount < dynamicRoutes.length) {
        const fieldIndex = planned.fieldIndex!;
        for (let i = bindings.dynamicCount; i < dynamicRoutes.length; i++) {
          const index = fieldIndex.get(dynamicRoutes[i])!;
          if (index < boundCount) {
            bindField(bindings.fields[index], true, resolvers, directResolvers);
          }
        }
        bindings.dynamicCount = dynamicRoutes.length;
      }
      if (added) {
        for (const binding of added) {
          bindings.fields.push(binding);
          bindField(binding, !!planned.dynamic?.has(binding.route), resolvers, directResolvers);
        }
      }
      if (registeredAbstract < abstractTypes.size) {
        for (const next of abstractTypes) {
          if (!Object.hasOwn(abstractResolvers, next.name)) register(next);
        }
      }
    }

    let register: (type: GraphQLAbstractType) => void;
    register = type => {
      const hook = type.resolveType ?? args.typeResolver ?? defaultTypeResolver;
      const useDefault = hook === defaultTypeResolver;
      const possible = schema.getPossibleTypes(type);
      let checks: Record<string, GraphQLIsTypeOfFn<unknown, unknown>> | undefined;
      for (const object of possible) {
        const check = object.isTypeOf;
        if (check) (checks ??= Object.create(null))[object.name] = check.bind(object);
      }

      const resolveType = useDefault ? resolveByPredicate(possible, checks) : hook;
      let lastSet: SelectionSet | undefined;
      let lastName: string | undefined;
      function ready(name: string, field: ResolverField): string {
        const set = field.mergedNodes ? undefined : field.node.selectionSet;
        if (set && set === lastSet && name === lastName) return name;
        ensureConcrete(type.name, name, field);
        if (set) {
          lastSet = set;
          lastName = name;
        }
        return name;
      }
      function complete(
        value: unknown,
        field: ResolverField,
        info: GraphQLResolveInfo | undefined,
        name: string | undefined,
      ): PromiseOrValue<string | undefined> {
        if (typeof name !== 'string') return name;

        const check = checks?.[name];
        if (!check) return ready(name, field);

        const checked = checkedObject(
          name,
          name,
          check(value, contextValue, info ?? adapter.abstractInfo(field)),
        );
        if (pending(checked)) {
          const signal = field.signal;
          return Promise.resolve(checked).then(resolved =>
            signal.aborted ? undefined : ready(resolved, field),
          );
        }
        return ready(checked, field);
      }
      abstractResolvers[type.name] = (value, _resolve, field) => {
        let name: PromiseOrValue<string | undefined> = useDefault ? typeName(value) : undefined;
        let info: GraphQLResolveInfo | undefined;
        if (name === undefined) {
          info = adapter.abstractInfo(field);
          name = resolveType(value, contextValue, info, type);
        }
        if (!checks && typeof name === 'string') return ready(name, field);

        let result: PromiseOrValue<string | undefined>;
        if (pending(name)) {
          const signal = field.signal;
          result = Promise.resolve(name).then(resolved =>
            signal.aborted ? undefined : complete(value, field, info, resolved),
          );
        } else result = complete(value, field, info, name);
        if (args.hooks?.asyncWorkFinished && pending(result)) {
          adapter.getAsyncHelpers().track([result]);
        }
        return result;
      };
      registeredAbstract++;
    };

    for (const type of abstractTypes) register(type);
    return abstractResolvers;
  }
}

function expansionLimits({
  maxResponseNodes: total = Infinity,
  maxNestedListExpansion: nested = Infinity,
}: NonNullable<ExecutionArgs['options']>) {
  if (total === Infinity && nested === Infinity) return;
  if (total !== Infinity && (!Number.isSafeInteger(total) || total <= 0)) {
    throw new RangeError('maxResponseNodes must be a positive safe integer or Infinity.');
  }
  if (nested !== Infinity && (!Number.isSafeInteger(nested) || nested <= 0)) {
    throw new RangeError('maxNestedListExpansion must be a positive safe integer or Infinity.');
  }
  return { total, ordinary: nested, introspection: nested };
}

function localSubscriptionErrors(operation: NativeOperation | undefined): boolean {
  return (
    operation?.operation === 'subscription' &&
    operation.directives.some(
      directive => directive.name === 'experimental_disableErrorPropagation',
    )
  );
}

function adapt(
  args: ExecutionArgs,
  mode: 'execute' | 'subscribe' | 'incremental' = 'execute',
): Adapted {
  return adaptRequest(args, mode, args.variableValues, args.abortSignal ?? undefined);
}

function adaptRequest(
  args: Omit<ExecutionArgs, 'variableValues'>,
  mode: 'execute' | 'subscribe' | 'incremental' | 'source',
  variableValues: ExecutionArgs['variableValues'],
  abortSignal: AbortSignal | undefined,
  subscription?: SubscriptionInputs,
): Adapted {
  const { schema, document, contextValue, rootValue, options } = args;
  const parsed = parsedDocument(document);
  const nativeDocument = subscription?.nativeDocument ?? parsed ?? toNativeDocument(document);
  const projected = toNativeSchema(schema);
  const plan = args[inputPlan] ?? shimInputPlan(schema);
  const scalars = plan?.scalars;
  const native = scalars?.size ? checkedSchema(schema, projected) : projected;
  const routes = routing(schema, native);
  const existing = parsed ? routes.authored.get(parsed) : subscription?.routing;
  const owner: DocumentRouting = existing ?? { operations: new Map() };
  if (!existing) {
    if (parsed) routes.authored.set(parsed, owner);
    else if (subscription) subscription.routing = owner;
  }
  const nativeSchema =
    mode === 'incremental'
      ? (owner.incremental ??= compatibilitySchema(native, nativeDocument, true))
      : (owner.ordinary ??= compatibilitySchema(native, nativeDocument));
  const name = args.operationName ?? null;
  const planned =
    owner.operations.get(name) ??
    operationRouting(schema, native, nativeDocument, routes, owner, name);
  const adapter = new ExecutionAdapter(
    args,
    routes,
    planned,
    mode === 'execute',
    mode === 'subscribe' ? new PathScope() : undefined,
    schema,
    document,
    contextValue,
    rootValue,
    variableValues,
  );
  const onPrepared =
    !subscription && args.hooks?.asyncWorkFinished
      ? (values: ValueMap) => {
          adapter.preparedInputs = values;
        }
      : undefined;
  const source = mode === 'subscribe' || mode === 'source';
  const subscriptionType = source ? schema.getSubscriptionType() : undefined;
  const fallback = args.fieldResolver;
  const subscribeFallback = source ? args.subscribeFieldResolver : undefined;
  const bindings = bindResolvers(planned, subscriptionType, fallback, subscribeFallback);
  const { resolvers, directResolvers, subscribeResolvers } = bindings;
  const abstractResolvers = planned.abstract
    ? adapter.bindAbstractResolvers(
        planned.abstract,
        native,
        nativeDocument,
        owner,
        bindings,
        fallback,
        subscribeFallback,
      )
    : undefined;

  return {
    adapter,
    request: {
      schema: nativeSchema,
      document: nativeDocument,
      operationName: args.operationName,
      root: rootValue,
      context: adapter,
      variables: variableValues ?? undefined,
      scalars: scalars?.size ? scalars : undefined,
      signal: abortSignal,
      maxFieldErrors: options?.maxFieldErrors,
      [responseLimits]: options && expansionLimits(options),
      [inputPlan]: plan,
      resolvers,
      subscribeResolvers,
      abstractResolvers,
      validate: false,
      [defaultMethod]: ExecutionAdapter.adaptMethod,
      [directResolver]: directResolvers,
      [returnedErrors]: true,
      [disableErrorPropagation]:
        subscription?.localErrors ??
        (mode === 'subscribe' && localSubscriptionErrors(planned.operation)),
      [preparedVariables]: onPrepared,
    } as ExecutionRequest<ExecutionAdapter>,
  };
}

function resultView(result: GraphQLResult): ExecutionResult {
  if (!result.errors) return result as ExecutionResult;
  const { errors: records, ...data } = result;
  const requestFailed = !('data' in result);
  return {
    ...data,
    errors: records.map(record => {
      const error = fromResponseError(record);
      if (
        requestFailed &&
        Array.isArray(error.extensions.inputPath) &&
        error.extensions.code == null
      ) {
        error.extensions.code = 'BAD_USER_INPUT';
      }
      return error;
    }),
  };
}

/** Executes a parsed operation and returns its result directly or as a promise. */
export function execute(args: ExecutionArgs): PromiseOrValue<ExecutionResult> {
  const adapted = adapt(args);
  return map(executeNative(adapted.request), result => {
    adapted.adapter.finish();
    return resultView(result);
  });
}

/** Executes a parsed operation and throws if completion is asynchronous. */
export function executeSync(args: ExecutionArgs): ExecutionResult {
  const result = execute(args);
  if (pending(result)) throw new Error('GraphQL execution did not complete synchronously.');
  return result;
}

type EventStep = IteratorResult<ExecutionResult, void>;

class MappedStream implements AsyncGenerator<ExecutionResult, void, void> {
  // NOTE(@kitten): An undefined tail means no pull has started. A null tail means the previous pull settled.
  #tail?: Promise<EventStep> | null;
  #pending = 0;
  #closed = false;
  readonly #source: AsyncIterableIterator<GraphQLResult>;
  readonly #adapter: ExecutionAdapter;
  readonly #signal?: AbortSignal;

  constructor(
    source: AsyncIterableIterator<GraphQLResult>,
    adapter: ExecutionAdapter,
    signal?: AbortSignal,
  ) {
    this.#source = source;
    this.#adapter = adapter;
    this.#signal = signal;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  readonly #pull = async (): Promise<EventStep> => {
    try {
      const step = await this.#source.next();
      this.#signal?.throwIfAborted();
      if (step.done) return { done: true, value: undefined };
      this.#adapter.finish();
      this.#adapter.resetPaths();
      const value = resultView(step.value);
      return value === step.value
        ? (step as IteratorYieldResult<ExecutionResult>)
        : { done: false, value };
    } catch (cause) {
      this.#closed = true;
      throw cause;
    } finally {
      if (!--this.#pending) this.#tail = null;
    }
  };

  next(): Promise<EventStep> {
    this.#pending++;
    return (this.#tail = this.#tail ? this.#tail.then(this.#pull, this.#pull) : this.#pull());
  }

  async return(): Promise<EventStep> {
    const closed = this.#source.return?.();
    if (this.#closed || this.#signal?.aborted) void closed?.catch(() => undefined);
    else {
      this.#closed = true;
      await (this.#tail === undefined ? closed?.catch(() => undefined) : closed);
    }
    return { done: true, value: undefined };
  }

  throw(cause: unknown) {
    this.#closed = true;
    return this.#adapter.throwInto(this.#source, cause);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.return();
  }
}

/** Starts a stream of subscription results or returns setup errors. */
export function subscribe(
  args: ExecutionArgs,
): PromiseOrValue<AsyncGenerator<ExecutionResult, void, void> | ExecutionResult> {
  const adapted = adapt(args, 'subscribe');
  return map(subscribeNative(adapted.request), result =>
    'next' in result
      ? new MappedStream(result, adapted.adapter, adapted.request.signal)
      : resultView(result),
  );
}

// @ref LLP 0011#subscription-boundary
interface SubscriptionInputs {
  readonly localErrors: boolean;
  routing?: DocumentRouting;
  readonly operationName: ExecutionArgs['operationName'];
  readonly schema: GraphQLSchema;
  readonly document: DocumentNode;
  readonly operation: OperationDefinitionNode;
  readonly nativeDocument: NativeDocument;
  readonly prepared: SplitSubscription<ExecutionAdapter>;
}

const subscriptions = new WeakMap<VariableValues, SubscriptionInputs>();

/** Prepares one subscription without invoking the source resolver. */
export function validateSubscriptionArgs(
  args: ExecutionArgs,
): readonly GraphQLError[] | ValidatedSubscriptionArgs {
  const { schema, document, operationName, variableValues } = args;
  assertValidSchema(schema);
  const operation = getOperationAST(document, operationName);
  if (!operation) return [new GraphQLError('The operation could not be determined.')];
  if (operation.operation !== 'subscription') {
    throw new GraphQLError('Expected subscription operation.');
  }

  const nativeDocument = parsedDocument(document) ?? toNativeDocument(document);
  const projected = toNativeSchema(schema);
  const plan = args[inputPlan] ?? shimInputPlan(schema);
  const scalars = plan?.scalars;
  const native = scalars?.size ? checkedSchema(schema, projected) : projected;
  // @ref LLP 0011#subscription-boundary
  let variables: Record<string, unknown> | undefined;
  let supplied: Record<string, unknown> | undefined;
  if (variableValues && operation.variableDefinitions?.length) {
    const raw = (supplied = createValueMap());
    variables = createValueMap();
    for (const definition of operation.variableDefinitions) {
      const name = definition.variable.name.value;
      if (!Object.hasOwn(variableValues, name)) continue;
      Object.defineProperty(variables, name, {
        configurable: true,
        get() {
          const value = variableValues[name];
          raw[name] = value;
          return value;
        },
      });
    }
  }
  const prepared = prepareSplitSubscription<ExecutionAdapter>({
    schema: compatibilitySchema(native, nativeDocument),
    document: nativeDocument,
    operationName,
    variables,
    scalars: scalars?.size ? scalars : undefined,
    [inputPlan]: plan,
    signal: args.abortSignal ?? undefined,
    validate: false,
  } as ExecutionRequest<ExecutionAdapter>);
  if ('errors' in prepared) return resultView(prepared).errors!;

  const values = variableMetadata(
    schema,
    operation.variableDefinitions ?? [],
    supplied,
    prepared.operation.variables,
    createValueMap(),
    prepared.variables,
  );
  const localErrors = localSubscriptionErrors(prepared.operation);
  subscriptions.set(values, {
    localErrors,
    schema,
    document,
    operationName,
    operation,
    nativeDocument,
    prepared,
  });
  return {
    ...validatedArgs(args, variableValues, operation, fragmentsOf(document), values),
    operation: operation as SubscriptionOperationDefinitionNode,
    rootValue: args.rootValue,
    contextValue: args.contextValue,
    hideSuggestions: args.hideSuggestions ?? false,
    enableEarlyExecution: args.enableEarlyExecution ?? false,
    errorPropagation: !localErrors,
    fieldResolver: args.fieldResolver ?? defaultFieldResolver,
    subscribeFieldResolver: args.subscribeFieldResolver ?? defaultFieldResolver,
    typeResolver: args.typeResolver ?? defaultTypeResolver,
  };
}

function subscriptionStep(args: ValidatedSubscriptionArgs, mode: 'source' | 'execute') {
  const inputs = subscriptions.get(args.variableValues);
  if (
    !inputs ||
    inputs.schema !== args.schema ||
    inputs.document !== args.document ||
    inputs.operation !== args.operation ||
    inputs.operationName !== args.operationName
  ) {
    throw new GraphQLError('Expected arguments from validateSubscriptionArgs().');
  }

  const { prepared } = inputs;
  const { adapter, request } = adaptRequest(
    args,
    mode,
    args.rawVariableValues,
    args.externalAbortSignal,
    inputs,
  );
  adapter.useSubscriptionInputs(args);
  return { adapter, request, prepared };
}

/** Opens the raw event source. The caller owns iteration and cleanup. */
export function createSourceEventStream(
  args: ValidatedSubscriptionArgs,
): PromiseOrValue<AsyncIterable<unknown> | ExecutionResult> {
  const { request, prepared } = subscriptionStep(args, 'source');
  return map(prepared.open(request), result =>
    'source' in result ? result.source : resultView(result),
  );
}

/** Executes one event with its own root, context, resolver metadata and limits. */
export function executeSubscriptionEvent(
  args: ValidatedSubscriptionArgs,
): PromiseOrValue<ExecutionResult> {
  const { adapter, request, prepared } = subscriptionStep(args, 'execute');
  return map(prepared.execute(request), result => {
    adapter.finish(args);
    return resultView(result);
  });
}

/** Selects the operation and coerces its variables, returning arguments or errors. */
export function validateExecutionArgs(
  args: ExecutionArgs,
): readonly GraphQLError[] | ValidatedExecutionArgs {
  const operation = getOperationAST(args.document, args.operationName);
  if (!operation) return [new GraphQLError('The operation could not be determined.')];
  const values = getVariableValues(
    args.schema,
    operation.variableDefinitions ?? [],
    args.variableValues ?? {},
  );
  if (values.errors) return values.errors;
  return validatedArgs(
    args,
    args.variableValues,
    operation,
    fragmentsOf(args.document),
    values.variableValues,
  );
}

function validatedArgs(
  args: Omit<ExecutionArgs, 'variableValues'>,
  rawVariableValues: ExecutionArgs['variableValues'],
  operation: OperationDefinitionNode,
  fragmentDefinitions: Record<string, FragmentDefinitionNode>,
  variableValues: VariableValues,
): ValidatedExecutionArgs {
  const fragments = Object.fromEntries(
    Object.entries(fragmentDefinitions).map(([name, definition]) => [name, { definition }]),
  );
  return {
    ...args,
    operation,
    fragmentDefinitions,
    fragments,
    variableValues,
    rawVariableValues,
    externalAbortSignal: args.abortSignal ?? undefined,
  };
}

type IncrementalWithErrors<T extends object> = Omit<T, 'errors'> & {
  readonly errors?: readonly GraphQLError[];
};
/** The initial data and pending work for an incremental response. */
export type InitialIncrementalExecutionResult = IncrementalWithErrors<InitialIncrementalPayload>;
/** A follow-up response with patches or completion updates. */
export type SubsequentIncrementalExecutionResult =
  IncrementalWithErrors<SubsequentIncrementalPayload>;
/** An initial result paired with an asynchronous stream of updates. */
export interface ExperimentalIncrementalExecutionResults {
  readonly initialResult: InitialIncrementalExecutionResult;
  readonly subsequentResults: AsyncGenerator<SubsequentIncrementalExecutionResult, void, void>;
}

function incrementalEntries<T extends { readonly errors?: GraphQLResult['errors'] }>(
  entries: readonly T[] | undefined,
) {
  let mapped: (T | IncrementalWithErrors<T>)[] | undefined;
  if (entries) {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.errors) {
        mapped ??= entries.slice();
        mapped[index] = { ...entry, errors: entry.errors.map(error => fromResponseError(error)) };
      }
    }
  }
  return mapped;
}

function incrementalView(payload: IncrementalPayload) {
  const errors = payload.errors?.map(error => fromResponseError(error));
  const incremental = incrementalEntries(payload.incremental);
  const completed = incrementalEntries(payload.completed);
  if (!errors && !incremental && !completed) return payload;
  return {
    ...payload,
    ...(errors && { errors }),
    ...(incremental && { incremental }),
    ...(completed && { completed }),
  };
}

class SubsequentResults implements AsyncGenerator<
  SubsequentIncrementalExecutionResult,
  void,
  void
> {
  readonly #source: AsyncIterableIterator<IncrementalPayload>;
  readonly #adapter: ExecutionAdapter;

  constructor(source: AsyncIterableIterator<IncrementalPayload>, adapter: ExecutionAdapter) {
    this.#source = source;
    this.#adapter = adapter;
  }

  readonly #view = (
    step: IteratorResult<IncrementalPayload>,
  ): IteratorResult<SubsequentIncrementalExecutionResult, void> => {
    if (step.done) return { done: true, value: undefined };
    const payload = step.value;
    if (!payload.hasNext) this.#adapter.finish();
    const value = incrementalView(payload) as SubsequentIncrementalExecutionResult;
    return value === payload
      ? (step as IteratorYieldResult<SubsequentIncrementalExecutionResult>)
      : { done: false, value };
  };

  [Symbol.asyncIterator](): this {
    return this;
  }

  next(): Promise<IteratorResult<SubsequentIncrementalExecutionResult, void>> {
    return this.#source.next().then(this.#view);
  }

  async return(): Promise<IteratorResult<SubsequentIncrementalExecutionResult, void>> {
    void this.#source.return?.().catch(() => undefined);
    return { done: true, value: undefined };
  }

  async throw(cause: unknown): Promise<never> {
    void this.#source.return?.().catch(() => undefined);
    throw cause;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.return();
  }
}

/** Executes an operation and returns one result or an initial payload with a stream of updates. */
export function experimentalExecuteIncrementally(
  args: ExecutionArgs,
): PromiseOrValue<ExecutionResult | ExperimentalIncrementalExecutionResults> {
  const adapted = adapt(args, 'incremental');
  const { request } = adapted;
  return map(executeNativeIncrementally(request), result => {
    if (!('next' in result)) {
      adapted.adapter.finish();
      return resultView(result);
    }
    return result.next().then(initial => ({
      initialResult: incrementalView(initial.value) as InitialIncrementalExecutionResult,
      subsequentResults: new SubsequentResults(result, adapted.adapter),
    }));
  });
}
