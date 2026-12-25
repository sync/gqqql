import { Kind, type SchemaDocument, type TypeSystemDefinition } from '@gqqql/ast';
import {
  extendSchema as extendNativeSchema,
  schemaFromIntrospection,
  schemaFromSDL,
  type IntrospectionResult,
} from '@gqqql/schema';
import {
  materializeIntrospection,
  printSchemaFiltered,
  selectDirectives,
  type IntrospectionOptions,
} from '@gqqql/schema/internal';
import { Source, toNativeDocument, type DocumentNode } from '../language/index';
import { rethrowSyntaxError } from '../language/syntax';
import { fromErrorRecord, GraphQLError } from '../error';
import { parseSchemaExtension } from '@gqqql/schema-parser';
import {
  checkedSchema,
  GraphQLSchema,
  toNativeSchema,
  wrapBuiltSchema,
  wrapExtendedSchema,
} from './schema';
import { specifiedDirectives } from './builtins';

export {
  GraphQLSchema,
  isSchema,
  toNativeSchema,
  wrapSchema,
  doTypesOverlap,
  type GraphQLSchemaConfig,
  type TypeMap,
} from './schema';
export {
  DirectiveLocation,
  GraphQLDirective,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLUnionType,
  getNamedType,
  getNullableType,
  isAbstractType,
  isCompositeType,
  isDirective,
  isEnumType,
  isInputObjectType,
  isInputType,
  isInterfaceType,
  isIntrospectionType,
  isLeafType,
  assertLeafType,
  isRequiredInputField,
  isListType,
  isNamedType,
  isNonNullType,
  isNullableType,
  isObjectType,
  isOutputType,
  isScalarType,
  isType,
  isUnionType,
  isWrappingType,
} from './types';
export type {
  Extensions,
  GraphQLAbstractType,
  GraphQLArgument,
  GraphQLArgumentConfig,
  GraphQLCompositeType,
  GraphQLDefaultInput,
  GraphQLDirectiveConfig,
  GraphQLEnumTypeConfig,
  GraphQLEnumValue,
  GraphQLEnumValueConfig,
  GraphQLEnumValueConfigMap,
  GraphQLField,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLFieldMap,
  GraphQLInputField,
  GraphQLInputFieldConfig,
  GraphQLInputFieldConfigMap,
  GraphQLInputFieldMap,
  GraphQLInputObjectTypeConfig,
  GraphQLInputType,
  GraphQLInterfaceTypeConfig,
  GraphQLLeafType,
  GraphQLNamedInputType,
  GraphQLNamedOutputType,
  GraphQLNamedType,
  GraphQLNullableInputType,
  GraphQLNullableOutputType,
  GraphQLNullableType,
  GraphQLObjectTypeConfig,
  GraphQLOutputType,
  GraphQLScalarInputLiteralCoercer,
  GraphQLScalarInputValueCoercer,
  GraphQLScalarLiteralParser,
  GraphQLScalarOutputValueCoercer,
  GraphQLScalarSerializer,
  GraphQLScalarTypeConfig,
  GraphQLScalarValueParser,
  GraphQLScalarValueToLiteral,
  GraphQLType,
  GraphQLUnionTypeConfig,
  GraphQLWrappingType,
  Thunk,
  ThunkObjMap,
  ThunkReadonlyArray,
} from './types';
export type {
  GraphQLFieldResolver,
  GraphQLIsTypeOfFn,
  GraphQLResolveInfo,
  GraphQLTypeResolver,
  ResponsePath,
} from '../execution';
export { scalarHooks } from './scalar-hooks';
export {
  DEFAULT_DEPRECATION_REASON,
  GraphQLBoolean,
  GraphQLDeprecatedDirective,
  GraphQLFloat,
  GraphQLID,
  GraphQLIncludeDirective,
  GraphQLInt,
  GraphQLOneOfDirective,
  GraphQLSkipDirective,
  GraphQLSpecifiedByDirective,
  GraphQLString,
  isSpecifiedDirective,
  isSpecifiedScalarType,
  specifiedDirectives,
  specifiedScalarTypes,
} from './builtins';

/** Parsing and validation options for schema construction. */
export interface BuildSchemaOptions {
  assumeValid?: boolean;
  assumeValidSDL?: boolean;
  noLocation?: boolean;
}

function schemaDocument(document: DocumentNode): SchemaDocument {
  const native = toNativeDocument(document);
  return {
    kind: Kind.SchemaDocument,
    definitions: native.definitions.filter(
      (definition): definition is TypeSystemDefinition =>
        definition.kind !== Kind.Operation && definition.kind !== Kind.Fragment,
    ),
  };
}

function assertBuild(schema: ReturnType<typeof toNativeSchema>, options?: BuildSchemaOptions) {
  if (!options?.assumeValid && !options?.assumeValidSDL && schema.buildErrors.length) {
    throw new GraphQLError(schema.buildErrors.map(error => error.message).join('\n\n'));
  }
}

