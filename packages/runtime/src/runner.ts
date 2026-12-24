// @ref LLP 0016#shape
import { Kind, type Operation } from '@gqqql/ast';
import { formatError, isSyntaxError, type ErrorRecord } from '@gqqql/errors';
import { getOperation, isRequestProblem } from '@gqqql/execution';
import {
  deadlineError,
  deadlineExceeded,
  ExecutionDeadline,
  pending,
  inputDeadlineExceeded,
  subscribeWithEventSchema,
} from '@gqqql/execution/internal';
import type {
  ExecutionResult,
  GraphQLResult,
  IncrementalPayload,
  InitialIncrementalPayload,
  PromiseOrValue,
} from '@gqqql/execution';
import { ParserLimitError } from '@gqqql/query-parser';
import {
  jsonOffers,
  legacy,
  modern,
  parseAccept,
  selectMediaType,
  type MediaOffer,
} from './accept';
import {
  callHost,
  UnknownDocument,
  HostCallbackFailure,
  prepareRunner,
  type OperationParameters,
} from './operation';
import {
  BatchRequestError,
  admitBatch,
  resolveBatching,
  runBatch,
  type Batching,
} from './batching';
import type { RunnerSettings } from './options';
import {
  errorFormatter,
  formatIncremental,
  type ErrorFormatter,
  type ResultFormatter,
} from './format';
import { encodeFrames } from './encode-incremental';
import { resolveHTTP, type HTTPPolicy } from './security';
import { maskResult } from './masking';
import { assertParameters, ParameterError } from './parameters';
import { checkRequestBody, HTTPRequestError, readParameters } from './request';
import { encodeMultipart, httpStatus, serialize, type GraphQLMediaType } from './response';
import { detach, prepend, subscriptionEvents } from './stream';
import {
  attachTransport,
  legacyContentType,
  modernContentType,
  isPayloadTooLarge,
  type Reply,
  type RunnerRequest,
} from './transport';

/** A stage timed by the runner's `onPhase` callback. */
export type RunnerPhase = 'parse' | 'validate' | 'plan' | 'execute' | 'serialize';
export { BatchRequestError } from './batching';
export type {
  CoordinateOverrides,
  Deadlines,
  DepthLimits,
  DepthPolicy,
  HTTPPolicy,
  IntrospectionMode,
  IntrospectionPolicy,
  Limits,
  RunnerSecurityPolicy,
} from './security';
export { markSafeError } from './masking';

/** The processing stage that produced a decoded operation's result. */
export type OperationPhase =
  | 'request'
  | 'parse'
  | 'operation'
  | 'validation'
  | 'input'
  | 'execution';

/** Metadata and cancellation supplied by a decoded caller. */
export type RunHost<M = undefined> = { readonly signal?: AbortSignal } & (undefined extends M
  ? { readonly metadata?: M }
  : { readonly metadata: M });

/** Host state available to formatters, including before context creation. */
export interface OperationContext<C = unknown, M = undefined> {
  readonly context?: C;
  readonly signal?: AbortSignal;
  readonly metadata: M;
  readonly batchIndex?: number;
  readonly documentId?: string;
}

/** Wire policy for one endpoint. Batch arrays require runner bounds and explicit opt-in. */
export interface HTTPOptions {
  readonly http?: Partial<HTTPPolicy>;
  readonly batching?: boolean;
}

/** One decoded operation, using text or a registered document ID. */
export type OperationBody = (
  | { readonly query: string; readonly documentId?: never }
  | { readonly documentId: string; readonly query?: never }
) & {
  readonly operationName?: string | null;
  readonly variables?: Readonly<Record<string, unknown>> | null;
  readonly extensions?: Readonly<Record<string, unknown>> | null;
};

type RunArgs<M> = undefined extends M ? [host?: RunHost<M>] : [host: RunHost<M>];

/** Shared operation state and decoded execution. */
export interface Runner<M = undefined> {
  readonly ready: Promise<void>;
  readonly run: {
    (body: OperationBody, ...args: RunArgs<M>): Promise<OperationResult>;
    (batch: readonly OperationBody[], ...args: RunArgs<M>): Promise<OperationResult[]>;
    (
      input: OperationBody | readonly OperationBody[],
      ...args: RunArgs<M>
    ): Promise<OperationResult | OperationResult[]>;
  };
}

