import { ParsedRoot, observeDocument, requiresIncrementalDelivery } from '@gqqql/ast/internal';
import {
  operationCost,
  ownedArguments,
  preparedVariables,
  subscriptionEventDeadline,
  returnedErrors,
  sourceCleanup,
  validatedDocument,
  type ExecutionIntegrationOptions,
} from './integration';
import { Kind, type Operation } from '@gqqql/ast';
import { formatError, markSafeError, type ErrorRecord } from '@gqqql/errors';
import {
  schemaForUse,
  schemaProfile,
  type Field as SchemaField,
  type Schema,
} from '@gqqql/schema/internal';
import type { ValidationDocument, ValidationOptions } from '@gqqql/validation';
import { standardPass, validate } from '@gqqql/validation/internal';
import { EMPTY_VALUES, type CoercionOptions, type ValueMap } from '@gqqql/values';
import {
  resolveEnumValues,
  compileFieldInputs,
  compileOwnedArguments,
  coerceVariables,
  createValueMap,
  finishInput,
  inputPlan,
  InputPlan,
} from '@gqqql/values/internal';
import { createCoercion, Engine, DispatchMode, type Coercion } from './engine';
import type { CollectedFields } from './selection';
import { prepareFieldPolicies } from './field-policies';
import {
  IncrementalDelivery,
  normalizeIncrementalOptions,
  type IncrementalDeliveryOptions,
  type NormalizedIncrementalOptions,
} from './incremental';
import {
  appliesTo,
  bindFragmentArguments,
  collectFields,
  collectIncrementalFields,
  FragmentArgumentError,
  getOperation,
  guardedInputs,
  guardedScalars,
  isRequestProblem,
  planOperation,
  requestAborted,
  requestProblem,
  rootFieldSchedule,
  scopedVariables,
  type CollectionStop,
  type FieldPlan,
  type OperationPlan,
} from './plan';
import {
  bindArgumentRecipes,
  preparedArguments,
  hasBuiltinArguments,
  type RecipeCache,
  findOperationRecipe,
  fallbackInputs,
  rememberOperationRecipe,
  useOperationRecipe,
  type InputRecipe,
} from './operation-recipe';
import {
  defaultField,
  fieldFailure,
  hasObjectLoader,
  lookup,
  message,
  pending,
  type Arguments,
  type FieldResolver,
  type PromiseOrValue,
  type ResolverOptions,
  type ResolverRegistry,
} from './resolvers';
import type { ExecutionResult, GraphQLResult, IncrementalPayload, RequestError } from './response';
import { isSourceStream, onAbort, responseStream, type AbortSource } from './stream';
import { IndexedResolverView } from './indexed-resolver-view';
import {
  deadlineError,
  deadlinePassed,
  fieldTimeout,
  inputDeadlineExceeded,
  operationDeadline,
  type DeadlineOptions,
} from './deadline';

/** Schema, document, input values and resolver settings for an operation. */
export interface ExecutionRequest<Context = unknown>
  extends ResolverOptions<Context>, CoercionOptions {
  readonly schema: Schema;
  readonly document: ValidationDocument;
  readonly operationName?: string | null;
  readonly variables?: ValueMap;
  readonly root?: unknown;
  readonly validate?: boolean | ValidationOptions;
  readonly maxFieldErrors?: number;
  readonly subscribeResolvers?: ResolverRegistry<FieldResolver<any, any, Context>>;
  readonly fallbackSubscribeResolver?: FieldResolver<any, any, Context>;
}

function normalizeMaxFieldErrors(value: number | undefined): number {
  if (value === undefined) return Infinity;
  if (
    typeof value !== 'number' ||
    (value !== Infinity && (!Number.isSafeInteger(value) || value <= 0))
  ) {
    throw new RangeError('maxFieldErrors must be a positive safe integer or Infinity.');
  }
  return value;
}

function inputsFor<Context>(request: ExecutionRequest<Context>) {
  const { enumValues } = request;
  if (enumValues !== undefined) {
    const enums = resolveEnumValues(request.schema, enumValues);
    if (enums) return new InputPlan(request.scalars, enums);
  }
  if (!request.validate) return (request as ExecutionIntegrationOptions<Context>)[inputPlan];
  return request.scalars?.size ? new InputPlan(request.scalars) : undefined;
}

const emptyArguments = { ok: true, value: EMPTY_VALUES } as const;
const emptyResponse = {};

