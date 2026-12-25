import type { ConstValue } from '@gqqql/ast';
import type {
  ConstValueNode,
  DirectiveDefinitionNode,
  DirectiveExtensionNode,
  EnumTypeDefinitionNode,
  EnumTypeExtensionNode,
  EnumValueDefinitionNode,
  FieldDefinitionNode,
  InputObjectTypeDefinitionNode,
  InputObjectTypeExtensionNode,
  InputValueDefinitionNode,
  InterfaceTypeDefinitionNode,
  InterfaceTypeExtensionNode,
  ObjectTypeDefinitionNode,
  ObjectTypeExtensionNode,
  ScalarTypeDefinitionNode,
  ScalarTypeExtensionNode,
  UnionTypeDefinitionNode,
  UnionTypeExtensionNode,
  ValueNode,
} from '../language/index';
import { toNativeNode } from '../language/conversion';
import type { GraphQLFieldResolver, GraphQLIsTypeOfFn, GraphQLTypeResolver } from '../execution';
import { valueFromASTUntyped, replaceVariables } from './untyped';

type Maybe<T> = T | null | undefined;
/** A value or a function that supplies it on demand. */
export type Thunk<T> = T | (() => T);
/** A readonly array or a function that supplies it on demand. */
export type ThunkReadonlyArray<T> = Thunk<readonly T[]>;
/** A string-keyed record or a function that supplies it on demand. */
export type ThunkObjMap<T> = Thunk<Record<string, T>>;
/** Application metadata attached to a schema element. */
export type Extensions = Readonly<Record<string | symbol, unknown>>;

function evaluate<T>(value: Thunk<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value;
}

function mapEntries<T, U>(
  record: Record<string, T>,
  project: (value: T, name: string) => U,
): Record<string, U> {
  const result: Record<string, U> = Object.create(null);
  for (const [name, value] of Object.entries(record)) result[name] = project(value, name);
  return result;
}

interface Metadata<Node> {
  description?: Maybe<string>;
  extensions?: Maybe<Extensions>;
  astNode?: Maybe<Node>;
}
interface NamedConfig<Node, Extension> extends Metadata<Node> {
  name: string;
  extensionASTNodes?: Maybe<readonly Extension[]>;
}

class Named<Node, Extension = never> {
  readonly name: string;
  readonly description: Maybe<string>;
  extensions: Extensions;

  constructor(private readonly metadata: NamedConfig<Node, Extension>) {
    this.name = metadata.name;
    this.description = metadata.description;
    this.extensions = metadata.extensions ?? Object.create(null);
  }

  get astNode(): Maybe<Node> {
    return this.metadata.astNode;
  }
  get extensionASTNodes(): readonly Extension[] {
    return this.metadata.extensionASTNodes ?? [];
  }

  toString(): string {
    return this.name;
  }
  toJSON(): string {
    return this.name;
  }

  protected namedConfig() {
    return {
      name: this.name,
      description: this.description,
      extensions: this.extensions,
      astNode: this.astNode,
      extensionASTNodes: this.extensionASTNodes,
    };
  }
}

/** A default input expressed as a runtime value or constant literal. */
export type GraphQLDefaultInput =
  | { value: unknown; literal?: never }
  | { literal: ConstValueNode; value?: never };

/** The type, default and metadata of a field or directive argument. */
export interface GraphQLArgumentConfig extends Metadata<InputValueDefinitionNode> {
  type: GraphQLInputType;
  default?: GraphQLDefaultInput;
  defaultValue?: unknown;
  deprecationReason?: Maybe<string>;
}

/** Argument configurations indexed by argument name. */
export type GraphQLFieldConfigArgumentMap = Record<string, GraphQLArgumentConfig>;

/** A named argument on a field or directive. */
export interface GraphQLArgument extends GraphQLArgumentConfig {
  name: string;
  extensions: Extensions;
  defaultValue: unknown;
}

export interface ListPosition {
  children?: Map<string | number, ListPosition>;
  reads?: WeakMap<object, { items: readonly unknown[] | undefined } | { error: unknown }>;
}

export interface DefaultSlot {
  lists?: ListPosition;
  readSDL?: () => unknown;
  fallback?: {
    literal: ConstValue;
    prepare: () => { value: unknown } | { literal: ConstValue; save: (value: unknown) => void };
  };
  source?: GraphQLDefaultInput;
  type?: GraphQLInputType;
  literal?: ConstValue;
}

