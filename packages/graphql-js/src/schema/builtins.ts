import { Kind } from '@gqqql/ast';
import { schemaFromConfig, typeRef } from '@gqqql/schema';
import {
  compileInputCoercion,
  compileLeafResultCoercion,
  type CoercionResult,
} from '@gqqql/values';
import { toNativeNode } from '../language/index';
import {
  DirectiveLocation,
  GraphQLDirective,
  GraphQLNonNull,
  GraphQLScalarType,
  isScalarType,
} from './types';

export const foundation = schemaFromConfig({ types: [] });
export const standardDirectives = foundation.directives;
const isWellFormed = (String.prototype as { isWellFormed?: (this: string) => boolean })
  .isWellFormed;

function result(coercion: CoercionResult): any {
  if (!coercion.ok) throw new TypeError(coercion.error.message);
  return coercion.value;
}

function scalar(name: string) {
  const type = foundation.types.get(name);
  if (type?.kind !== Kind.ScalarType) throw new Error(`Missing specified scalar ${name}.`);

  const input = compileInputCoercion(foundation, typeRef(name));
  const output = compileLeafResultCoercion(type);
  const coerceOutputValue =
    typeof isWellFormed === 'function' && (name === 'String' || name === 'ID')
      ? (value: unknown) =>
          typeof value === 'string' && isWellFormed.call(value)
            ? value
            : result(output.coerce(value))
      : (value: unknown) => result(output.coerce(value));
  return new GraphQLScalarType({
    name,
    coerceOutputValue,
    coerceInputValue(value) {
      if (typeof value === 'bigint' && (name === 'Int' || name === 'Float')) {
        const number = Number(value);
        if (Number.isFinite(number) && BigInt(number) === value) value = number;
      }
      return result(input.coerceInput(value));
    },
    coerceInputLiteral: node => result(input.coerceLiteral(toNativeNode(node))),
  });
}

/** The built-in scalar for signed 32-bit integers. */
export const GraphQLInt = scalar('Int');
/** The built-in scalar for finite floating-point numbers. */
export const GraphQLFloat = scalar('Float');
/** The built-in scalar for Unicode text. */
export const GraphQLString = scalar('String');
/** The built-in scalar for true and false. */
export const GraphQLBoolean = scalar('Boolean');
/** The built-in identifier scalar, serialized as a string. */
export const GraphQLID = scalar('ID');
/** The five scalar types defined by GraphQL. */
export const specifiedScalarTypes = [
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
  GraphQLID,
] as const;
export const specifiedScalars = new Map<string, GraphQLScalarType>(
  specifiedScalarTypes.map(type => [type.name, type]),
);
/** Tests whether a scalar has a built-in GraphQL name. */
export function isSpecifiedScalarType(type: unknown): type is GraphQLScalarType {
  return isScalarType(type) && specifiedScalars.has(type.name);
}

function conditionalDirective(name: string) {
  return new GraphQLDirective({
    name,
    locations: [
      DirectiveLocation.FIELD,
      DirectiveLocation.FRAGMENT_SPREAD,
      DirectiveLocation.INLINE_FRAGMENT,
    ],
    args: { if: { type: new GraphQLNonNull(GraphQLBoolean) } },
  });
}

/** The default reason for a `@deprecated` directive. */
export const DEFAULT_DEPRECATION_REASON = 'No longer supported';
/** Includes a selection when its condition is true. */
export const GraphQLIncludeDirective = conditionalDirective('include');
/** Skips a selection when its condition is true. */
export const GraphQLSkipDirective = conditionalDirective('skip');
/** Marks a schema element as deprecated with an optional reason. */
export const GraphQLDeprecatedDirective = new GraphQLDirective({
  name: 'deprecated',
  locations: [
    DirectiveLocation.FIELD_DEFINITION,
    DirectiveLocation.ARGUMENT_DEFINITION,
    DirectiveLocation.INPUT_FIELD_DEFINITION,
    DirectiveLocation.ENUM_VALUE,
    DirectiveLocation.DIRECTIVE_DEFINITION,
  ],
  args: { reason: { type: GraphQLString, defaultValue: DEFAULT_DEPRECATION_REASON } },
});
/** Associates a scalar with the URL of its specification. */
export const GraphQLSpecifiedByDirective = new GraphQLDirective({
  name: 'specifiedBy',
  locations: [DirectiveLocation.SCALAR],
  args: { url: { type: new GraphQLNonNull(GraphQLString) } },
});
/** Marks an input object as a choice of exactly one non-null field. */
export const GraphQLOneOfDirective = new GraphQLDirective({
  name: 'oneOf',
  locations: [DirectiveLocation.INPUT_OBJECT],
});
/** The built-in directives available on a standard schema. */
export const specifiedDirectives = [
  GraphQLIncludeDirective,
  GraphQLSkipDirective,
  GraphQLDeprecatedDirective,
  GraphQLSpecifiedByDirective,
  GraphQLOneOfDirective,
] as const;
/** Tests whether a directive has a built-in GraphQL name. */
export function isSpecifiedDirective(directive: GraphQLDirective): boolean {
  return specifiedDirectives.some(item => item.name === directive.name);
}