/** Builds a schema from SDL source. */
export function buildSchema(
  source: string | Source | { readonly body: string },
  options?: BuildSchemaOptions,
): GraphQLSchema {
  const input =
    typeof source === 'string'
      ? new Source(source)
      : source instanceof Source
        ? source
        : new Source(source.body);
  let document: SchemaDocument;
  try {
    document = parseSchemaExtension(input.body);
  } catch (error) {
    rethrowSyntaxError(error, input);
  }
  const schema = schemaFromSDL(document);
  assertBuild(schema, options);
  return wrapBuiltSchema(schema, options?.assumeValid);
}

/** Builds a schema from a parsed SDL document. */
export function buildASTSchema(
  document: DocumentNode,
  options?: BuildSchemaOptions,
): GraphQLSchema {
  const schema = schemaFromSDL(schemaDocument(document));
  assertBuild(schema, options);
  return wrapBuiltSchema(schema, options?.assumeValid);
}

/** Returns a schema with definitions and extensions from an SDL document. */
export function extendSchema(
  schema: GraphQLSchema,
  document: DocumentNode,
  options?: BuildSchemaOptions,
): GraphQLSchema {
  const extension = schemaDocument(document);
  if (!extension.definitions.length) return schema;

  const before = toNativeSchema(schema);
  const native = extendNativeSchema(before, extension);
  assertBuild(native, options);
  if (native.directives === before.directives) {
    return wrapExtendedSchema(native, schema, options?.assumeValid ?? false);
  }

  const names = new Set(before.directives.keys());
  for (const definition of extension.definitions) {
    if (definition.kind === Kind.DirectiveDefinition && !definition.extension) {
      names.add(definition.name);
    }
  }

  return wrapExtendedSchema(
    selectDirectives(native, [...names]),
    schema,
    options?.assumeValid ?? false,
  );
}

/** Renders a schema as GraphQL SDL. */
export function printSchema(schema: GraphQLSchema): string {
  const native = toNativeSchema(schema);
  const isPrintable = (node: TypeSystemDefinition): boolean =>
    node.kind !== Kind.DirectiveDefinition ||
    !specifiedDirectives.some(directive => directive.name === node.name);
  return printSchemaFiltered(native, isPrintable);
}

/** The schema data returned by an introspection query. */
export type IntrospectionQuery = IntrospectionResult;
export type {
  IntrospectionDirective,
  IntrospectionNamedType as IntrospectionType,
  IntrospectionInput as IntrospectionInputValue,
  IntrospectionTypeRef,
} from '@gqqql/schema';

/** Reconstructs a client schema from introspection data. */
export function buildClientSchema(
  introspection: IntrospectionQuery,
  options?: BuildSchemaOptions,
): GraphQLSchema {
  if (!introspection?.__schema) {
    throw new TypeError('Expected an introspection result containing __schema.');
  }
  const native = schemaFromIntrospection(introspection);
  assertBuild(native, options);
  return wrapBuiltSchema(native, options?.assumeValid);
}

export type { IntrospectionOptions };

/** Produces introspection data directly from a schema. */
export function introspectionFromSchema(
  schema: GraphQLSchema,
  options?: IntrospectionOptions,
): IntrospectionQuery {
  return materializeIntrospection(toNativeSchema(schema), options);
}

/** Returns the errors found in a schema. */
export function validateSchema(schema: GraphQLSchema) {
  const errors: GraphQLError[] = [];
  const native = GraphQLSchema.native(schema, errors);
  checkedSchema(schema, native, errors);
  return errors;
}

/** Returns build errors for an SDL document or schema extension. */
export function validateSDL(
  document: DocumentNode,
  schema?: GraphQLSchema | null,
): readonly GraphQLError[] {
  const source = schemaDocument(document);
  const native = schema
    ? extendNativeSchema(toNativeSchema(schema), source)
    : schemaFromSDL(source);
  return native.buildErrors.map(error => fromErrorRecord(error));
}

/** Throws a GraphQL error if an SDL document has build errors. */
export function assertValidSDL(document: DocumentNode): void {
  const errors = validateSDL(document);
  if (errors.length) throw new GraphQLError(errors.map(error => error.message).join('\n\n'));
}

/** Throws a GraphQL error if an SDL document fails to extend the schema. */
export function assertValidSDLExtension(document: DocumentNode, schema: GraphQLSchema): void {
  const errors = validateSDL(document, schema);
  if (errors.length) throw new GraphQLError(errors.map(error => error.message).join('\n\n'));
}

/** Throws a GraphQL error if schema validation fails. */
export function assertValidSchema(schema: GraphQLSchema): void {
  const errors = validateSchema(schema);
  if (errors.length) throw new GraphQLError(errors.map(error => error.message).join('\n\n'));
}

export { getIntrospectionQuery, lexicographicSortSchema } from './utilities';
export { SchemaMetaFieldDef, TypeMetaFieldDef, TypeNameMetaFieldDef } from './schema';