const foreignDefaults = new WeakMap<GraphQLArgument, DefaultSlot>();

const argumentState = Symbol('argument state');
interface ArgumentState {
  owner: string;
  slot?: DefaultSlot;
}

type OwnedArgument = GraphQLArgument & { [argumentState]: ArgumentState };

function stateOf(argument: GraphQLArgument): ArgumentState | undefined {
  return (argument as OwnedArgument)[argumentState];
}

export function ownArgument(argument: GraphQLArgument, owner: string) {
  return Object.defineProperty(argument, argumentState, { value: { owner } });
}

export function inputCoordinate(owner: string, name: string) {
  return owner.includes('.') || owner.startsWith('@')
    ? owner + '(' + name + ':)'
    : owner + '.' + name;
}

export function argumentCoordinate(argument: GraphQLArgument) {
  const owner = stateOf(argument)?.owner;
  return owner ? inputCoordinate(owner, argument.name) : argument.name;
}

export function defaultSlot(argument: GraphQLArgument) {
  const state = stateOf(argument);
  if (state) return (state.slot ??= {});
  let slot = foreignDefaults.get(argument);
  if (slot === undefined) foreignDefaults.set(argument, (slot = {}));
  return slot;
}

export function hasPreparedList(argument: GraphQLArgument) {
  const state = stateOf(argument);
  const slot = state ? state.slot : foreignDefaults.get(argument);
  return !!slot?.type && isListType(getNullableType(slot.type));
}

export function clearedFallback(argument: GraphQLArgument) {
  return stateOf(argument)?.slot?.fallback;
}

export function resetDefault(argument: GraphQLArgument) {
  (argument as OwnedArgument)[argumentState].slot = undefined;
}

export function registerViewDefault(argument: GraphQLArgument, slot: DefaultSlot) {
  (argument as OwnedArgument)[argumentState].slot = slot;
}

type ArgumentRecord = OwnedArgument & {
  [argumentState]: { config: GraphQLArgumentConfig };
};