function requestError(errors: readonly ErrorRecord[]): RequestError {
  return { errors: errors.map(formatError) };
}

function checkRequest<Context>(
  request: ExecutionRequest<Context>,
  inputs?: InputPlan,
  validationSchema = request.schema,
  deadline = (request as DeadlineOptions)[operationDeadline],
  signal: AbortSource | undefined = request.signal,
): boolean | RequestError {
  const { document } = request;
  const { definitions } = document;
  for (const definition of definitions) {
    if (definition.kind === Kind.Operation || definition.kind === Kind.Fragment) continue;
    throw requestProblem('A request document may contain only executable definitions.');
  }

  if (!request.validate) return false;

  const options = request.validate === true ? undefined : request.validate;
  const activeScalars = inputs?.scalars?.size
    ? inputs.scalars
    : request.scalars?.size
      ? request.scalars
      : options?.scalars;
  const guard = activeScalars?.size && (signal !== undefined || deadline !== undefined);
  let stopReason: CollectionStop;
  let invoked = false;
  const stopped = guard
    ? (): CollectionStop =>
        (stopReason ??= signal?.aborted
          ? 'abort'
          : deadline !== undefined && deadlinePassed(deadline)
            ? 'timeout'
            : undefined)
    : undefined;
  const scalars = stopped
    ? guardedScalars(activeScalars, stopped, () => {
        invoked = true;
      })
    : inputs?.scalars;
  const errors = validate(
    validationSchema,
    document,
    scalars?.size ? { ...options, scalars, ...(inputs ? { [inputPlan]: inputs } : {}) } : options,
  );
  if (stopped) {
    const final = stopReason ?? (invoked ? stopped() : undefined);
    if (final === 'abort') throw requestAborted;
    if (final === 'timeout') throw inputDeadlineExceeded;
  }
  return errors.length ? requestError(errors) : errors === standardPass;
}

function prepareOperation<Context>(
  request: ExecutionRequest<Context>,
  template: OperationPlan,
  inputs?: InputPlan,
  recipe?: InputRecipe,
  deadline = (request as DeadlineOptions)[operationDeadline],
  signal: AbortSource | undefined = request.signal,
) {
  const { scalars } = request;
  let varStop: CollectionStop;
  const varStopped =
    template.operation.variables.length &&
    scalars?.size &&
    (signal !== undefined || deadline !== undefined)
      ? (): CollectionStop =>
          (varStop ??= signal?.aborted
            ? 'abort'
            : deadline !== undefined && deadlinePassed(deadline)
              ? 'timeout'
              : undefined)
      : undefined;
  const coerced = template.operation.variables.length
    ? coerceVariables(
        request.schema,
        template.operation.variables,
        request.variables,
        varStopped
          ? inputs
            ? guardedInputs(inputs, varStopped)
            : { scalars: guardedScalars(scalars, varStopped) }
          : (inputs ?? (scalars && { scalars })),
      )
    : emptyArguments;
  if (varStopped) {
    const final = varStop ?? (signal?.aborted ? 'abort' : undefined);
    if (final === 'abort') throw requestAborted;
    if (final === 'timeout') throw inputDeadlineExceeded;
  }
  if (template.operation.variables.length && deadlinePassed(deadline)) throw inputDeadlineExceeded;
  if (!coerced.ok) return requestError([coerced.error]);

  const variables = finishInput(coerced.value);
  if (variables !== EMPTY_VALUES) {
    (request as ExecutionIntegrationOptions<Context>)[preparedVariables]?.(variables);
  }
  const cost = (request as ExecutionIntegrationOptions<Context>)[operationCost];
  const deferInputs = template.delivery
    ? (inputs ?? (scalars?.size ? new InputPlan(scalars) : undefined))
    : undefined;
  const operation = template.hasFragmentArguments
    ? bindFragmentArguments(template, variables, (inputs ??= new InputPlan(scalars)))
    : deferInputs
      ? { ...template, inputs: deferInputs }
      : template;
  const independentInputs = !inputs && !template.hasFragmentArguments;
  let previous: SchemaField | undefined;
  let slots: ReturnType<typeof compileFieldInputs> | undefined;
  function coerceArguments(field: FieldPlan, values = variables) {
    if (
      (!scalars?.size && !template.hasFragmentArguments) ||
      (independentInputs && recipe && hasBuiltinArguments(field))
    ) {
      const layout = recipe && preparedArguments(field);
      if (
        layout !== undefined ||
        (field.definition.arguments.length <= 8 && field.node.arguments.length <= 8)
      ) {
        const same = previous === field.definition;
        if (!same) {
          previous = field.definition;
          slots = undefined;
        }
        if (same || layout !== undefined) {
          slots ??= compileFieldInputs(
            request.schema,
            field.definition.arguments,
            scalars?.size ? undefined : inputs,
          );
          return slots(field.node.arguments, values, layout);
        }
      }
    }
    return (inputs ??= new InputPlan(scalars))
      .arguments(request.schema, field.node, field.definition.arguments)
      .coerce(values);
  }
  const coercion = createCoercion(
    scalars,
    template.hasFragmentArguments
      ? field => coerceArguments(field, scopedVariables(operation, field, variables))
      : recipe?.fieldInputs
        ? bindArgumentRecipes(recipe.fieldInputs, variables, coerceArguments)
        : coerceArguments,
    inputs?.enums,
  );
  if (cost === undefined) return { operation, variables, coercion };

  const prepared = prepareFieldPolicies(
    operation,
    variables,
    coercion,
    cost,
    deadline,
    (request as ExecutionIntegrationOptions<Context>)[validatedDocument] === true,
    recipe,
    signal,
  );
  if (signal?.aborted) throw requestAborted;
  if (deadlinePassed(deadline)) throw inputDeadlineExceeded;
  return 'message' in prepared
    ? requestError([prepared])
    : { operation, variables, coercion: prepared };
}

