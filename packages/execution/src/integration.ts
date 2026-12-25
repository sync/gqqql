// @ref LLP 0009#executor
import type { Field } from '@gqqql/ast';
import { inputPlan, type InputPlan } from '@gqqql/values/internal';
import type { ValueMap } from '@gqqql/values';
import type { ExecutionRequest } from './execute';
import type { DeadlineOptions } from './deadline';
import type { Arguments, ResolverField, ResponsePath } from './resolvers';

export const preparedVariables = Symbol.for('gqqql.execution.preparedVariables');
export const subscriptionEventDeadline = Symbol.for('gqqql.execution.subscriptionEventDeadline');
export const responseLimits = Symbol.for('gqqql.execution.responseLimits');
export interface ExpansionLimits {
  readonly total: number;
  readonly ordinary: number;
  readonly introspection: number;
}
export const operationCost = Symbol.for('gqqql.execution.operationCost');
export const defaultMethod = Symbol.for('gqqql.execution.defaultMethod');
export const disableErrorPropagation = Symbol.for('gqqql.execution.disableErrorPropagation');
export const returnedErrors = Symbol.for('gqqql.execution.returnedErrors');
export const validatedDocument = Symbol.for('gqqql.execution.validatedDocument');
export const directResolver = Symbol.for('gqqql.execution.directResolver');
/** Gives each resolver call its own arguments, as GraphQL.js does. */
export const ownedArguments = Symbol.for('gqqql.execution.ownedArguments');
/** Receives the close of a subscription source that opened after its request was aborted. */
export const sourceCleanup = Symbol.for('gqqql.execution.sourceCleanup');
export interface DirectColumnAccessor {
  readonly node: Field;
  readonly mergedNodes?: readonly Field[];
  readonly hasChildren: boolean;
  readonly variables: Arguments;
  path(index: number): ResponsePath;
  signal(index: number): AbortSignal;
}
export type DirectColumnBinder<Context> = (
  context: Context,
  accessor: DirectColumnAccessor,
) => (source: unknown, index: number) => unknown;
export type MethodAdapter<Context> = (
  method: Function,
  source: unknown,
  args: Arguments,
  context: Context,
  field: ResolverField,
) => unknown;
export interface ExecutionIntegrationOptions<Context = unknown>
  extends ExecutionRequest<Context>, DeadlineOptions {
  readonly [inputPlan]?: InputPlan;
  readonly [preparedVariables]?: (variables: ValueMap) => void;
  readonly [subscriptionEventDeadline]?: number;
  readonly [responseLimits]?: ExpansionLimits;
  [operationCost]?: number;
  readonly [defaultMethod]?: MethodAdapter<Context>;
  readonly [directResolver]?: Readonly<Record<string, DirectColumnBinder<Context>>>;
  readonly [disableErrorPropagation]?: boolean;
  readonly [returnedErrors]?: boolean;
  readonly [validatedDocument]?: boolean;
  readonly [ownedArguments]?: boolean;
  readonly [sourceCleanup]?: (cleanup: Promise<void>) => void;
}
