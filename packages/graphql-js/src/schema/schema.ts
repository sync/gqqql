import {
  Kind,
  type ConstValue,
  type InputValueDefinition,
  type OperationKind,
  type TypeRef,
} from '@gqqql/ast';
import { introspectSchema, introspectType, schemaForUse } from '@gqqql/schema/internal';
import { validateSchema as validateNativeSchema, type Schema } from '@gqqql/schema';
import type { SchemaDefinitionNode, SchemaExtensionNode } from '../language/index';
import { foundation, GraphQLString, specifiedDirectives, specifiedScalars } from './builtins';
import {
  getNamedType,
  inputCoordinate,
  GraphQLNonNull,
  isInterfaceType,
  isObjectType,
  isScalarType,
  type Extensions,
  type GraphQLAbstractType,
  type GraphQLCompositeType,
  type GraphQLDirective,
  type GraphQLField,
  type GraphQLInterfaceType,
  type GraphQLNamedType,
  type GraphQLObjectType,
} from './types';
import { collectTypes, programmaticSchema, refreshDefaults } from './programmatic';
import { bindings, createViews } from './views';
import { coerceScalarDefault, internalDefault, literalDefault, runtimeDefault } from './values';
import { fromErrorRecord, GraphQLError } from '../error';

/** Root types, directives and metadata for constructing a schema. */
export interface GraphQLSchemaConfig {
  description?: string | null;
  query?: GraphQLObjectType | null;
  mutation?: GraphQLObjectType | null;
  subscription?: GraphQLObjectType | null;
  types?: readonly GraphQLNamedType[] | null;
  directives?: readonly GraphQLDirective[] | null;
  extensions?: Extensions | null;
  astNode?: SchemaDefinitionNode | null;
  extensionASTNodes?: readonly SchemaExtensionNode[] | null;
  assumeValid?: boolean;
}

interface SchemaState {
  assumeValid?: boolean;
  native?: Schema;
  defaultsChecked?: boolean;
  internalDefaults?: boolean;
  scalarPrinters?: boolean;
  views?: ReturnType<typeof createViews>;
  types?: TypeMap;
  meta?: ReturnType<typeof metaFields>;
}

let state: (schema: GraphQLSchema) => SchemaState;

const operations = ['query', 'mutation', 'subscription'] as const;
/** A lookup table from type names to schema types. */
export type TypeMap = Record<string, GraphQLNamedType>;

/** A GraphQL schema with operation roots, types and directives. */
export class GraphQLSchema {
  get [Symbol.toStringTag]() {
    return 'GraphQLSchema';
  }
  extensions: Extensions;
  readonly #state: SchemaState = {};
  #possible = new Map<string, readonly GraphQLObjectType[]>();
  #implementations = new Map<
    string,
    { objects: readonly GraphQLObjectType[]; interfaces: readonly GraphQLInterfaceType[] }
  >();

  constructor(private readonly config: GraphQLSchemaConfig) {
    this.extensions = config.extensions ?? Object.create(null);
    this.#state.assumeValid = this.#state.defaultsChecked = config.assumeValid;
  }

  static {
    state = schema => schema.#state;
  }

  get description() {
    return this.#state.views?.description ?? this.config.description;
  }
  get astNode() {
    return this.#state.views?.astNode ?? this.config.astNode;
  }
  get extensionASTNodes() {
    return this.#state.views?.extensionASTNodes ?? this.config.extensionASTNodes ?? [];
  }

  getRootType(operation: OperationKind): GraphQLObjectType | undefined {
    const current = this.#state;
    if (!current.views) return this.config[operation] ?? undefined;
    const name = current.native!.roots[operation];
    const type = name === undefined ? undefined : this.getType(name);
    return isObjectType(type) ? type : undefined;
  }

  getQueryType() {
    return this.getRootType('query');
  }
  getMutationType() {
    return this.getRootType('mutation');
  }
  getSubscriptionType() {
    return this.getRootType('subscription');
  }

  getType(name: string): GraphQLNamedType | undefined {
    const current = this.#state;
    return current.types
      ? current.types[name]
      : current.views
        ? current.views.type(name)
        : this.getTypeMap()[name];
  }

  getTypeMap(): TypeMap {
    const current = this.#state;
    if (!current.types) {
      const map: Record<string, GraphQLNamedType> = Object.create(null);
      if (current.views) {
        for (const name of current.native!.types.keys()) map[name] = current.views.type(name)!;
      } else {
        for (const type of collectTypes(
          this.config.types ?? [],
          operations.map(operation => this.config[operation]),
          this.getDirectives(),
        )) {
          map[type.name] = type;
        }
        const introspection = programmaticIntrospection();
        for (const [name, type] of Object.entries(introspection)) map[name] ??= type;
      }
      current.types = map;
    }
    return current.types;
  }