function subscriptionDeadline<Context>(
  request: ExecutionRequest<Context>,
): DeadlineOptions[typeof operationDeadline] {
  const options = request as ExecutionIntegrationOptions<Context>;
  const budget = options[subscriptionEventDeadline];
  return (
    options[operationDeadline] ??
    (options[operationCost] !== undefined && budget !== undefined && budget !== Infinity
      ? performance.now() + budget
      : undefined)
  );
}

function prepareEventOperation<Context>(
  request: ExecutionRequest<Context>,
  asyncLists: boolean,
  directiveSchema?: Schema,
  deadline = subscriptionDeadline(request),
) {
  const inputs = inputsFor(request);
  const { schema, document, operationName } = request;
  const checked = checkRequest(
    request,
    inputs,
    directiveSchema ?? request.schema,
    deadline,
    request.signal,
  );
  if (typeof checked !== 'boolean') return checked;

  return prepareOperation(
    request,
    planOperation(
      schema,
      document,
      getOperation(document, operationName),
      false,
      false,
      asyncLists,
      directiveSchema,
    ),
    inputs,
    undefined,
    deadline,
    request.signal,
  );
}

function noArguments() {
  return emptyArguments;
}

function bindPlainRoot<Context>(
  request: ExecutionRequest<Context>,
  operation: OperationPlan,
  cancellation: AbortSource | undefined,
  asyncLists: boolean,
  inputs: InputPlan | undefined,
  prepared?: { readonly variables: Arguments; readonly coercion: Coercion },
): PromiseOrValue<GraphQLResult> | undefined {
  if (
    !request.plainResolvers ||
    operation.operation.operation !== 'query' ||
    operation.hasFragmentArguments ||
    cancellation !== request.signal ||
    cancellation?.aborted
  ) {
    return;
  }

  const deadline = (request as DeadlineOptions)[operationDeadline];
  if (asyncLists && deadline !== undefined) return;

  const field = rootFieldSchedule(operation);
  if (!field?.coordinate || field.definition.arguments.length !== 0) return;

  const type = field.definition.type;
  const leaf = field.namedReturnType;
  if (
    (type.kind === Kind.NonNullType ? type.type : type).kind !== Kind.NamedType ||
    (leaf?.kind !== Kind.ScalarType && leaf?.kind !== Kind.EnumType)
  ) {
    return;
  }

  const { coordinate, responseKey } = field;
  if (
    (request.batchResolvers || request.resolvers) &&
    (lookup(request.batchResolvers, coordinate) || lookup(request.resolvers, coordinate))
  ) {
    return;
  }

  let resolver = lookup(request.plainResolvers, coordinate);
  if (!resolver) return;

  const data: Record<string, unknown> = { ...emptyResponse, __proto__: null };
  if (cancellation && deadlinePassed(deadline)) {
    data[responseKey] = null;
    return {
      data: field.nullable ? data : null,
      errors: [fieldTimeout([responseKey])],
    };
  }
  const coercion =
    prepared?.coercion ?? createCoercion(request.scalars, noArguments, inputs?.enums);
  let value: unknown;
  try {
    const owned = (request as ExecutionIntegrationOptions<Context>)[ownedArguments];
    value = resolver(request.root, owned ? createValueMap() : EMPTY_VALUES, request.context!);
    if (
      !cancellation?.aborted &&
      (value == null
        ? cancellation && field.nullable
        : typeof value !== 'object' && typeof value !== 'function')
    ) {
      data[responseKey] = value == null ? null : coercion.leaf(leaf, value);
      if (deadlinePassed(deadline)) {
        if (!cancellation) {
          data[responseKey] = null;
          return { data: field.nullable ? data : null, errors: [fieldTimeout([responseKey])] };
        }
      } else if (!cancellation?.aborted) {
        return cancellation && deadlinePassed(deadline)
          ? { data, errors: [deadlineError] }
          : { data };
      }
    }
  } catch (cause) {
    value = fieldFailure(cause);
    resolver = undefined;
  }
  return new Engine(
    operation,
    request,
    prepared?.variables ?? EMPTY_VALUES,
    coercion,
    deadline,
    cancellation,
    asyncLists,
  ).runRootValue(field, value, resolver);
}

