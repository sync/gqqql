// @ref LLP 0011#scope-decided
import { fragmentArgumentsOption } from '@gqqql/ast/internal';
import { schemaProfile } from '@gqqql/schema/internal';
import { inputPlan } from '@gqqql/values/internal';
import { GraphQLError } from './error';
import { execute, executeSync, type ExecutionArgs, type ExecutionResult } from './execution';
import { parse, type Source } from './language/index';
import { validate } from './validation';
import { shimInputPlan } from './schema/scalar-hooks';
import { toNativeSchema, validateSchema } from './schema/index';

export * from './error';
export * from './execution';
export * from './language/index';
export * from './schema/index';
export * from './validation';
export {
  astFromValue,
  getArgumentValues,
  getDirectiveValues,
  getVariableValues,
  typeFromAST,
  valueFromAST,
  valueFromASTUntyped,
  type VariableValues,
} from './value';

/** The GraphQL.js version this shim targets. */
export const version = '17.1.0';
/** The major, minor, patch and prerelease parts of `version`. */
export const versionInfo = { major: 17, minor: 1, patch: 0, preReleaseTag: null } as const;

/** The schema, source text and options for `graphql` and `graphqlSync`. */
export interface GraphQLArgs extends Omit<ExecutionArgs, 'document'> {
  source: string | Source;
}

function prepare(args: GraphQLArgs): ExecutionArgs | ExecutionResult {
  const schemaErrors = validateSchema(args.schema);
  if (schemaErrors.length) return { errors: schemaErrors };
  try {
    const options = schemaProfile(toNativeSchema(args.schema))?.fragmentArguments
      ? { [fragmentArgumentsOption]: true }
      : undefined;
    const document = parse(args.source, options);
    const plan = shimInputPlan(args.schema);
    const errors = validate(args.schema, document, undefined, plan && { [inputPlan]: plan });
    if (errors.length) return { errors };

    const request = { ...args, document };
    if (plan) Object.defineProperty(request, inputPlan, { value: plan });
    return request;
  } catch (cause) {
    if (cause instanceof GraphQLError) return { errors: [cause] };
    throw cause;
  }
}

/** Parses, validates and executes a GraphQL request. */
export async function graphql(args: GraphQLArgs): Promise<ExecutionResult> {
  const result = prepare(args);
  return 'document' in result ? execute(result) : result;
}

/** Parses, validates and executes a GraphQL request synchronously. */
export function graphqlSync(args: GraphQLArgs): ExecutionResult {
  const result = prepare(args);
  return 'document' in result ? executeSync(result) : result;
}