/** The GraphQL result, processing stage and selected operation when available. */
export interface OperationResult {
  readonly phase: OperationPhase;
  readonly operation?: Operation;
  readonly result: GraphQLResult;
}

interface Settings<Context, M> extends RunnerSettings<Context, M> {
  // @ref LLP 0016#http-batching
  readonly batching?: Batching;
  // @ref LLP 0016#decoded-operations
  readonly formatError?: ErrorFormatter<Context, M>;
  readonly formatResult?: (
    outcome: OperationResult,
    host: OperationContext<Context | undefined, M>,
  ) => GraphQLResult;
}

/** Lazily construct resolver context for one selected operation. */
export type ContextFactory<C, M = undefined> = (input: {
  readonly metadata: M;
  readonly operation: Operation;
  readonly batchIndex: number | undefined;
  readonly documentId: string | undefined;
  readonly signal: AbortSignal;
}) => PromiseOrValue<C>;

// @ref LLP 0016#decoded-operations
class LocalContextInput<M> {
  #signal?: AbortSignal;
  constructor(
    readonly metadata: M,
    readonly operation: Operation,
    readonly documentId: string | undefined,
    readonly batchIndex: number | undefined,
  ) {}

  get signal(): AbortSignal {
    return (this.#signal ??= new AbortController().signal);
  }
}

/** Schema, execution settings and lifecycle callbacks. */
export type RunnerOptions<C = unknown, M = undefined> = Settings<C, M> &
  (undefined extends C
    ? { readonly createContext?: ContextFactory<C, M> }
    : { readonly createContext: ContextFactory<C, M> });

const sse = 'text/event-stream';
const multipart = 'multipart/mixed';
const boundary = 'gqqql';
const modernOffers = [jsonOffers[0]];
const legacyOffers = [jsonOffers[1]];
const sseOffers = [{ mediaType: sse, parameters: { charset: 'utf-8' }, explicit: true }] as const;
const multipartOffer = { mediaType: multipart, parameters: { boundary }, explicit: true } as const;
const ordinaryOffers = [...jsonOffers, ...sseOffers];
const incrementalOffers = [...ordinaryOffers, multipartOffer];
const allow = 'GET, HEAD, POST';

type Representation = GraphQLMediaType | typeof sse | typeof multipart;

function plain<Output>(
  reply: Reply<Output>,
  status: number,
  message: string,
  allowed?: string,
): Output {
  return reply(status, 'text/plain; charset=utf-8', message, undefined, allowed);
}

async function rejectPost<Output>(
  request: RunnerRequest | Request,
  reply: Reply<Output>,
  maxBytes: number,
  status: number,
  message: string,
  host?: unknown,
): Promise<Output> {
  try {
    await checkRequestBody(request, maxBytes, host);
  } catch (cause) {
    if (isPayloadTooLarge(cause)) {
      return plain(reply, 413, 'The request body is too large.');
    }
    return plain(reply, 400, 'Unable to read the request body.');
  }
  return plain(reply, status, message);
}

function isPlainLeafQuery(operation: Operation): boolean {
  if (operation.operation !== 'query') return false;
  const selections = operation.selectionSet.selections;
  if (selections.length !== 1) return false;
  const first = selections[0];
  return first.kind === Kind.Field && first.selectionSet === null && first.arguments.length === 0;
}

function errorResult(message: string): GraphQLResult {
  return { errors: [{ message }] };
}

function requestTargetBytes(request: RunnerRequest | Request): number | undefined {
  if ('targetBytes' in request && request.targetBytes !== undefined) return request.targetBytes;

  const href = typeof request.url === 'string' ? request.url : request.url.href;
  const start = href.startsWith('https://')
    ? href.indexOf('/', 8)
    : href.startsWith('http://')
      ? href.indexOf('/', 7)
      : -1;
  if (start < 0) {
    const url = URL.parse(href);
    if (!url) return;
    return new TextEncoder().encode(url.pathname + url.search).byteLength;
  }
  const fragment = href.indexOf('#', start);
  return (fragment < 0 ? href.length : fragment) - start;
}

function requestProblem(phase: OperationPhase, cause: unknown): cause is ErrorRecord {
  return (
    (phase === 'request' &&
      (cause instanceof ParameterError ||
        cause instanceof HTTPRequestError ||
        cause instanceof UnknownDocument)) ||
    (phase === 'parse' && (isSyntaxError(cause) || cause instanceof ParserLimitError)) ||
    (phase === 'operation' && isRequestProblem(cause))
  );
}

/** Prepare a shared runner for decoded operations and HTTP adapters. */
export function createRunner<Context = unknown, M = undefined>(
  options: RunnerOptions<Context, M>,
): Runner<M> {
  const {
    createContext: context,
    onPhase,
    formatError: formatOne,
    formatResult: formatWhole,
  } = options;
  if (formatOne && formatWhole) {
    throw new TypeError('Configure only one of formatError and formatResult.');
  }

  const batching = options.batching === undefined ? undefined : resolveBatching(options.batching);
  const {
    active,
    schema,
    incremental,
    trusted,
    security,
    measured,
    notifyOperation,
    deadlineAt,
    executionRequest,
    checkDocument,
    readDocument,
    canReuse,
    inline,
    streaming,
  } = prepareRunner<Context, M>(options, !!(formatOne || formatWhole));
  const formatResult = formatOne
    ? errorFormatter<Context, M>(formatOne, security.maskErrors)
    : formatWhole;
  // @ref LLP 0016#http-batching
  const reuseBatchSignal =
    !formatWhole &&
    (!context ||
      (security.deadlines.queryMs !== Infinity && security.deadlines.mutationMs !== Infinity));
  // @ref LLP 0016#operation-observation
  function reportPlan(duration: number, metadata: M, batchIndex?: number) {
    callHost(() => onPhase!('plan', duration, metadata, batchIndex));
  }

  function contextError(cause: unknown, signal?: AbortSignal): GraphQLResult {
    if (
      cause instanceof HostCallbackFailure ||
      cause === deadlineExceeded ||
      (signal?.aborted && signal.reason === cause)
    ) {
      throw cause;
    }
    const message = cause instanceof Error ? cause.message : 'Request context creation failed.';
    return { errors: [formatError({ message, cause })] };
  }

  function formatOutcome(
    outcome: OperationResult,
    host: OperationContext<Context | undefined, M>,
  ): GraphQLResult {
    const formatted = formatResult!(outcome, host);
    return formatted.errors?.length && security.maskErrors
      ? maskResult(formatted, outcome.phase, outcome.result)
      : formatted;
  }

  function executionFormatter(
    operation: Operation,
    host: OperationContext<Context, M>,
  ): ResultFormatter {
    return result => formatOutcome({ phase: 'execution', operation, result }, host);
  }

  // @ref LLP 0018#execution-and-delivery
  async function adoptContext(input: Parameters<ContextFactory<Context, M>>[0]) {
    return context!(input);
  }

  function produceContext(
    metadata: M,
    operation: Operation,
    parent: AbortSignal | undefined,
    deadline: ExecutionDeadline | undefined,
    documentId?: string,
    batchIndex?: number,
    inlineParent?: 'private' | 'caller',
  ): PromiseOrValue<Context> {
    if (deadline) {
      let signal: AbortSignal | undefined;
      const input = {
        metadata,
        operation,
        get signal() {
          // @ref LLP 0018#execution-and-delivery
          return (signal ??= AbortSignal.any([deadline.signal]));
        },
        documentId,
        batchIndex,
      };
      return deadline.waitForContext(adoptContext(input), inlineParent);
    }
    if (!parent) {
      return context!(new LocalContextInput(metadata, operation, documentId, batchIndex));
    }
    return cancellableContext({ metadata, operation, signal: parent, documentId, batchIndex });
  }

  async function cancellableContext(input: Parameters<ContextFactory<Context, M>>[0]) {
    // @ref LLP 0018#execution-and-delivery
    const value = input.batchIndex === undefined ? context!(input) : adoptContext(input);
    return pending(value) ? await waitForSignal(value, AbortSignal.any([input.signal])) : value;
  }

  interface Host {
    readonly metadata: M;
    readonly signal?: AbortSignal;
    readonly batchIndex?: number;
    documentId?: string;
    context?: Context;
  }

  async function runInline(
    parsedBody: unknown,
    metadata: M,
    parent?: AbortSignal,
    host?: Host,
    member?: OperationParameters,
  ): Promise<OperationResult> {
    const batchIndex = host?.batchIndex;
    let value: Context | undefined;
    let deadline: ExecutionDeadline | undefined;
    let phase: OperationPhase = 'request';
    let operation: Operation | undefined;
    try {
      const parameters: OperationParameters =
        member ?? assertParameters(parsedBody, trusted !== undefined);
      if (!member && trusted?.ready) await trusted.wait(parent);
      phase = trusted ? 'request' : 'parse';
      const document = readDocument(parameters.documentKey, metadata, batchIndex);
      const documentId = trusted ? parameters.documentKey : undefined;
      if (host && formatResult) host.documentId = documentId;
      phase = 'operation';
      const start = onPhase ? performance.now() : 0;
      operation = getOperation(document, parameters.operationName);
      const selection = onPhase ? performance.now() - start : 0;
      if (operation.operation === 'subscription') {
        return {
          phase,
          operation,
          result: errorResult('Subscriptions require a streaming transport.'),
        };
      }
      phase = 'validation';
      const issues = checkDocument(active, document, parameters, metadata, batchIndex);
      if (issues?.length) {
        const result = { errors: issues.map(formatError) };
        return {
          phase,
          operation,
          result: security.maskErrors && !formatResult ? maskResult(result, phase) : result,
        };
      }
      phase = 'input';
      const expires = deadlineAt(operation);
      if (onPhase) reportPlan(selection, metadata, batchIndex);
      notifyOperation?.(operation, metadata, documentId, batchIndex);
      if (context) {
        parent?.throwIfAborted();
        if (expires !== undefined) deadline = new ExecutionDeadline(parent, expires);
        if (deadline?.expired()) throw inputDeadlineExceeded;
        try {
          const created = produceContext(
            metadata,
            operation,
            parent,
            deadline,
            documentId,
            batchIndex,
            batchIndex !== undefined && reuseBatchSignal ? 'private' : 'caller',
          );
          value = parent || deadline || pending(created) ? await created : created;
          if (host && formatResult) host.context = value;
        } catch (cause) {
          const result = contextError(cause, parent);
          return {
            phase: 'request',
            operation,
            result: security.maskErrors && !formatResult ? maskResult(result, 'request') : result,
          };
        }
      }
      const execution = executionRequest(
        active,
        document,
        parameters,
        value,
        parent,
        deadline ?? expires,
      );
      const executeStart = onPhase ? performance.now() : 0;
      phase = 'execution';
      const work = inline(execution, canReuse(document, parameters, issues), operation);
      const result = 'then' in work ? await work : work;
      onPhase?.('execute', performance.now() - executeStart, metadata, batchIndex);
      if (!result.errors?.length) return { phase, operation, result };
      phase = resultPhase(result);
      return {
        phase,
        operation,
        result: security.maskErrors && !formatResult ? maskResult(result, phase) : result,
      };
    } catch (cause) {
      if (phase === 'request' && parent?.aborted && cause === parent.reason) throw cause;
      if (cause instanceof HostCallbackFailure) throw cause.cause;
      if (cause === inputDeadlineExceeded || cause === deadlineExceeded) {
        return { phase: 'input', operation, result: { errors: [deadlineError] } };
      }
      if (requestProblem(phase, cause)) {
        return { phase, operation, result: { errors: [formatError(cause)] } };
      }
      throw cause;
    } finally {
      deadline?.stop();
    }
  }

  function formatDecoded(outcome: OperationResult, host: Host): OperationResult {
    if (formatOne && !outcome.result.errors?.length) return outcome;
    return { ...outcome, result: formatOutcome(outcome, host) };
  }

  async function formattedInline(body: unknown, host: Host): Promise<OperationResult> {
    const outcome = await runInline(body, host.metadata, host.signal, host);
    return formatDecoded(outcome, host);
  }

  async function decodedBatch(values: unknown[], metadata: M, signal: AbortSignal) {
    if (!batching) throw new BatchRequestError('disabled', 'Batching is disabled.');
    const members = admitBatch(values, batching, trusted !== undefined);
    return executeBatch(members, batching.maxConcurrency, metadata, signal, outcome => outcome);
  }

  async function executeBatch<T>(
    members: OperationParameters[],
    concurrency: number,
    metadata: M,
    signal: AbortSignal,
    project: (outcome: OperationResult) => T,
  ) {
    if (trusted?.ready) await trusted.wait(signal);
    return runBatch(
      members,
      concurrency,
      signal,
      reuseBatchSignal,
      async (parameters, batchIndex, signal) => {
        const host = { metadata, batchIndex, signal };
        const outcome = await runInline(undefined, metadata, signal, host, parameters);
        signal.throwIfAborted();
        if (reuseBatchSignal && formatOne && outcome.result.errors?.length) {
          host.signal = AbortSignal.any([signal]);
        }
        return project(formatResult ? formatDecoded(outcome, host) : outcome);
      },
    );
  }

  function run(body: unknown, host?: RunHost<M>) {
    const metadata = host?.metadata as M;
    if (Array.isArray(body)) {
      return decodedBatch(body, metadata, host?.signal ?? new AbortController().signal);
    }
    if (formatResult) return formattedInline(body, { metadata, signal: host?.signal });
    return runInline(body, metadata, host?.signal);
  }

  return attachTransport<M>(
    { ready: trusted?.ready ?? Promise.resolve(), run: run as Runner<M>['run'] },
    bind,
  );

  function bind(settings: HTTPOptions) {
    if (settings.batching !== undefined && typeof settings.batching !== 'boolean') {
      throw new TypeError('Expected batching to be a boolean.');
    }
    if (settings.batching && !batching) {
      throw new TypeError('HTTP batching requires runner batching limits.');
    }

    const acceptBatch = settings.batching === true;
    const http = resolveHTTP(settings.http);
    const offers: readonly MediaOffer<Representation>[] = incremental
      ? incrementalOffers
      : ordinaryOffers;
    const preflightHeader = http.preflightHeader.toLowerCase();
    return { run: handle, maxBodyBytes: http.maxBodyBytes };

    function formatHTTP<Output>(
      request: RunnerRequest | Request,
      metadata: M,
      documentId: string | undefined,
      reply: Reply<Output>,
      outcome: OperationResult,
      send: (result: GraphQLResult) => Output,
    ): Output {
      try {
        return send(formatOutcome(outcome, { metadata, documentId, signal: request.signal }));
      } catch {
        return plain(reply, 500, 'Unable to produce a GraphQL response.');
      }
    }

    function events<Output>(
      metadata: M,
      reply: Reply<Output>,
      signal: AbortSignal,
      source: AsyncIterator<GraphQLResult>,
      phase: OperationPhase,
      format?: ResultFormatter,
      abort?: () => void,
    ) {
      const maskPhase = security.maskErrors && !formatResult ? phase : undefined;
      return measured(
        'serialize',
        () =>
          reply(
            200,
            sse + '; charset=utf-8',
            subscriptionEvents(source, format, maskPhase, abort),
            signal,
          ),
        metadata,
      );
    }

    async function handle<Output>(
      request: RunnerRequest | Request,
      reply: Reply<Output>,
      metadata: M,
    ): Promise<Output> {
      const host = metadata;
      let documentId: string | undefined;
      const { method } = request;
      const direct = 'readBody' in request;
      if (method !== 'POST' && !direct) {
        try {
          const checked = checkRequestBody(request, http.maxBodyBytes, host);
          if (checked) await checked;
        } catch (cause) {
          if (isPayloadTooLarge(cause)) {
            return plain(reply, 413, 'The request body is too large.');
          }
          return plain(reply, 400, 'Unable to read the request body.');
        }
      }
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        return plain(reply, 405, 'Method not allowed.', allow);
      }

      const targetBytes = requestTargetBytes(request);
      if (targetBytes === undefined) {
        const message = 'Invalid request URL.';
        return method === 'POST'
          ? rejectPost(request, reply, http.maxBodyBytes, 400, message, host)
          : plain(reply, 400, message);
      }
      if (targetBytes > http.maxRequestTargetBytes) {
        const message = 'The request target is too large.';
        return method === 'POST'
          ? rejectPost(request, reply, http.maxBodyBytes, 414, message, host)
          : plain(reply, 414, message);
      }
      if (method !== 'POST' && !request.headers.get(preflightHeader)?.trim()) {
        return plain(reply, 400, 'The ' + http.preflightHeader + ' preflight header is required.');
      }

      const accept = parseAccept(request.headers.get('accept') ?? undefined);
      const choice = selectMediaType(accept, offers);
      if (!choice) {
        const message = 'No acceptable GraphQL response media type.';
        return method === 'POST'
          ? rejectPost(request, reply, http.maxBodyBytes, 406, message, host)
          : plain(reply, 406, message);
      }
      let selected: Representation = choice;

      function single(raw: GraphQLResult, status = httpStatus(raw), allowed?: string): Output {
        const media =
          choice === legacy || choice === modern
            ? choice
            : (selectMediaType(accept, jsonOffers) ?? selected);
        const result =
          raw.errors?.length && security.maskErrors && !formatResult ? maskResult(raw, phase) : raw;
        return measured(
          'serialize',
          () => {
            if (media === sse && (status < 300 || status === 400 || status === 422)) {
              return reply(
                200,
                sse + '; charset=utf-8',
                subscriptionEvents(prepend(result)),
                request.signal,
              );
            }
            if (media === multipart) {
              return reply(
                status,
                multipart + '; boundary="' + boundary + '"',
                encodeMultipart(prepend(result), boundary),
                request.signal,
                allowed,
              );
            }
            if (media === sse) {
              return plain(
                reply,
                status,
                result.errors?.[0]?.message ?? 'Request failed.',
                allowed,
              );
            }
            const legacyFailure =
              media === legacy && status >= 400 && !selectMediaType(accept, modernOffers);
            return reply(
              status,
              (legacyFailure ? modern : media) + '; charset=utf-8',
              serialize(result),
              undefined,
              allowed,
            );
          },
          metadata,
        );
      }

      let operation: Operation | undefined;
      let phase: OperationPhase = 'request';
      let deadline: ExecutionDeadline | undefined;
      let streamOwnsDeadline = false;

      try {
        const parameters = await readParameters(
          request,
          trusted !== undefined,
          http.maxBodyBytes,
          host,
          acceptBatch,
        );
        if (Array.isArray(parameters)) {
          if (!selectMediaType(accept, legacyOffers)) {
            return plain(reply, 406, 'Batches require an application/json response.');
          }
          const members = admitBatch(parameters, batching!, trusted !== undefined);
          try {
            const results = await executeBatch(
              members,
              batching!.maxConcurrency,
              metadata,
              request.signal,
              outcome => outcome.result,
            );
            return measured(
              'serialize',
              () => reply(200, legacyContentType, JSON.stringify(results)),
              metadata,
            );
          } catch {
            return plain(reply, 500, 'Unable to produce a GraphQL response.');
          }
        }
        if (trusted?.ready) {
          try {
            await trusted.wait(request.signal);
          } catch {
            return plain(reply, 500, 'Unable to produce a GraphQL response.');
          }
        }
        phase = trusted ? 'request' : 'parse';
        const document = readDocument(parameters.documentKey, metadata);
        if (trusted) documentId = parameters.documentKey;
        phase = 'operation';
        const start = onPhase ? performance.now() : 0;
        operation = getOperation(document, parameters.operationName);
        const selection = onPhase ? performance.now() - start : 0;
        if (operation.operation === 'mutation' && method !== 'POST') {
          const result = errorResult('A mutation requires POST.');
          return formatWhole
            ? formatHTTP(
                request,
                metadata,
                documentId,
                reply,
                { phase, operation, result },
                formatted => single(formatted, 405, 'POST'),
              )
            : single(result, 405, 'POST');
        }
        const subscription = operation.operation === 'subscription';
        if (subscription) {
          if (method === 'HEAD' || (choice !== sse && !selectMediaType(accept, sseOffers))) {
            return plain(reply, 406, 'Subscriptions require Accept: text/event-stream.');
          }
          selected = sse;
        }
        const activeSchema = subscription ? schema : active;
        phase = 'validation';
        const issues = checkDocument(activeSchema, document, parameters, metadata);
        if (issues?.length) {
          const result = { errors: issues.map(formatError) };
          if (formatResult) {
            return formatHTTP(
              request,
              metadata,
              documentId,
              reply,
              { phase, operation, result },
              subscription
                ? formatted => events(metadata, reply, request.signal, prepend(formatted), phase)
                : single,
            );
          }
          return subscription
            ? events(metadata, reply, request.signal, prepend(result), phase)
            : single(result);
        }

        phase = 'input';
        const expires = deadlineAt(operation);
        if (expires !== undefined && context) {
          deadline = new ExecutionDeadline(request.signal, expires);
        }
        if (onPhase) reportPlan(selection, metadata);
        notifyOperation?.(operation, metadata, documentId);
        let value: Context | undefined;
        if (context) {
          request.signal.throwIfAborted();
          if (deadline?.expired()) throw inputDeadlineExceeded;
          try {
            value = await produceContext(metadata, operation, request.signal, deadline, documentId);
          } catch (cause) {
            const result = contextError(cause, request.signal);
            const failure = formatResult
              ? formatOutcome(
                  { phase: 'request', operation, result },
                  { metadata, documentId, signal: request.signal },
                )
              : result;
            phase = 'request';
            return subscription
              ? events(metadata, reply, request.signal, prepend(failure), phase)
              : single(failure);
          }
        }
        const controller = subscription ? new AbortController() : undefined;
        const stream =
          !subscription && (selected === sse || selected === multipart) ? selected : undefined;
        const needsSignal =
          !direct ||
          context !== undefined ||
          formatResult !== undefined ||
          subscription ||
          stream !== undefined;
        const plainLeaf =
          !needsSignal && options.plainResolvers !== undefined && isPlainLeafQuery(operation);
        const execution = executionRequest(
          activeSchema,
          document,
          parameters,
          value,
          controller
            ? controller.signal
            : needsSignal
              ? request.signal
              : plainLeaf
                ? (request.executionSignal?.() ?? request.signal)
                : undefined,
          deadline ?? expires,
          subscription,
        );
        const executeStart = onPhase ? performance.now() : 0;
        if (controller) {
          const signal = request.signal;
          const watcher = AbortSignal.any([signal]);
          const abort = () => controller.abort(signal.reason);
          if (watcher.aborted) abort();
          else watcher.addEventListener('abort', abort, { once: true });
          try {
            const result = await subscribeWithEventSchema(execution, active, () => {
              phase = 'execution';
            });
            onPhase?.('execute', performance.now() - executeStart, metadata);
            if ('next' in result) {
              const format = formatResult
                ? executionFormatter(operation, { metadata, documentId, context: value, signal })
                : undefined;
              return events(metadata, reply, watcher, result, phase, format, abort);
            }
            const failure = formatResult
              ? formatOutcome(
                  { phase, operation, result },
                  { metadata, documentId, context: value, signal },
                )
              : result;
            return events(metadata, reply, watcher, prepend(failure), phase);
          } finally {
            watcher.removeEventListener('abort', abort);
          }
        }

        phase = 'execution';
        const work = stream
          ? streaming(execution, canReuse(document, parameters, issues), operation)
          : inline(
              execution,
              canReuse(document, parameters, issues),
              operation,
              needsSignal || plainLeaf ? undefined : request.cancellation,
            );
        if ('then' in work && direct && !needsSignal) request.watchClose?.();
        const result = 'then' in work ? await work : work;
        onPhase?.('execute', performance.now() - executeStart, metadata);
        if (!('next' in result)) {
          if (formatResult) {
            return single(
              formatOutcome(
                { phase: resultPhase(result), operation, result },
                { metadata, documentId, context: value, signal: request.signal },
              ),
            );
          }
          if (
            !onPhase &&
            (selected === modern || selected === legacy) &&
            Object.hasOwn(result, 'data') &&
            !result.errors?.length
          ) {
            return reply(
              200,
              selected === modern ? modernContentType : legacyContentType,
              serialize(result),
            );
          }
          if (result.errors?.length) phase = resultPhase(result);
          return single(result);
        }
        const initial = await result.next();
        if (initial.done || !initial.value.hasNext || !('data' in initial.value)) {
          detach(result);
          return plain(reply, 500, 'Unable to produce a GraphQL response.');
        }
        let payload = initial.value as InitialIncrementalPayload;
        let subsequent = result;
        if (formatResult) {
          const format = executionFormatter(operation, {
            metadata,
            documentId,
            context: value,
            signal: request.signal,
          });
          const { pending, hasNext, ...initialResult } = payload;
          let formatted: GraphQLResult;
          try {
            formatted = format(initialResult);
          } catch (cause) {
            detach(result);
            throw cause;
          }
          if (!Object.hasOwn(formatted, 'data')) {
            detach(result);
            return single(formatted);
          }
          payload = { ...(formatted as ExecutionResult), pending, hasNext };
          subsequent = formatIncremental(subsequent, format);
        }
        const payloads = prepend<IncrementalPayload>(payload, subsequent);
        const mask = security.maskErrors && !formatResult;
        const chunks = encodeFrames(payloads, mask, stream === multipart ? boundary : undefined);
        const serializeStart = onPhase ? performance.now() : 0;
        let first: IteratorResult<Uint8Array<ArrayBuffer>>;
        try {
          first = await chunks.next();
        } catch (error) {
          await chunks.return?.();
          throw error;
        }
        if (first.done) return plain(reply, 500, 'Unable to produce a GraphQL response.');

        const response = reply(
          httpStatus(payload),
          stream === multipart
            ? multipart + '; boundary="' + boundary + '"'
            : sse + '; charset=utf-8',
          prepend(first.value, chunks),
          request.signal,
        );
        streamOwnsDeadline = deadline !== undefined;
        onPhase?.('serialize', performance.now() - serializeStart, metadata);
        return response;
      } catch (cause) {
        if (phase === 'request' && cause instanceof BatchRequestError) {
          return plain(reply, 400, cause.message);
        }
        if (phase === 'request' && isPayloadTooLarge(cause)) {
          return plain(reply, 413, 'The request body is too large.');
        }
        if (cause === inputDeadlineExceeded || cause === deadlineExceeded) {
          phase = 'input';
          return single({ errors: [deadlineError] }, 408);
        }
        if (requestProblem(phase, cause)) {
          const status =
            phase === 'parse'
              ? 400
              : cause instanceof ParameterError
                ? 422
                : phase === 'request' && cause instanceof HTTPRequestError
                  ? cause.status
                  : undefined;
          const result =
            phase === 'request' ? errorResult(cause.message) : { errors: [formatError(cause)] };
          const transportFailure = phase === 'request' && (status === 400 || status === 415);
          return (transportFailure ? formatWhole : formatResult)
            ? formatHTTP(
                request,
                metadata,
                documentId,
                reply,
                { phase, operation, result },
                formatted => single(formatted, status),
              )
            : single(result, status);
        }
        return plain(reply, 500, 'Unable to produce a GraphQL response.');
      } finally {
        if (!streamOwnsDeadline) deadline?.stop();
      }
    }
  }
}

function resultPhase(result: GraphQLResult): 'input' | 'execution' {
  return Object.hasOwn(result, 'data') ? 'execution' : 'input';
}

function waitForSignal<T>(work: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(work).then(
      result => {
        signal.removeEventListener('abort', abort);
        resolve(result);
      },
      cause => {
        signal.removeEventListener('abort', abort);
        reject(cause);
      },
    );
  });
}