function executeTemplate<Context>(
  request: ExecutionRequest<Context>,
  template: OperationPlan,
  inputs: InputPlan | undefined,
  cancellation: AbortSource | undefined,
  asyncLists: boolean,
  recipe?: InputRecipe,
  cursor?: boolean,
): PromiseOrValue<GraphQLResult> {
  const deadline = (request as DeadlineOptions)[operationDeadline];
  const cost = (request as ExecutionIntegrationOptions<Context>)[operationCost];
  const direct =
    template.operation.variables.length === 0 &&
    (cost === undefined || (cost === Infinity && recipe?.policyFree && deadline === undefined));
  if (direct) {
    const result = bindPlainRoot(request, template, cancellation, asyncLists, inputs);
    if (result !== undefined) return result;
  }
  const prepared = prepareOperation(request, template, inputs, recipe, deadline, cancellation);
  if ('errors' in prepared) return prepared;

  const { operation, variables, coercion } = prepared;
  if (operation.operation.operation === 'subscription') {
    throw requestProblem('Subscriptions use subscribe().');
  }

  const mode =
    cursor === undefined || operation.operation.operation !== 'query'
      ? DispatchMode.Ordinary
      : cursor
        ? DispatchMode.Cursor
        : DispatchMode.Columns;
  return (
    (!direct && !operation.bindings
      ? bindPlainRoot(request, operation, cancellation, asyncLists, inputs, prepared)
      : undefined) ??
    new Engine(operation, request, variables, coercion, deadline, cancellation, asyncLists).run(
      request.root,
      mode,
    )
  );
}

/** A single GraphQL result or an asynchronous sequence of incremental payloads. */
export type IncrementalExecutionResult = GraphQLResult | AsyncIterableIterator<IncrementalPayload>;

/** Options for incremental execution. */
export type IncrementalExecutionOptions = IncrementalDeliveryOptions;

function recipeTemplate(plan: OperationPlan): OperationPlan {
  return plan.hasFragmentArguments
    ? bindFragmentArguments(plan, EMPTY_VALUES, new InputPlan())
    : plan;
}

export function prepareTrustedOperation(schema: Schema, document: ValidationDocument): boolean {
  let operation: Operation | undefined;
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.Operation) continue;
    if (operation || definition.operation === 'subscription') return false;
    operation = definition;
  }

  if (!operation) return false;

  const asyncLists = schemaProfile(schema)?.incrementalDelivery === true;
  const delivery = asyncLists && requiresIncrementalDelivery(document);
  const template = planOperation(schema, document, operation, true, false, asyncLists);
  return !!rememberOperationRecipe(
    recipeTemplate(template),
    asyncLists,
    true,
    collectFields,
    appliesTo,
    delivery ? collectIncrementalFields : undefined,
  );
}