function writeArgument(argument: ArgumentRecord, key: string, value: unknown) {
  Object.defineProperty(argument, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

const argumentAccessors = {
  default: {
    enumerable: true,
    configurable: true,
    get(this: ArgumentRecord) {
      return this[argumentState].config.default;
    },
    set(this: ArgumentRecord, value: unknown) {
      writeArgument(this, 'default', value);
    },
  },
  defaultValue: {
    enumerable: true,
    configurable: true,
    get(this: ArgumentRecord) {
      return this[argumentState].config.defaultValue;
    },
    set(this: ArgumentRecord, value: unknown) {
      writeArgument(this, 'defaultValue', value);
    },
  },
  astNode: {
    enumerable: true,
    configurable: true,
    get(this: ArgumentRecord) {
      return this[argumentState].config.astNode;
    },
  },
};

function makeArgument(config: GraphQLArgumentConfig, name: string, owner: string): GraphQLArgument {
  const argument = {
    name,
    type: config.type,
    description: config.description,
    deprecationReason: config.deprecationReason,
    extensions: config.extensions ?? Object.create(null),
  };
  Object.defineProperty(argument, argumentState, { value: { config, owner } });
  return Object.defineProperties(argument, argumentAccessors) as GraphQLArgument;
}

function makeArguments(
  args: GraphQLFieldConfigArgumentMap | undefined,
  owner: string,
  name: string,
) {
  if (!args) return [];
  return Object.entries(args).map(([key, arg]) => makeArgument(arg, key, owner + '.' + name));
}

/** The return type, arguments and resolvers of an output field. */
export interface GraphQLFieldConfig<
  TSource,
  TContext,
  TArgs = any,
> extends Metadata<FieldDefinitionNode> {
  type: GraphQLOutputType;
  args?: GraphQLFieldConfigArgumentMap;
  resolve?: GraphQLFieldResolver<TSource, TContext, TArgs>;
  subscribe?: GraphQLFieldResolver<TSource, TContext, TArgs>;
  deprecationReason?: Maybe<string>;
}

/** Output field configurations indexed by field name. */
export type GraphQLFieldConfigMap<TSource, TContext> = Record<
  string,
  GraphQLFieldConfig<TSource, TContext>
>;

/** A named field on an object or interface with its arguments and resolvers. */
export interface GraphQLField<TSource = any, TContext = any, TArgs = any> extends Omit<
  GraphQLFieldConfig<TSource, TContext, TArgs>,
  'args'
> {
  name: string;
  args: readonly GraphQLArgument[];
  extensions: Extensions;
}

/** Object or interface fields indexed by name. */
export type GraphQLFieldMap<TSource, TContext> = Record<string, GraphQLField<TSource, TContext>>;

function argumentConfigs(args: readonly GraphQLArgument[]): GraphQLFieldConfigArgumentMap {
  return Object.fromEntries(args.map(({ name, ...config }) => [name, config]));
}

export const members = Symbol('materialized members');
export const defaultParser = Symbol('default literal parser');
const direct = Symbol('native fields');
export function viewFields<T>(read: () => Record<string, T>) {
  return { [direct]: read };
}

function makeMembers<T, U>(
  config: Record<string, T> & { [direct]?: () => Record<string, U> },
  project: (value: T, name: string) => U,
): Record<string, U> {
  return config[direct] ? config[direct]() : mapEntries(config, project);
}

function makeFields<TSource, TContext>(
  fields: GraphQLFieldConfigMap<TSource, TContext>,
  owner: string,
): GraphQLFieldMap<TSource, TContext> {
  return makeMembers(fields, (config, name) => ({
    name,
    type: config.type,
    description: config.description,
    args: makeArguments(config.args, owner, name),
    resolve: config.resolve,
    subscribe: config.subscribe,
    deprecationReason: config.deprecationReason,
    extensions: config.extensions ?? Object.create(null),
    get astNode() {
      return config.astNode;
    },
  }));
}

function fieldConfigs<TSource, TContext>(
  fields: GraphQLFieldMap<TSource, TContext>,
): GraphQLFieldConfigMap<TSource, TContext> {
  return mapEntries(fields, ({ name: _name, args, ...field }) => ({
    ...field,
    args: argumentConfigs(args),
  }));
}

/** Fields, interfaces and runtime type checks for an object type. */
export interface GraphQLObjectTypeConfig<TSource, TContext> extends NamedConfig<
  ObjectTypeDefinitionNode,
  ObjectTypeExtensionNode
> {
  fields: ThunkObjMap<GraphQLFieldConfig<TSource, TContext>>;
  interfaces?: ThunkReadonlyArray<GraphQLInterfaceType>;
  isTypeOf?: GraphQLIsTypeOfFn<TSource, TContext>;
}

/** A concrete output type with fields and optional interfaces. */
export class GraphQLObjectType<TSource = any, TContext = any> extends Named<
  ObjectTypeDefinitionNode,
  ObjectTypeExtensionNode
> {
  [members]?: GraphQLFieldMap<TSource, TContext>;
  #interfaces?: readonly GraphQLInterfaceType[];
  isTypeOf: GraphQLIsTypeOfFn<TSource, TContext> | undefined;

  constructor(private readonly config: GraphQLObjectTypeConfig<TSource, TContext>) {
    super(config);
    this.isTypeOf = config.isTypeOf;
  }

  getFields(): GraphQLFieldMap<TSource, TContext> {
    return (this[members] ??= makeFields(evaluate(this.config.fields), this.name));
  }
  getInterfaces(): readonly GraphQLInterfaceType[] {
    return (this.#interfaces ??= evaluate(this.config.interfaces ?? []));
  }

  toConfig() {
    return {
      ...this.namedConfig(),
      fields: fieldConfigs(this.getFields()),
      interfaces: this.getInterfaces(),
      isTypeOf: this.isTypeOf,
    };
  }
}

/** Fields, parent interfaces and type resolution for an interface. */
export interface GraphQLInterfaceTypeConfig<TSource, TContext> extends NamedConfig<
  InterfaceTypeDefinitionNode,
  InterfaceTypeExtensionNode
> {
  fields: ThunkObjMap<GraphQLFieldConfig<TSource, TContext>>;
  interfaces?: ThunkReadonlyArray<GraphQLInterfaceType>;
  resolveType?: GraphQLTypeResolver<TSource, TContext>;
}

/** An abstract type describing fields shared by its implementations. */
export class GraphQLInterfaceType<TSource = any, TContext = any> extends Named<
  InterfaceTypeDefinitionNode,
  InterfaceTypeExtensionNode
> {
  [members]?: GraphQLFieldMap<TSource, TContext>;
  #interfaces?: readonly GraphQLInterfaceType[];
  resolveType: GraphQLTypeResolver<TSource, TContext> | undefined;

  constructor(private readonly config: GraphQLInterfaceTypeConfig<TSource, TContext>) {
    super(config);
    this.resolveType = config.resolveType;
  }

  getFields(): GraphQLFieldMap<TSource, TContext> {
    return (this[members] ??= makeFields(evaluate(this.config.fields), this.name));
  }
  getInterfaces(): readonly GraphQLInterfaceType[] {
    return (this.#interfaces ??= evaluate(this.config.interfaces ?? []));
  }

  toConfig() {
    return {
      ...this.namedConfig(),
      fields: fieldConfigs(this.getFields()),
      interfaces: this.getInterfaces(),
      resolveType: this.resolveType,
    };
  }
}

/** Member types and type resolution for a union. */
export interface GraphQLUnionTypeConfig<TSource, TContext> extends NamedConfig<
  UnionTypeDefinitionNode,
  UnionTypeExtensionNode
> {
  types: ThunkReadonlyArray<GraphQLObjectType>;
  resolveType?: GraphQLTypeResolver<TSource, TContext>;
}

/** A union of object types. */
export class GraphQLUnionType<TSource = any, TContext = any> extends Named<
  UnionTypeDefinitionNode,
  UnionTypeExtensionNode
> {
  #types?: readonly GraphQLObjectType[];
  resolveType: GraphQLTypeResolver<TSource, TContext> | undefined;

  constructor(private readonly config: GraphQLUnionTypeConfig<TSource, TContext>) {
    super(config);
    this.resolveType = config.resolveType;
  }

  getTypes(): readonly GraphQLObjectType[] {
    return (this.#types ??= evaluate(this.config.types));
  }
  toConfig() {
    return { ...this.namedConfig(), types: this.getTypes(), resolveType: this.resolveType };
  }
}

/** The type, default and metadata of an input object field. */
export type GraphQLInputFieldConfig = GraphQLArgumentConfig;
/** A named field of an input object. */
export type GraphQLInputField = GraphQLArgument;
/** Input field configurations indexed by field name. */
export type GraphQLInputFieldConfigMap = Record<string, GraphQLInputFieldConfig>;
/** Input object fields indexed by name. */
export type GraphQLInputFieldMap = Record<string, GraphQLInputField>;
/** Fields and optional OneOf semantics for an input object. */
export interface GraphQLInputObjectTypeConfig extends NamedConfig<
  InputObjectTypeDefinitionNode,
  InputObjectTypeExtensionNode
> {
  fields: ThunkObjMap<GraphQLInputFieldConfig>;
  isOneOf?: boolean;
}

/** A structured input type with named fields. */
export class GraphQLInputObjectType extends Named<
  InputObjectTypeDefinitionNode,
  InputObjectTypeExtensionNode
> {
  [members]?: GraphQLInputFieldMap;
  readonly isOneOf: boolean;

  constructor(private readonly config: GraphQLInputObjectTypeConfig) {
    super(config);
    this.isOneOf = config.isOneOf ?? false;
  }

  getFields(): GraphQLInputFieldMap {
    return (this[members] ??= makeMembers(evaluate(this.config.fields), (config, name) =>
      makeArgument(config, name, this.name),
    ));
  }

  toConfig() {
    return {
      ...this.namedConfig(),
      fields: argumentConfigs(Object.values(this.getFields())),
      isOneOf: this.isOneOf,
    };
  }
}

/** The runtime value and metadata of an enum member. */
export interface GraphQLEnumValueConfig extends Metadata<EnumValueDefinitionNode> {
  value?: any;
  deprecationReason?: Maybe<string>;
}
/** A named enum member with its corresponding runtime value. */
export interface GraphQLEnumValue extends GraphQLEnumValueConfig {
  name: string;
  value: any;
  extensions: Extensions;
}
/** Enum value configurations indexed by GraphQL name. */
export type GraphQLEnumValueConfigMap = Record<string, GraphQLEnumValueConfig>;
/** Values and metadata for an enum type. */
export interface GraphQLEnumTypeConfig extends NamedConfig<
  EnumTypeDefinitionNode,
  EnumTypeExtensionNode
> {
  values: ThunkObjMap<GraphQLEnumValueConfig>;
}

/** A type mapping a fixed set of names to runtime values. */
export class GraphQLEnumType extends Named<EnumTypeDefinitionNode, EnumTypeExtensionNode> {
  [members]?: Record<string, GraphQLEnumValue>;
  #valueList?: readonly GraphQLEnumValue[];

  constructor(private readonly config: GraphQLEnumTypeConfig) {
    super(config);
  }

  #valueMap() {
    return (this[members] ??= makeMembers(evaluate(this.config.values), (value, name) => ({
      name,
      value: value.value === undefined ? name : value.value,
      description: value.description,
      deprecationReason: value.deprecationReason,
      extensions: value.extensions ?? Object.create(null),
      get astNode() {
        return value.astNode;
      },
    })));
  }

  getValues(): readonly GraphQLEnumValue[] {
    return (this.#valueList ??= Object.values(this.#valueMap()));
  }
  getValue(name: string): GraphQLEnumValue | undefined {
    return this.#valueMap()[name];
  }

  coerceOutputValue(value: unknown): string {
    const entries = this.getValues();
    for (let i = 0, length = entries.length; i < length; i++) {
      const entry = entries[i];
      if (Object.is(entry.value, value) || entry.value === value) return entry.name;
    }
    throw new TypeError(`Invalid output value for enum ${this.name}.`);
  }

  coerceInputValue(value: unknown): any {
    const entry = typeof value === 'string' ? this.getValue(value) : undefined;
    if (!entry) throw new TypeError(`Invalid input value for enum ${this.name}.`);
    return entry.value;
  }

  coerceInputLiteral(node: ConstValueNode): any {
    if (node.kind !== 'EnumValue') {
      throw new TypeError(`Expected an enum literal for ${this.name}.`);
    }
    return this.coerceInputValue(node.value);
  }

  serialize(value: unknown) {
    return this.coerceOutputValue(value);
  }
  parseValue(value: unknown) {
    return this.coerceInputValue(value);
  }
  parseLiteral(node: ValueNode) {
    if (node.kind !== 'EnumValue') {
      throw new TypeError(`Expected an enum literal for ${this.name}.`);
    }
    return this.coerceInputValue(node.value);
  }

  toConfig() {
    return {
      ...this.namedConfig(),
      values: mapEntries(this.#valueMap(), ({ name: _name, ...value }) => value),
    };
  }
}

/** Converts a scalar result to its external representation. */
export type GraphQLScalarSerializer<T> = (value: unknown) => Maybe<T>;
/** Parses a variable value into a scalar's internal representation. */
export type GraphQLScalarValueParser<T> = (value: unknown) => Maybe<T>;
/** Parses a scalar literal with optional variable bindings. */
export type GraphQLScalarLiteralParser<T> = (
  node: ValueNode,
  variables?: Maybe<Readonly<Record<string, unknown>>>,
) => Maybe<T>;
/** Coerces a resolver result to a scalar's external representation. */
export type GraphQLScalarOutputValueCoercer<T> = GraphQLScalarSerializer<T>;
/** Coerces an external input value to a scalar's internal representation. */
export type GraphQLScalarInputValueCoercer<T> = GraphQLScalarValueParser<T>;
/** Coerces a constant literal to a scalar's internal representation. */
export type GraphQLScalarInputLiteralCoercer<T> = (node: ConstValueNode) => Maybe<T>;
/** Converts a scalar value to a constant syntax node when possible. */
export type GraphQLScalarValueToLiteral = (value: unknown) => ConstValueNode | undefined;

/** Input and output coercion hooks and metadata for a scalar. */
export interface GraphQLScalarTypeConfig<TInternal = any, TExternal = any> extends NamedConfig<
  ScalarTypeDefinitionNode,
  ScalarTypeExtensionNode
> {
  specifiedByURL?: Maybe<string>;
  serialize?: GraphQLScalarSerializer<TExternal>;
  parseValue?: GraphQLScalarValueParser<TInternal>;
  parseLiteral?: GraphQLScalarLiteralParser<TInternal>;
  coerceOutputValue?: GraphQLScalarOutputValueCoercer<TExternal>;
  coerceInputValue?: GraphQLScalarInputValueCoercer<TInternal>;
  coerceInputLiteral?: GraphQLScalarInputLiteralCoercer<TInternal>;
  valueToLiteral?: GraphQLScalarValueToLiteral;
}

const identity = <T>(value: unknown) => value as T;
/** A leaf type with custom input and output coercion. */
export class GraphQLScalarType<TInternal = any, TExternal = any> extends Named<
  ScalarTypeDefinitionNode,
  ScalarTypeExtensionNode
> {
  specifiedByURL: Maybe<string>;
  coerceOutputValue: GraphQLScalarOutputValueCoercer<TExternal>;
  coerceInputValue: GraphQLScalarInputValueCoercer<TInternal>;
  coerceInputLiteral: GraphQLScalarInputLiteralCoercer<TInternal> | undefined;
  parseLiteral: GraphQLScalarLiteralParser<TInternal>;
  valueToLiteral: GraphQLScalarValueToLiteral | undefined;

  constructor(config: GraphQLScalarTypeConfig<TInternal, TExternal>) {
    super(config);
    this.specifiedByURL = config.specifiedByURL;
    this.coerceOutputValue = config.coerceOutputValue ?? config.serialize ?? identity<TExternal>;
    this.coerceInputValue = config.coerceInputValue ?? config.parseValue ?? identity<TInternal>;
    this.coerceInputLiteral = config.coerceInputLiteral;
    this.valueToLiteral = config.valueToLiteral;
    this.parseLiteral =
      config.parseLiteral ??
      ((node, variables) => {
        if (this.coerceInputLiteral) {
          const literal = replaceVariables(toNativeNode(node), variables);
          return literal === undefined ? undefined : this.coerceInputLiteral(literal);
        }
        return this.coerceInputValue(valueFromASTUntyped(node, variables));
      });
    if (!config.parseLiteral) {
      Object.defineProperty(this.parseLiteral, defaultParser, { value: true });
    }
  }

  get serialize(): GraphQLScalarSerializer<TExternal> {
    return this.coerceOutputValue;
  }
  set serialize(coerce: GraphQLScalarSerializer<TExternal>) {
    this.coerceOutputValue = coerce;
  }
  get parseValue(): GraphQLScalarValueParser<TInternal> {
    return this.coerceInputValue;
  }
  set parseValue(coerce: GraphQLScalarValueParser<TInternal>) {
    this.coerceInputValue = coerce;
  }

  toConfig() {
    return {
      ...this.namedConfig(),
      specifiedByURL: this.specifiedByURL,
      serialize: this.serialize,
      parseValue: this.parseValue,
      parseLiteral: this.parseLiteral,
      coerceOutputValue: this.coerceOutputValue,
      coerceInputValue: this.coerceInputValue,
      coerceInputLiteral: this.coerceInputLiteral,
      valueToLiteral: this.valueToLiteral,
    };
  }
}

function typeString(type: GraphQLType): string {
  let lists = 0,
    suffix = '';
  while (isWrappingType(type)) {
    if (isListType(type)) lists++;
    suffix = (isListType(type) ? ']' : '!') + suffix;
    type = type.ofType;
  }
  return '['.repeat(lists) + String(type) + suffix;
}

/** A list whose items have the given type. */
export class GraphQLList<T extends GraphQLType> {
  declare private readonly wrapper: void;
  constructor(readonly ofType: T) {}
  toString(): string {
    return typeString(this);
  }
  toJSON(): string {
    return this.toString();
  }
}

/** A type wrapper that excludes `null`. */
export class GraphQLNonNull<T extends GraphQLNullableType> {
  declare private readonly wrapper: void;
  constructor(readonly ofType: T) {
    if (isNonNullType(ofType)) throw new TypeError('A non-null type cannot wrap a non-null type.');
  }
  toString(): string {
    return typeString(this);
  }
  toJSON(): string {
    return this.toString();
  }
}

/** A scalar or enum type. */
export type GraphQLLeafType = GraphQLScalarType | GraphQLEnumType;
/** An interface or union resolved to a concrete object type at runtime. */
export type GraphQLAbstractType = GraphQLInterfaceType | GraphQLUnionType;
/** An object, interface or union with selectable fields. */
export type GraphQLCompositeType = GraphQLObjectType | GraphQLAbstractType;
/** A scalar, enum or input object type. */
export type GraphQLNamedInputType = GraphQLLeafType | GraphQLInputObjectType;
/** A scalar, enum, object, interface or union type. */
export type GraphQLNamedOutputType = GraphQLLeafType | GraphQLCompositeType;
/** A schema type identified by name, without list or non-null wrappers. */
export type GraphQLNamedType = GraphQLNamedInputType | GraphQLNamedOutputType;
/** A named input type or a list of input values. */
export type GraphQLNullableInputType = GraphQLNamedInputType | GraphQLList<GraphQLInputType>;
/** A named output type or a list of output values. */
export type GraphQLNullableOutputType = GraphQLNamedOutputType | GraphQLList<GraphQLOutputType>;
/** A type for arguments, input fields and variables. */
export type GraphQLInputType = GraphQLNullableInputType | GraphQLNonNull<GraphQLNullableInputType>;
/** A field result type, including list and non-null wrappers. */
export type GraphQLOutputType =
  | GraphQLNullableOutputType
  | GraphQLNonNull<GraphQLNullableOutputType>;
/** A named type or list that accepts null. */
export type GraphQLNullableType = GraphQLNamedType | GraphQLList<GraphQLType>;
/** A list or non-null wrapper around another type. */
export type GraphQLWrappingType = GraphQLList<GraphQLType> | GraphQLNonNull<GraphQLNullableType>;
/** A named or wrapped GraphQL type. */
export type GraphQLType = GraphQLNamedType | GraphQLWrappingType;

/** Tests whether a value is a scalar type. */
export const isScalarType = (type: unknown): type is GraphQLScalarType =>
  type instanceof GraphQLScalarType;
/** Tests whether a value is an object type. */
export const isObjectType = (type: unknown): type is GraphQLObjectType =>
  type instanceof GraphQLObjectType;
/** Tests whether a value is an interface type. */
export const isInterfaceType = (type: unknown): type is GraphQLInterfaceType =>
  type instanceof GraphQLInterfaceType;
/** Tests whether a value is a union type. */
export const isUnionType = (type: unknown): type is GraphQLUnionType =>
  type instanceof GraphQLUnionType;
/** Tests whether a value is an enum type. */
export const isEnumType = (type: unknown): type is GraphQLEnumType =>
  type instanceof GraphQLEnumType;
/** Tests whether a value is an input object type. */
export const isInputObjectType = (type: unknown): type is GraphQLInputObjectType =>
  type instanceof GraphQLInputObjectType;
/** Tests whether a type has an outer list wrapper. */
export function isListType(type: GraphQLInputType): type is GraphQLList<GraphQLInputType>;
export function isListType(type: GraphQLOutputType): type is GraphQLList<GraphQLOutputType>;
export function isListType(type: unknown): type is GraphQLList<GraphQLType>;
export function isListType(type: unknown): boolean {
  return type instanceof GraphQLList;
}
/** Tests whether a type has an outer non-null wrapper. */
export const isNonNullType = (type: unknown): type is GraphQLNonNull<GraphQLNullableType> =>
  type instanceof GraphQLNonNull;
/** Tests whether a type is a scalar or enum. */
export const isLeafType = (type: unknown): type is GraphQLLeafType =>
  isScalarType(type) || isEnumType(type);

/** Returns the scalar or enum itself, throwing for wrapped and non-leaf types. */
export function assertLeafType(type: unknown): GraphQLLeafType {
  if (isLeafType(type)) return type;
  const label =
    typeof type === 'string'
      ? JSON.stringify(type)
      : type !== null && typeof type === 'object' && !isType(type)
        ? '[object]'
        : String(type);
  throw new Error('Expected ' + label + ' to be a GraphQL leaf type.');
}

/** Tests whether an input field is non-null and has no default. */
export function isRequiredInputField(field: GraphQLInputField): boolean {
  return (
    isNonNullType(field.type) && field.default === undefined && field.defaultValue === undefined
  );
}

/** Tests whether a type is an interface or union. */
export const isAbstractType = (type: unknown): type is GraphQLAbstractType =>
  isInterfaceType(type) || isUnionType(type);
/** Tests whether a type is an object, interface or union. */
export const isCompositeType = (type: unknown): type is GraphQLCompositeType =>
  isObjectType(type) || isAbstractType(type);
/** Tests whether a type is a list or non-null wrapper. */
export const isWrappingType = (type: unknown): type is GraphQLWrappingType =>
  isListType(type) || isNonNullType(type);
/** Tests whether a value is a named GraphQL type. */
export const isNamedType = (type: unknown): type is GraphQLNamedType =>
  isLeafType(type) || isCompositeType(type) || isInputObjectType(type);
/** Tests whether a value is a named or wrapped GraphQL type. */
export const isType = (type: unknown): type is GraphQLType =>
  isNamedType(type) || isWrappingType(type);
/** Tests whether a value is a named type or list that accepts null. */
export const isNullableType = (type: unknown): type is GraphQLNullableType =>
  isNamedType(type) || isListType(type);

/** Removes all list and non-null wrappers to reveal the named type. */
export function getNamedType(type: GraphQLType): GraphQLNamedType;
export function getNamedType(type: Maybe<GraphQLType>): GraphQLNamedType | undefined;
export function getNamedType(type: Maybe<GraphQLType>): GraphQLNamedType | undefined {
  while (isWrappingType(type)) type = type.ofType;
  return type ?? undefined;
}

/** Removes the outer non-null wrapper, if present. */
export function getNullableType<T extends GraphQLNullableType>(type: T): T;
export function getNullableType<T extends GraphQLNullableType>(type: T | GraphQLNonNull<T>): T;
export function getNullableType<T extends Maybe<GraphQLType>>(
  type: T,
): T extends GraphQLNonNull<infer U> ? U : T extends GraphQLType ? T : undefined;
export function getNullableType(type: Maybe<GraphQLType>): GraphQLNullableType | undefined {
  return isNonNullType(type) ? type.ofType : (type ?? undefined);
}

/** Tests whether a type can describe a GraphQL input value. */
export function isInputType(type: unknown): type is GraphQLInputType {
  return isType(type) && (isLeafType(getNamedType(type)) || isInputObjectType(getNamedType(type)));
}

/** Tests whether a type can describe a field result. */
export function isOutputType(type: unknown): type is GraphQLOutputType {
  return isType(type) && !isInputObjectType(getNamedType(type));
}

/** Checks whether a type name starts with `__`. */
export function isIntrospectionType(type: GraphQLNamedType): boolean {
  return type.name.startsWith('__');
}

const locations = [
  'QUERY',
  'MUTATION',
  'SUBSCRIPTION',
  'FIELD',
  'FRAGMENT_DEFINITION',
  'FRAGMENT_SPREAD',
  'INLINE_FRAGMENT',
  'VARIABLE_DEFINITION',
  'SCHEMA',
  'SCALAR',
  'OBJECT',
  'FIELD_DEFINITION',
  'ARGUMENT_DEFINITION',
  'INTERFACE',
  'UNION',
  'ENUM',
  'ENUM_VALUE',
  'INPUT_OBJECT',
  'INPUT_FIELD_DEFINITION',
  'DIRECTIVE_DEFINITION',
] as const;
/** The positions where a directive can appear in a GraphQL document. */
export type DirectiveLocation = (typeof locations)[number];
export const DirectiveLocation = Object.fromEntries(locations.map(name => [name, name])) as {
  [K in DirectiveLocation]: K;
};

/** Locations, arguments and repeatability for a directive definition. */
export interface GraphQLDirectiveConfig extends NamedConfig<
  DirectiveDefinitionNode,
  DirectiveExtensionNode
> {
  locations: readonly DirectiveLocation[];
  args?: GraphQLFieldConfigArgumentMap;
  isRepeatable?: boolean;
  deprecationReason?: Maybe<string>;
}

/** A directive definition with its arguments and supported locations. */
export class GraphQLDirective extends Named<DirectiveDefinitionNode, DirectiveExtensionNode> {
  readonly locations: readonly DirectiveLocation[];
  readonly isRepeatable: boolean;
  readonly deprecationReason: Maybe<string>;
  [members]?: readonly GraphQLArgument[];

  constructor(private readonly config: GraphQLDirectiveConfig) {
    super(config);
    this.locations = config.locations;
    this.isRepeatable = config.isRepeatable ?? false;
    this.deprecationReason = config.deprecationReason;
  }

  get args() {
    return (this[members] ??= Object.values(
      makeMembers(this.config.args ?? {}, (config, name) =>
        makeArgument(config, name, '@' + this.name),
      ),
    ));
  }
  override toString(): string {
    return '@' + this.name;
  }

  toConfig() {
    return {
      ...this.namedConfig(),
      locations: this.locations,
      isRepeatable: this.isRepeatable,
      deprecationReason: this.deprecationReason,
      args: argumentConfigs(this.args),
    };
  }
}

/** Tests whether a value is a directive instance. */
export const isDirective = (value: unknown): value is GraphQLDirective =>
  value instanceof GraphQLDirective;