  getField(parentType: GraphQLCompositeType, name: string): GraphQLField | undefined {
    if (
      name === '__typename' ||
      ((name === '__schema' || name === '__type') && parentType === this.getQueryType())
    ) {
      return (this.#state.meta ??= metaFields(this))[name];
    }
    return isObjectType(parentType) || isInterfaceType(parentType)
      ? parentType.getFields()[name]
      : undefined;
  }

  getDirectives(): readonly GraphQLDirective[] {
    return this.#state.views?.directives() ?? this.config.directives ?? specifiedDirectives;
  }

  getDirective(name: string): GraphQLDirective | undefined {
    const current = this.#state;
    return current.views
      ? current.views.directive(name)
      : this.getDirectives().find(directive => directive.name === name);
  }

  getPossibleTypes(type: GraphQLAbstractType): readonly GraphQLObjectType[] {
    let result = this.#possible.get(type.name);
    if (!result) {
      result = (toNativeSchema(this).possibleTypes.get(type.name) ?? [])
        .map(type => this.getType(type.name))
        .filter(isObjectType);
      this.#possible.set(type.name, result);
    }
    return result;
  }

  getImplementations(type: GraphQLInterfaceType) {
    let result = this.#implementations.get(type.name);
    if (!result) {
      const types = (toNativeSchema(this).interfaceImplementations.get(type.name) ?? []).map(type =>
        this.getType(type.name),
      );
      result = { objects: types.filter(isObjectType), interfaces: types.filter(isInterfaceType) };
      this.#implementations.set(type.name, result);
    }
    return result;
  }

  isSubType(
    abstractType: GraphQLAbstractType,
    type: GraphQLObjectType | GraphQLInterfaceType,
  ): boolean {
    return isInterfaceType(abstractType) && isInterfaceType(type)
      ? this.getImplementations(abstractType).interfaces.includes(type)
      : isObjectType(type) && this.getPossibleTypes(abstractType).includes(type);
  }

  toConfig() {
    return {
      description: this.description,
      query: this.getQueryType(),
      mutation: this.getMutationType(),
      subscription: this.getSubscriptionType(),
      types: Object.values(this.getTypeMap()),
      directives: this.getDirectives(),
      extensions: this.extensions,
      astNode: this.astNode,
      extensionASTNodes: this.extensionASTNodes,
      assumeValid: this.config.assumeValid ?? false,
    };
  }

  /** @internal */
  static native(schema: GraphQLSchema, errors?: GraphQLError[]): Schema {
    const current = schema.#state;
    let projection;
    if (current.native) {
      const views = current.views;
      const changes = views?.changes();
      if (!views || !changes) return current.native;
      current.defaultsChecked = schema.config.assumeValid;
      const diagnostics = errors ?? [];
      // @ref LLP 0011#variable-and-argument-adaptation
      for (let retries = 0; ; retries++) {
        const revision = views.revision();
        const before = diagnostics.length;
        projection = refreshDefaults(current.native, changes, diagnostics, current.assumeValid);
        if (diagnostics.length > before) {
          if (revision === views.revision()) {
            if (!errors) throw diagnostics[before].cause ?? diagnostics[before];
            return projection.native;
          }
          diagnostics.length = before;
        }
        if (views.applied(revision)) break;
        if (retries >= changes.size) {
          const error = new GraphQLError('Input defaults kept changing during schema projection.');
          if (!errors) throw error;
          errors.push(error);
          return current.native;
        }
      }

      wrappers.delete(current.native);
    } else {
      const roots = Object.fromEntries(
        operations.flatMap(operation => {
          const type = schema.config[operation];
          return type ? [[operation, type.name]] : [];
        }),
      );
      projection = programmaticSchema(schema, roots, errors, schema.config.assumeValid);
      if (errors?.length) return projection.native;
    }

    const { native, internalDefaults } = projection;
    current.native = native;
    current.internalDefaults = internalDefaults;
    current.scalarPrinters = projection.scalarPrinters;
    wrappers.set(native, schema);
    return native;
  }
}

// @ref LLP 0011#variable-and-argument-adaptation
export function hasInternalDefaults(schema: GraphQLSchema) {
  return state(schema).internalDefaults;
}

// @ref LLP 0011#variable-and-argument-adaptation
export function checkedSchema(schema: GraphQLSchema, native: Schema, errors?: GraphQLError[]) {
  const current = state(schema);
  if (current.assumeValid || (!errors && current.defaultsChecked)) return native;

  const views = current.views;
  const diagnostics = errors ?? [];
  let edited: Set<string> | undefined;
  for (let retries = 0; ; retries++) {
    const revision = views?.revision();
    if (errors) {
      for (const error of validateNativeSchema(native)) errors.push(fromErrorRecord(error));
    }
    checkScalarDefaults(schema, native, diagnostics);
    if (!views || views.revision() === revision) {
      if (!errors && diagnostics.length) throw diagnostics[0];
      return native;
    }
    current.defaultsChecked = false;
    diagnostics.length = 0;
    edited ??= new Set();
    for (const coordinate of views.changes()?.keys() ?? []) edited.add(coordinate);
    if (retries >= edited.size) {
      const error = new GraphQLError('Input defaults kept changing during schema validation.');
      if (!errors) throw error;
      errors.push(error);
      return native;
    }
    native = GraphQLSchema.native(schema, errors);
  }
}

function checkScalarDefaults(schema: GraphQLSchema, native: Schema, errors: GraphQLError[]) {
  const current = state(schema);
  if (current.defaultsChecked) return;

  let custom = false;
  for (const type of native.types.values()) {
    if (type.kind === Kind.ScalarType && !specifiedScalars.has(type.name)) {
      custom = true;
      break;
    }
  }

  if (!custom) {
    current.defaultsChecked = true;
    return;
  }

  const pending: [TypeRef, ConstValue][] = [];
  function inputs(definitions: readonly InputValueDefinition[], owner: string, field?: string) {
    for (const definition of definitions) {
      if (definition.defaultValue === null) continue;
      if (internalDefault(definition.defaultValue)) continue;
      pending.push([definition.type, runtimeDefault(definition, definition.defaultValue)]);
      while (pending.length) {
        let [ref, literal] = pending.pop()!;
        if (literal.kind === Kind.Null) continue;
        while (ref.kind !== Kind.NamedType) {
          if (ref.kind === Kind.ListType && literal.kind === Kind.List) break;
          ref = ref.type;
        }

        if (ref.kind === Kind.ListType && literal.kind === Kind.List) {
          for (let i = literal.items.length - 1; i >= 0; i--) {
            pending.push([ref.type, literal.items[i]]);
          }
          continue;
        }
        if (ref.kind !== Kind.NamedType || specifiedScalars.has(ref.name)) continue;

        const named = native.types.get(ref.name);
        if (named?.kind === Kind.InputObjectType && literal.kind === Kind.Object) {
          for (let i = literal.fields.length - 1; i >= 0; i--) {
            const entry = literal.fields[i];
            const field = named.fieldMap.get(entry.name);
            if (field) pending.push([field.type, entry.value]);
          }
        } else if (named?.kind === Kind.ScalarType) {
          const type = schema.getType(ref.name);
          if (isScalarType(type)) {
            try {
              coerceScalarDefault(literalDefault(literal), type);
            } catch (cause) {
              const error = new GraphQLError(
                'Invalid default value for "' +
                  inputCoordinate(field ? owner + '.' + field : owner, definition.name) +
                  '" of type "' +
                  ref.name +
                  '".',
                { cause },
              );
              errors.push(error);
            }
          }
        }
      }
    }
  }
  for (const directive of native.directives.values()) {
    inputs(directive.arguments, '@' + directive.name);
  }

  for (const type of native.types.values()) {
    if (type.kind === Kind.InputObjectType) inputs(type.fields, type.name);
    else if (type.kind === Kind.ObjectType || type.kind === Kind.InterfaceType) {
      for (const field of type.fields) inputs(field.arguments, type.name, field.name);
    }
  }

  if (!errors.length) current.defaultsChecked = true;
}

function metaFields(schema: GraphQLSchema) {
  const string = schema.getType('String');
  const type = schema.getType('__Type');
  const root = schema.getType('__Schema');
  const local = isScalarType(string) && string !== GraphQLString;
  return {
    __typename: local
      ? { ...TypeNameMetaFieldDef, type: new GraphQLNonNull(string) }
      : TypeNameMetaFieldDef,
    __schema:
      isObjectType(root) && root !== getNamedType(SchemaMetaFieldDef.type)
        ? { ...SchemaMetaFieldDef, type: new GraphQLNonNull(root) }
        : SchemaMetaFieldDef,
    __type:
      isObjectType(type) && (local || type !== TypeMetaFieldDef.type)
        ? {
            ...TypeMetaFieldDef,
            type,
            args: local
              ? [{ ...TypeMetaFieldDef.args[0], type: new GraphQLNonNull(string) }]
              : TypeMetaFieldDef.args,
          }
        : TypeMetaFieldDef,
  };
}

const wrappers = new WeakMap<Schema, GraphQLSchema>();

/** Returns the native schema behind a GraphQL.js schema. */
export function toNativeSchema(schema: GraphQLSchema): Schema {
  return GraphQLSchema.native(schema);
}

// @ref LLP 0011#shapes-at-the-boundary-decided
/** Returns a GraphQL.js view of a native schema. */
export function wrapSchema(native: Schema): GraphQLSchema {
  return wrapBuiltSchema(native);
}

export function wrapBuiltSchema(native: Schema, assumeValid?: boolean): GraphQLSchema {
  native = schemaForUse(native);
  let schema = wrappers.get(native);
  if (!schema) {
    schema = new GraphQLSchema({ assumeValid });
    const current = state(schema);
    current.native = native;
    current.views = createViews(native);
    wrappers.set(native, schema);
  }
  return schema;
}

export function wrapExtendedSchema(
  native: Schema,
  previous: GraphQLSchema,
  assumeValid = state(previous).assumeValid,
): GraphQLSchema {
  const schema = new GraphQLSchema({ extensions: previous.extensions, assumeValid });
  const current = state(schema);
  const prior = state(previous);
  if (prior.scalarPrinters) native = refreshDefaults(native, schema).native;
  current.native = native;
  current.scalarPrinters = prior.scalarPrinters;
  current.internalDefaults = prior.internalDefaults;
  current.views = createViews(
    native,
    prior.views
      ? prior.views.bindings()
      : bindings(Object.values(previous.getTypeMap()), previous.getDirectives(), previous),
  );
  // NOTE(@kitten): An extension can add an enum value or input field that a rejected default needs.
  if (prior.assumeValid && prior.internalDefaults) current.views.retryRejected();
  wrappers.set(native, schema);
  return schema;
}

let introspection: Record<string, GraphQLNamedType> | undefined;
function programmaticIntrospection() {
  if (!introspection) {
    const schema = wrapSchema(foundation);
    introspection = Object.fromEntries(
      Object.entries(schema.getTypeMap()).filter(([name]) => name.startsWith('__')),
    );
  }
  return introspection;
}

/** Tests whether a value is a GraphQL schema instance. */
export const isSchema = (value: unknown): value is GraphQLSchema => value instanceof GraphQLSchema;

/** Checks whether two composite types share a possible runtime object type. */
export function doTypesOverlap(
  schema: GraphQLSchema,
  first: GraphQLObjectType | GraphQLAbstractType,
  second: GraphQLObjectType | GraphQLAbstractType,
): boolean {
  if (first === second) return true;
  if (isObjectType(first)) return !isObjectType(second) && schema.isSubType(second, first);
  if (isObjectType(second)) return schema.isSubType(first, second);

  const left = schema.getPossibleTypes(first);
  if (!left.length) return false;
  if (schema.isSubType !== GraphQLSchema.prototype.isSubType) {
    return left.some(type => schema.isSubType(second, type));
  }

  const right = schema.getPossibleTypes(second);
  if (right.includes(left[0])) return true;
  if (left.length < 32 || right.length < 32) {
    for (let i = 1; i < left.length; i++) if (right.includes(left[i])) return true;
    return false;
  }

  const members = new Set(right);
  for (let i = 1; i < left.length; i++) if (members.has(left[i])) return true;
  return false;
}

function introspectionType(name: string) {
  return programmaticIntrospection()[name] as GraphQLObjectType;
}

let schemaType: GraphQLField['type'] | undefined;

/** The `__schema` field for introspecting the schema. */
export const SchemaMetaFieldDef: GraphQLField = {
  name: '__schema',
  get type() {
    return (schemaType ??= new GraphQLNonNull(introspectionType('__Schema')));
  },
  args: [],
  extensions: Object.create(null),
  resolve: (_source, _args, _context, info) => introspectSchema(toNativeSchema(info.schema)),
};
/** The `__type` field for looking up a type by name. */
export const TypeMetaFieldDef: GraphQLField = {
  name: '__type',
  get type() {
    return introspectionType('__Type');
  },
  args: [
    {
      name: 'name',
      type: new GraphQLNonNull(GraphQLString),
      defaultValue: undefined,
      extensions: Object.create(null),
    },
  ],
  extensions: Object.create(null),
  resolve: (_source, args, _context, info) =>
    introspectType(toNativeSchema(info.schema), args.name),
};
/** The `__typename` field for the current object’s concrete type name. */
export const TypeNameMetaFieldDef: GraphQLField = {
  name: '__typename',
  type: new GraphQLNonNull(GraphQLString),
  args: [],
  extensions: Object.create(null),
  resolve: (_source, _args, _context, info) => info.parentType.name,
};