export function executeValidated<Context>(
  request: ExecutionRequest<Context>,
  reuse: boolean,
  selected: Operation | undefined,
  cancellation: AbortSource | undefined,
  cache: RecipeCache | undefined,
  inline: boolean,
  incrementalOptions?: NormalizedIncrementalOptions,
): PromiseOrValue<IncrementalExecutionResult>;
export function executeValidated<Context>(
  request: ExecutionRequest<Context>,
  reuse: boolean,
  selected?: Operation,
  cancellation?: AbortSource,
  cache?: RecipeCache,
): PromiseOrValue<GraphQLResult>;
export function executeValidated<Context>(
  request: ExecutionRequest<Context>,
  reuse: boolean,
  selected?: Operation,
  cancellation: AbortSource | undefined = request.signal,
  cache?: RecipeCache,
  inline = true,
  incrementalOptions?: NormalizedIncrementalOptions,
): PromiseOrValue<IncrementalExecutionResult> {
  normalizeMaxFieldErrors(request.maxFieldErrors);
  const { schema, document } = request;
  const selector = (selected ? selected.name : request.operationName) ?? null;
  // NOTE(@kitten): Staged deadlines include collection checks even without delivery directives.
  const timedStaged = !inline && (request as DeadlineOptions)[operationDeadline] !== undefined;
  let prior = reuse ? findOperationRecipe(document, schema, selector, selected, cache) : undefined;
  try {
    const asyncLists = prior?.asyncLists ?? schemaProfile(schema)?.incrementalDelivery === true;
    const mode = request.validate;
    if (
      asyncLists &&
      mode !== undefined &&
      typeof mode !== 'boolean' &&
      (!mode || typeof mode !== 'object')
    ) {
      request = { ...request, validate: true };
    }
    const inputs = inputsFor(request);
    const validated = (request as ExecutionIntegrationOptions<Context>)[validatedDocument] === true;
    const checked =
      (validated || prior) && !request.validate
        ? true
        : checkRequest(
            request,
            inputs,
            request.schema,
            (request as DeadlineOptions)[operationDeadline],
            cancellation,
          );
    if (typeof checked !== 'boolean') return checked;
    if (
      !reuse &&
      checked &&
      !validated &&
      !selected &&
      ParsedRoot.fragmentArguments(document) === undefined
    ) {
      prior = findOperationRecipe(document, schema, selector);
    }
    if (prior) {
      if (prior.delivery || timedStaged) {
        const prepared = prepareOperation(
          request,
          useOperationRecipe(schema, document, prior),
          inputs,
          prior,
          (request as DeadlineOptions)[operationDeadline],
          cancellation,
        );
        if ('errors' in prepared) return prepared;
        if (prior.operation.operation === 'subscription') {
          throw requestProblem('Subscriptions use subscribe().');
        }
        return new IncrementalDelivery(
          prepared.operation,
          request,
          prepared.variables,
          prepared.coercion,
          inline,
          (request as DeadlineOptions)[operationDeadline],
          cancellation,
          incrementalOptions,
        ).run(request.root);
      }
      const cursor =
        !!prior.cursorTarget && !hasObjectLoader(request.objectLoaders, prior.cursorTarget);
      return executeTemplate(
        request,
        useOperationRecipe(schema, document, prior),
        inputs,
        cancellation,
        asyncLists,
        prior,
        cursor,
      );
    }
    const operation = selected ?? getOperation(document, selector);
    const template = planOperation(
      schema,
      document,
      operation,
      validated,
      !timedStaged && prior === undefined,
      asyncLists,
    );
    if (timedStaged || template.delivery) {
      let plan = template;
      let recipe: InputRecipe | undefined;
      if (prior === null && operation.operation !== 'subscription') {
        const valid = checked || !validate(schema, document).length;
        const admitted = rememberOperationRecipe(
          recipeTemplate(template),
          asyncLists,
          valid,
          collectFields,
          appliesTo,
          template.delivery ? collectIncrementalFields : undefined,
          cache,
        );
        if (admitted) {
          recipe = admitted;
          plan = useOperationRecipe(schema, document, admitted);
        }
      }
      const prepared = prepareOperation(
        request,
        plan,
        inputs,
        recipe,
        (request as DeadlineOptions)[operationDeadline],
        cancellation,
      );
      if ('errors' in prepared) return prepared;
      if (operation.operation === 'subscription') {
        throw requestProblem('Subscriptions use subscribe().');
      }
      return new IncrementalDelivery(
        prepared.operation,
        request,
        prepared.variables,
        prepared.coercion,
        inline,
        (request as DeadlineOptions)[operationDeadline],
        cancellation,
        incrementalOptions,
      ).run(request.root);
    }
    const useFallback =
      reuse && (request as ExecutionIntegrationOptions<Context>)[operationCost] !== undefined;
    if (prior === undefined) {
      return executeTemplate(
        request,
        template,
        inputs,
        cancellation,
        asyncLists,
        useFallback ? fallbackInputs(template, cache) : undefined,
      );
    }

    const valid = checked || !validate(schema, document).length;
    const recipe = rememberOperationRecipe(
      recipeTemplate(template),
      asyncLists,
      valid,
      collectFields,
      appliesTo,
      undefined,
      cache,
    );
    return executeTemplate(
      request,
      recipe ? useOperationRecipe(schema, document, recipe) : template,
      inputs,
      cancellation,
      asyncLists,
      recipe ?? (useFallback ? fallbackInputs(template, cache) : undefined),
    );
  } catch (error) {
    if (error === requestAborted) {
      return {
        data: null,
        errors: [
          markSafeError(
            formatError({
              message: 'Execution was aborted.',
              cause: cancellation?.aborted ? cancellation.reason : undefined,
            }),
          ),
        ],
      };
    }
    if (!isRequestProblem(error)) throw error;
    return requestError([error]);
  }
}

function withGraph<Context>(request: ExecutionRequest<Context>): ExecutionRequest<Context> {
  const schema = schemaForUse(request.schema);
  return schema === request.schema ? request : { ...request, schema };
}

/** Runs a query or mutation and includes deferred fields and streamed items in one result. */
export function execute<Context>(
  request: ExecutionRequest<Context>,
): PromiseOrValue<GraphQLResult> {
  request = withGraph(request);
  return executeValidated(request, observeDocument(request.document) === true);
}

/** Runs a query or mutation with incremental delivery or returns one combined result. */
export function executeIncrementally<Context>(
  request: ExecutionRequest<Context>,
  options: IncrementalExecutionOptions & { readonly inline: true },
): PromiseOrValue<GraphQLResult>;
export function executeIncrementally<Context>(
  request: ExecutionRequest<Context>,
  options?: IncrementalExecutionOptions,
): PromiseOrValue<IncrementalExecutionResult>;
export function executeIncrementally<Context>(
  request: ExecutionRequest<Context>,
  options?: IncrementalExecutionOptions,
): PromiseOrValue<IncrementalExecutionResult> {
  const normalized = options ? normalizeIncrementalOptions(options) : undefined;
  request = withGraph(request);
  if (!schemaProfile(request.schema)?.incrementalDelivery) {
    return requestError([requestProblem('Incremental delivery is disabled.')]);
  }
  if (request.validate === undefined) request = { ...request, validate: true };
  return executeValidated(
    request,
    observeDocument(request.document) === true,
    undefined,
    request.signal,
    undefined,
    normalized?.inline ?? false,
    normalized,
  );
}

/** An async iterator of subscription results or an error from setup. */
export type SubscriptionResult = AsyncIterableIterator<ExecutionResult> | RequestError;

function subscriptionAborted(signal?: AbortSignal): RequestError {
  return {
    errors: [
      markSafeError(
        formatError({
          message: 'Subscription was aborted.',
          cause: signal?.aborted ? signal.reason : undefined,
        }),
      ),
    ],
  };
}

function prepareSubscription<Context>(request: ExecutionRequest<Context>, eventSchema: Schema) {
  const asyncLists = schemaProfile(eventSchema)?.incrementalDelivery === true;
  const deadline = subscriptionDeadline(request);
  let prepared: ReturnType<typeof prepareEventOperation<Context>>;
  let fields: readonly FieldPlan[];
  try {
    prepared = prepareEventOperation(request, asyncLists, eventSchema, deadline);
    if ('errors' in prepared) return prepared;

    const { operation, variables } = prepared;
    if (operation.operation.operation !== 'subscription') {
      throw requestProblem('Expected a subscription operation.');
    }

    let stopReason: CollectionStop;
    const stopped = (pollClock = true): CollectionStop =>
      (stopReason ??= request.signal?.aborted
        ? 'abort'
        : pollClock && deadline !== undefined && deadlinePassed(deadline)
          ? 'timeout'
          : undefined);
    fields = collectFields(
      operation,
      operation.root,
      operation.rootType,
      variables,
      true,
      undefined,
      false,
      undefined,
      false,
      false,
      undefined,
      stopped,
    );
    if (stopReason === 'abort') return subscriptionAborted(request.signal);
    if (stopReason === 'timeout') return { errors: [deadlineError] };
    if (fields.length !== 1 || fields[0].coordinate === undefined) {
      throw requestProblem('A subscription must select exactly one non-meta root field.');
    }
  } catch (error) {
    if (error === requestAborted) return subscriptionAborted(request.signal);
    if (error === inputDeadlineExceeded) return { errors: [deadlineError] };
    if (error instanceof FragmentArgumentError) return requestError([error.error]);
    if (!isRequestProblem(error)) throw error;
    return requestError([error]);
  }

  const { operation, variables, coercion } = prepared;
  return { operation, variables, coercion, fields, asyncLists, eventSchema, deadline };
}

type PreparedSubscription = Exclude<ReturnType<typeof prepareSubscription>, RequestError>;

function openSource<Context>(
  request: ExecutionRequest<Context>,
  prepared: PreparedSubscription,
  onSourceOpen?: () => void,
): PromiseOrValue<{ source: AsyncIterable<unknown> } | RequestError> {
  const { operation, variables, coercion, fields, deadline } = prepared;
  const field = fields[0];
  if (deadline !== undefined && deadlinePassed(deadline)) return { errors: [deadlineError] };

  const args = coercion.arguments(field);
  if (deadline !== undefined && deadlinePassed(deadline)) return { errors: [deadlineError] };

  const path = [field.responseKey];
  if (!args.ok) return requestError([{ ...args.error, path }]);

  const values = (request as ExecutionIntegrationOptions<Context>)[ownedArguments]
    ? compileOwnedArguments(
        operation.schema,
        field.definition.arguments,
        field.node.arguments,
        request.scalars,
      )(args.value, scopedVariables(operation, field, variables))
    : args.value;
  onSourceOpen?.();
  let signal = request.signal;
  const sourceField = new IndexedResolverView(
    field,
    values,
    { plan: operation, variables, scopes: operation.bindings?.scopes },
    () => [field.responseKey],
    () => (signal ??= new AbortController().signal),
    0,
  );
  const sourceFailure = (cause: unknown): RequestError =>
    requestError([{ message: message(cause), path, cause }]);
  const finish = (source: unknown) => {
    try {
      if (
        (request as ExecutionIntegrationOptions<Context>)[returnedErrors] === true &&
        source instanceof Error
      ) {
        throw source;
      }
      if (!isSourceStream(source)) {
        throw new TypeError('The subscription source must return an async iterable.');
      }

      return { source };
    } catch (cause) {
      return sourceFailure(cause);
    }
  };
  try {
    if (signal?.aborted) return subscriptionAborted(signal);
    const resolve =
      lookup(request.subscribeResolvers, field.coordinate!) ??
      request.fallbackSubscribeResolver ??
      defaultField;
    const source = resolve(request.root, values, request.context as Context, sourceField);
    return pending(source) ? Promise.resolve(source).then(finish, sourceFailure) : finish(source);
  } catch (cause) {
    return sourceFailure(cause);
  }
}

function eventExecutor<Context>(
  prepared: PreparedSubscription,
  original: ExecutionRequest<Context>,
) {
  const { operation, variables, coercion, fields, asyncLists, eventSchema } = prepared;
  const inlineEvents = asyncLists && operation.delivery === true;
  const field = fields[0];
  const bindings = operation.bindings;
  const rootGroup = bindings ? { type: operation.rootType, fields, others: undefined } : undefined;
  const rootFieldVars = bindings?.fields.get(field);
  const rootChildEntries = field.children ? bindings?.scopes.get(field.children) : undefined;
  let activeEvents = 0;
  const releaseEventBindings = () => {
    if (--activeEvents !== 0 || !bindings) return;

    const scopes: typeof bindings.scopes = new WeakMap();
    const boundFields: typeof bindings.fields = new WeakMap();
    if (rootFieldVars) boundFields.set(field, rootFieldVars);
    if (field.children && rootChildEntries) scopes.set(field.children, rootChildEntries);
    bindings.scopes = scopes;
    bindings.fields = boundFields;
  };
  let collected: CollectedFields | undefined;
  return (
    event: unknown,
    cancellation: AbortSource | undefined,
    deadline?: number,
    request = original,
  ) => {
    const eventFields = rootGroup
      ? new Map([[operation.root, rootGroup]])
      : (collected ??= new Map());
    if (bindings) activeEvents++;
    try {
      const outcome = inlineEvents
        ? new IncrementalDelivery(
            operation,
            request,
            variables,
            coercion,
            true,
            deadline,
            cancellation,
            undefined,
            eventSchema,
          ).runSubscriptionEvent(event, eventFields)
        : new Engine(
            operation,
            request,
            variables,
            coercion,
            deadline,
            cancellation,
            asyncLists,
          ).runSubscriptionEvent(event, eventFields);
      if (!bindings) return outcome;
      if (pending(outcome)) return Promise.resolve(outcome).finally(releaseEventBindings);
      releaseEventBindings();
      return outcome;
    } catch (cause) {
      if (bindings) releaseEventBindings();
      throw cause;
    }
  };
}

async function closeSource(source: AsyncIterable<unknown>): Promise<void> {
  await source[Symbol.asyncIterator]().return?.();
}

// @ref LLP 0009#subscription-source-failures
function discardLateSource<Context>(
  request: ExecutionRequest<Context>,
  outcome: { source: AsyncIterable<unknown> } | RequestError,
): void {
  if (!('source' in outcome)) return;
  const cleanup = closeSource(outcome.source);
  void cleanup.catch(() => undefined);
  try {
    (request as ExecutionIntegrationOptions<Context>)[sourceCleanup]?.(cleanup);
  } catch {}
}

// @ref LLP 0009#subscription-source-failures
// @ref LLP 0011#subscription-boundary
function openCancellableSource<Context>(
  request: ExecutionRequest<Context>,
  prepared: PreparedSubscription,
  onSourceOpen?: () => void,
): ReturnType<typeof openSource> {
  const result = openSource(request, prepared, onSourceOpen);
  const parent = request.signal;
  if (!parent) return result;
  if (!pending(result)) {
    if (!parent.aborted) return result;
    discardLateSource(request, result);
    return subscriptionAborted(parent);
  }
  const signal = AbortSignal.any([parent]);
  return new Promise((resolve, reject) => {
    const abort = () => resolve(subscriptionAborted(signal));
    onAbort(signal, abort);
    void Promise.resolve(result).then(outcome => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discardLateSource(request, outcome);
      else resolve(outcome);
    }, reject);
  });
}

// @ref LLP 0009#subscription-source-failures
export interface SplitSubscription<Context> {
  readonly operation: Operation;
  readonly variables: Arguments;
  open(
    request: ExecutionRequest<Context>,
  ): PromiseOrValue<{ source: AsyncIterable<unknown> } | RequestError>;
  execute(request: ExecutionRequest<Context>): PromiseOrValue<ExecutionResult>;
}

export function prepareSplitSubscription<Context>(
  request: ExecutionRequest<Context>,
): SplitSubscription<Context> | RequestError {
  request = withGraph(request);
  const prepared = prepareSubscription(request, request.schema);
  if ('errors' in prepared) return prepared;
  const executeEvent = eventExecutor(prepared, request);
  return {
    operation: prepared.operation.operation,
    variables: prepared.variables,
    open(source) {
      normalizeMaxFieldErrors(source.maxFieldErrors);
      return openCancellableSource(source, prepared);
    },
    execute(event) {
      normalizeMaxFieldErrors(event.maxFieldErrors);
      return executeEvent(event.root, event.signal, undefined, event);
    },
  };
}

/** Opens a subscription and executes its selection set for each source event. */
export function subscribe<Context>(
  request: ExecutionRequest<Context>,
): PromiseOrValue<SubscriptionResult> {
  request = withGraph(request);
  return subscribeWithEventSchema(request, request.schema);
}

export function subscribeWithEventSchema<Context>(
  request: ExecutionRequest<Context>,
  eventSchema: Schema,
  onSourceOpen?: () => void,
): PromiseOrValue<SubscriptionResult> {
  normalizeMaxFieldErrors(request.maxFieldErrors);
  const prepared = prepareSubscription(request, eventSchema);
  if ('errors' in prepared) return prepared;

  const result = openCancellableSource(request, prepared, onSourceOpen);
  const finish = (outcome: Awaited<typeof result>) => {
    if ('errors' in outcome) return outcome;
    try {
      const eventDeadline = (request as ExecutionIntegrationOptions<Context>)[
        subscriptionEventDeadline
      ];
      return responseStream(
        outcome.source,
        eventExecutor(prepared, request),
        request.signal,
        eventDeadline,
      );
    } catch (cause) {
      return requestError([
        { message: message(cause), path: [prepared.fields[0].responseKey], cause },
      ]);
    }
  };
  return pending(result) ? Promise.resolve(result).then(finish) : finish(result);
}
