import {
  Kind as NativeKind,
  type VariableDefinition as NativeVariable,
  type TypeRef,
} from '@gqqql/ast';
import { coerceVariables, createValueMap, finishInput } from '@gqqql/values/internal';
import { GraphQLError, fromErrorRecord } from './error';
import {
  print,
  toNativeNode,
  type ConstValueNode,
  type DirectiveNode,
  type FieldNode,
  type TypeNode,
  type ValueNode,
  type VariableDefinitionNode,
} from './language/index';
import { foldLists } from './language/lists';
import { hasPreparedList } from './schema/types';
import { shimInputPlan } from './schema/scalar-hooks';
import {
  completedDefault,
  DefaultObject,
  type DefaultObjects,
  inputLiteral,
  LegacyInput,
  projectedDefault,
  readDefault,
  stableDefault,
  stillStable,
} from './schema/values';
import { nativeVariableDefinitions } from './language/conversion';
import {
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLScalarType,
  GraphQLSchema,
  getNamedType,
  isInputType,
  toNativeSchema,
  type GraphQLArgument,
  type GraphQLDirective,
  type GraphQLField,
  type GraphQLInputType,
  type GraphQLNullableInputType,
  type GraphQLNamedInputType,
  type GraphQLNamedType,
  type GraphQLType,
} from './schema/index';

type ObjMap = Readonly<Record<string, unknown>>;

interface VariableSignature {
  readonly name: string;
  readonly type: GraphQLInputType;
  readonly default: { readonly literal: ConstValueNode } | undefined;
}

/** Variable definitions, original inputs and coerced values. */
export interface VariableValues {
  readonly sources: Readonly<
    Record<string, { readonly signature: VariableSignature; readonly value?: unknown }>
  >;
  readonly coerced: ObjMap;
}

function own(values: ObjMap | null | undefined, name: string): unknown {
  return values && Object.hasOwn(values, name) ? values[name] : undefined;
}

export { valueFromASTUntyped } from './schema/untyped';

/** Resolves a type reference against a schema, including list and non-null wrappers. */
export function typeFromAST(schema: GraphQLSchema, node: TypeNode): GraphQLType | undefined {
  let wrappers: TypeNode['kind'][] | undefined;
  while (node.kind !== 'NamedType') {
    (wrappers ??= []).push(node.kind);
    node = node.type;
  }

  let type: GraphQLType | undefined = schema.getType(node.name.value);
  if (!type) return;
  while (wrappers?.length) {
    if (wrappers.pop() === 'ListType') type = new GraphQLList(type);
    else if (type instanceof GraphQLNonNull) return;
    else type = new GraphQLNonNull(type);
  }

  return type;
}

/** Coerces a value node to an input type using the supplied variables. */
export function valueFromAST(
  node: ValueNode | null | undefined,
  type: GraphQLInputType,
  variables?: ObjMap | null,
): unknown {
  return inputFromAST(node, type, variables, false);
}

function inputFromAST(
  node: ValueNode | null | undefined,
  type: GraphQLInputType,
  variables: ObjMap | null | undefined,
  argument: boolean,
): unknown {
  if (!node) return undefined;

  const required = type instanceof GraphQLNonNull;
  const nullable = required ? type.ofType : type;
  let result: unknown;
  if (!(nullable instanceof GraphQLList)) {
    if (node.kind === 'Variable') result = own(variables, node.name.value);
    else if (node.kind === 'NullValue') result = null;
    else result = namedValue(node, nullable, variables, argument);
  } else {
    result = foldLists<ValueNode, GraphQLInputType, unknown>(
      node,
      nullable,
      (node, type, inList) => {
        const required = type instanceof GraphQLNonNull;
        const nullable = required ? type.ofType : type;
        let value: unknown;
        if (node.kind === 'Variable') {
          value = own(variables, node.name.value);
          if (value === undefined && inList && !required) value = null;
        } else if (node.kind === 'NullValue') value = null;
        else if (nullable instanceof GraphQLList) {
          return {
            items: node.kind === 'ListValue' ? node.values : [node],
            context: nullable.ofType,
          };
        } else value = namedValue(node, nullable, variables, argument);
        if (value === undefined || (required && value === null)) return;
        return { value };
      },
      items => items,
    );
  }
  return required && result === null ? undefined : result;
}

function namedValue(
  node: ValueNode,
  type: GraphQLNamedInputType,
  variables: ObjMap | null | undefined,
  argument: boolean,
): unknown {
  if (type instanceof GraphQLInputObjectType) {
    if (node.kind !== 'ObjectValue') return undefined;

    const supplied = new Map(node.fields.map(field => [field.name.value, field.value]));
    const value = createValueMap();
    for (const field of Object.values(type.getFields())) {
      const entry = supplied.get(field.name);
      const missing =
        !entry || (entry.kind === 'Variable' && own(variables, entry.name.value) === undefined);
      if (missing) {
        const fallback = argument ? readDefault(field) : field.defaultValue;
        if (fallback !== undefined) value[field.name] = fallback;
        else if (field.type instanceof GraphQLNonNull) return undefined;
      } else {
        const item = inputFromAST(entry, field.type, variables, argument);
        if (item === undefined) return undefined;
        value[field.name] = item;
      }
    }

    if (type.isOneOf) {
      const keys = Object.keys(value);
      if (keys.length !== 1 || value[keys[0]] == null) return undefined;
    }
    return value;
  }
  if (type instanceof GraphQLEnumType) {
    return node.kind === 'EnumValue' ? type.getValue(node.value)?.value : undefined;
  }
  try {
    return type.parseLiteral(node, variables ?? undefined);
  } catch {
    return undefined;
  }
}

type Projection = {
  readonly parent?: Projection;
  readonly seen: Map<object, object>;
  index: number;
  item?: unknown;
} & (
  | {
      readonly keys: readonly string[];
      readonly type: GraphQLInputObjectType;
      readonly fields: ReturnType<GraphQLInputObjectType['getFields']>;
      readonly shape?: DefaultObject;
      readonly input: ObjMap;
      copy?: Record<string, unknown>;
    }
  | {
      readonly keys?: undefined;
      readonly type: GraphQLList<GraphQLInputType>;
      readonly input: readonly unknown[];
      copy?: unknown[];
    }
);

// @ref LLP 0011#variable-and-argument-adaptation
class InvalidOneOfMember extends GraphQLError {}

function project(
  type: GraphQLInputObjectType,
  input: ObjMap,
  previous: Record<string, unknown> | undefined,
  key: string,
  value: unknown,
) {
  if (value == null && type.isOneOf) {
    throw new InvalidOneOfMember(
      'Expected a non-null value for OneOf field "' + type.name + '.' + key + '".',
    );
  }
  const copy: Record<string, unknown> = previous ?? Object.assign(createValueMap(), input);
  copy[key] = value;
  return copy;
}

const identityProbeLimit = 16;

export function argumentNamedType(argument: GraphQLArgument): unknown {
  let type: unknown = Object.getOwnPropertyDescriptor(argument, 'type')?.value;
  let remaining = identityProbeLimit;
  while (type instanceof GraphQLNonNull || type instanceof GraphQLList) {
    if (remaining === 0) return;
    remaining--;
    type = Object.getOwnPropertyDescriptor(type, 'ofType')?.value;
  }
  return type;
}

export interface InputIdentity {
  type?: GraphQLInputType;
  input?: object;
  result?: ReturnType<typeof stableDefault>;
}

function stableInputField(
  type: GraphQLInputObjectType,
  fields: ReturnType<GraphQLInputObjectType['getFields']>,
  key: string,
  field: GraphQLArgument,
  named: GraphQLNamedType,
): boolean {
  try {
    return (
      Object.getPrototypeOf(type) === GraphQLInputObjectType.prototype &&
      !Object.hasOwn(type, 'getFields') &&
      Object.getOwnPropertyDescriptor(fields, key)?.value === field &&
      argumentNamedType(field) === named
    );
  } catch {
    return false;
  }
}

interface ProjectionState {
  probesLeft: number;
  readonly root: object;
  readonly rootType: GraphQLInputType;
  first?: object;
  firstType?: GraphQLInputType;
  result?: object;
  projections?: Map<GraphQLInputType, Map<object, object>>;
  objects?: DefaultObjects;
}

function projections(state: ProjectionState, type: GraphQLInputType) {
  const byType = (state.projections ??= new Map<GraphQLInputType, Map<object, object>>());
  let seen = byType.get(type);
  if (!seen) {
    seen = new Map<object, object>();
    if (type === state.rootType) seen.set(state.root, state.root);
    if (type === state.firstType) seen.set(state.first!, state.result ?? state.first!);
    byType.set(type, seen);
  }
  return seen;
}

const directProjectionDepth = 16;

export function adaptInput(
  type: GraphQLInputType,
  value: unknown,
  identity?: InputIdentity,
  depth = 0,
  state?: ProjectionState,
): unknown {
  if (value == null) return value;
  if (type instanceof GraphQLNonNull) type = type.ofType;
  if (type instanceof GraphQLEnumType) {
    return value instanceof LegacyInput ? value.value : type.getValue(String(value))?.value;
  }
  if (typeof value !== 'object' || type instanceof GraphQLScalarType) return value;
  if (identity && identity.input === value && identity.type === type) {
    if (!identity.result) return value;
    if (stillStable(identity.result)) return identity.result.value;
    identity.input = undefined;
    identity.result = undefined;
  }
  if (value instanceof LegacyInput) return value.value;

  const literal = completedDefault(value);
  if (literal) {
    const cached = stableDefault(literal, type);
    if (cached) {
      if (identity && !identity.input) {
        identity.type = type;
        identity.input = value;
        identity.result = cached;
      }
      return cached.value;
    }
  }
  if (!state) {
    if (type instanceof GraphQLList && getNamedType(type) instanceof GraphQLScalarType) {
      return projectedDefault(type, literal, value);
    }
    let probesLeft = 0;
    if (identity && !identity.type && type instanceof GraphQLInputObjectType) {
      identity.type = type;
      probesLeft = identityProbeLimit;
    }
    state = { root: value, rootType: type, probesLeft };
  }
  if (literal) state.objects ??= new Map();
  if (depth === directProjectionDepth) {
    state.probesLeft = 0;
    return projectIterative(type, value, state);
  }
  // NOTE(@kitten): Keep the first nested container inline until a second needs the traversal map.
  if (depth && value === state.root && type === state.rootType) return value;
  if (depth && !state.first) {
    state.first = value;
    state.firstType = type;
  } else if (depth) {
    const projected = projections(state, type);
    const seen = projected.get(value);
    if (seen) return seen;
    projected.set(value, value);
  }
  let result: object = value;
  if (type instanceof GraphQLInputObjectType) {
    const input = value as ObjMap;
    const fields = type.getFields();
    const shape = state.objects && new DefaultObject(fields);
    let copy: Record<string, unknown> | undefined;
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;

      const field = fields[key];
      if (!field) {
        state.probesLeft = 0;
        continue;
      }
      const inner = field.type;
      shape?.record(key, field, inner);
      const named = getNamedType(inner);
      if (state.probesLeft) {
        state.probesLeft =
          named &&
          !(named instanceof GraphQLEnumType) &&
          stableInputField(type, fields, key, field, named)
            ? state.probesLeft - 1
            : 0;
      }
      if (named instanceof GraphQLScalarType && !hasPreparedList(field)) continue;

      const item = input[key];
      const next = adaptInput(inner, item, undefined, depth + 1, state);
      if (item !== next) copy = project(type, input, copy, key, next);
    }

    result = copy ?? input;
    if (shape) state.objects!.set(result, shape);
  } else if (type instanceof GraphQLList && Array.isArray(value)) {
    const inner = type.ofType;
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next = adaptInput(inner, item, undefined, depth + 1, state);
      if (copy || item !== next) (copy ??= value.slice(0, i)).push(next);
    }
    result = copy ?? value;
  }
  if (result !== value) finishInput(result);
  if (literal) result = projectedDefault(type, literal, result, state.objects);
  if (identity && state.probesLeft && result === value) identity.input = value;
  if (depth && result !== value) {
    if (state.projections) projections(state, type).set(value, result);
    else state.result = result;
  }
  return result;
}

function projectIterative(type: GraphQLInputType, value: unknown, state: ProjectionState): unknown {
  let parent: Projection | undefined;
  for (;;) {
    if (type instanceof GraphQLNonNull) type = type.ofType;
    if (value instanceof LegacyInput) value = value.value;
    else if (value != null && type instanceof GraphQLEnumType) {
      value = type.getValue(String(value))?.value;
    } else if (value && typeof value === 'object' && !(type instanceof GraphQLScalarType)) {
      const projected = projections(state, type);
      const seen = projected.get(value);
      if (seen) value = seen;
      else {
        projected.set(value, value);
        if (!state.objects && completedDefault(value)) state.objects = new Map();
        if (type instanceof GraphQLInputObjectType) {
          const fields = type.getFields();
          parent = {
            parent,
            seen: projected,
            type,
            fields,
            shape: state.objects && new DefaultObject(fields),
            input: value as ObjMap,
            keys: Object.keys(value),
            index: -1,
            item: undefined,
            copy: undefined,
          };
        } else if (type instanceof GraphQLList && Array.isArray(value)) {
          parent = {
            parent,
            seen: projected,
            type,
            input: value,
            keys: undefined,
            index: -1,
            item: undefined,
            copy: undefined,
          };
        }
      }
    }
    while (parent) {
      if (parent.keys) {
        if (parent.index >= 0 && parent.item !== value) {
          parent.copy = project(
            parent.type,
            parent.input,
            parent.copy,
            parent.keys[parent.index],
            value,
          );
        }
        while (++parent.index < parent.keys.length) {
          const key = parent.keys[parent.index];
          const field = parent.fields[key];
          if (!field) continue;

          const inner = field.type;
          parent.shape?.record(key, field, inner);
          if (getNamedType(inner) instanceof GraphQLScalarType && !hasPreparedList(field)) continue;
          type = inner;
          value = parent.item = parent.input[key];
          break;
        }
        if (parent.index < parent.keys.length) break;
      } else {
        if (parent.index >= 0 && (parent.copy || parent.item !== value)) {
          (parent.copy ??= parent.input.slice(0, parent.index)).push(value);
        }
        if (++parent.index < parent.input.length) {
          type = parent.type.ofType;
          value = parent.item = parent.input[parent.index];
          break;
        }
      }
      const output = parent.copy ? finishInput(parent.copy) : parent.input;
      if (parent.keys && parent.shape) state.objects!.set(output, parent.shape);
      const result = projectedDefault(
        parent.type,
        completedDefault(parent.input),
        output,
        state.objects,
      );
      if (result !== parent.input) parent.seen.set(parent.input, result);
      value = result;
      parent = parent.parent;
    }
    if (!parent) return value;
  }
}

// @ref LLP 0011#variable-and-argument-adaptation
export function variableMetadata(
  schema: GraphQLSchema,
  nodes: readonly VariableDefinitionNode[],
  inputs: ObjMap | null | undefined,
  definitions: readonly NativeVariable[],
  coerced: Record<string, unknown>,
  values: ObjMap = coerced,
): VariableValues {
  const stableTypes = schema.getType === GraphQLSchema.prototype.getType;
  const sources = createValueMap() as Record<string, VariableValues['sources'][string]>;
  let lastName: string | undefined;
  let lastType: GraphQLNamedType | undefined;
  let wrappers: TypeRef['kind'][] | undefined;
  let projection: string | true | undefined;
  for (let index = 0; index < definitions.length; index++) {
    const entry = definitions[index];
    const name = entry.name;
    const required = entry.type.kind === NativeKind.NonNullType;
    let ref: TypeRef = required ? entry.type.type : entry.type;
    let depth = 0;
    while (ref.kind !== NativeKind.NamedType) {
      (wrappers ??= [])[depth++] = ref.kind;
      ref = ref.type;
    }

    if (!stableTypes || ref.name !== lastName) {
      lastName = ref.name;
      lastType = schema.getType(lastName);
    }
    if (!(lastType instanceof GraphQLScalarType)) {
      if (!isInputType(lastType)) {
        delete coerced[name];
        continue;
      }
      projection = projection === undefined ? name : true;
    }
    let type: GraphQLInputType = lastType;
    while (depth) {
      if (wrappers![--depth] === NativeKind.ListType) type = new GraphQLList(type);
      else if (!(type instanceof GraphQLNonNull)) type = new GraphQLNonNull(type);
    }

    if (required) type = new GraphQLNonNull(type as GraphQLNullableInputType);
    const literal = entry.defaultValue === null ? undefined : nodes[index].defaultValue;
    const signature = { name, type, default: literal && { literal } };
    sources[name] =
      inputs && Object.hasOwn(inputs, name) ? { signature, value: inputs[name] } : { signature };
    if (coerced !== values && values[name] !== undefined) coerced[name] = values[name];
  }

  if (typeof projection === 'string') {
    const value = coerced[projection];
    if (value != null) coerced[projection] = adaptInput(sources[projection].signature.type, value);
  } else if (projection) {
    for (const name in sources) {
      const value = coerced[name];
      if (value != null) coerced[name] = adaptInput(sources[name].signature.type, value);
    }
  }
  return { sources, coerced: finishInput(coerced) };
}

type VariableResult =
  | { readonly variableValues: VariableValues; readonly errors?: never }
  | { readonly variableValues?: never; readonly errors: readonly GraphQLError[] };

/** Coerces request variables against their definitions and returns values or errors. */
export function getVariableValues(
  schema: GraphQLSchema,
  nodes: readonly VariableDefinitionNode[],
  inputs: ObjMap | null | undefined,
  options?: { maxErrors?: number; hideSuggestions?: boolean },
): VariableResult {
  if (!nodes.length) {
    return {
      variableValues: {
        sources: createValueMap() as VariableValues['sources'],
        coerced: finishInput(createValueMap()),
      },
    };
  }
  if (inputs == null) {
    const errors: GraphQLError[] = [];
    for (const { variable, type } of nodes) {
      let named = type;
      while (named.kind !== 'NamedType') named = named.type;
      if (isInputType(schema.getType(named.name.value))) {
        const cause = new TypeError('Cannot convert undefined or null to object');
        errors.push(new GraphQLError(cause.message, { cause }));
        break;
      }
      if (errors.length >= (options?.maxErrors ?? Infinity)) {
        errors.push(
          new GraphQLError(
            'Too many errors processing variables, error limit reached. Execution aborted.',
          ),
        );
        break;
      }
      errors.push(
        new GraphQLError(
          'Variable "$' +
            variable.name.value +
            '" expected value of type "' +
            print(type) +
            '" which cannot be used as an input type.',
          { nodes: type },
        ),
      );
    }
    return { errors };
  }
  const definitions =
    nativeVariableDefinitions(nodes) ?? nodes.map(node => toNativeNode(node) as NativeVariable);
  const native = toNativeSchema(schema);
  const result = coerceVariables(native, definitions, inputs, shimInputPlan(schema));
  if (!result.ok) return { errors: [fromErrorRecord(result.error)] };
  try {
    return { variableValues: variableMetadata(schema, nodes, inputs, definitions, result.value) };
  } catch (error) {
    if (error instanceof InvalidOneOfMember) return { errors: [error] };
    throw error;
  }
}

/** Resolves field or directive arguments using variables and schema defaults. */
export function getArgumentValues(
  definition: GraphQLField<any, any> | GraphQLDirective,
  node: FieldNode | DirectiveNode,
  variableValues?: VariableValues | ObjMap | null,
  _fragmentVariables?: unknown,
  _hideSuggestions?: boolean,
): Record<string, unknown> {
  const variables =
    variableValues && 'sources' in variableValues && 'coerced' in variableValues
      ? (variableValues.coerced as ObjMap)
      : variableValues;
  const arguments_ = node.arguments;
  const single = arguments_?.length === 1 ? arguments_[0] : undefined;
  const singleName = single?.name.value;
  const singleValue = single?.value;
  const supplied =
    arguments_ && arguments_.length > 1
      ? new Map(arguments_.map(arg => [arg.name.value, arg.value]))
      : undefined;
  const args = Object.create(null) as Record<string, unknown>;
  for (const argument of definition.args) {
    const value = singleName === argument.name ? singleValue : supplied?.get(argument.name);
    const missing =
      value === undefined ||
      (value.kind === 'Variable' && own(variables, value.name.value) === undefined);
    if (missing) {
      const fallback = readDefault(argument);
      if (fallback !== undefined) args[argument.name] = fallback;
      else if (argument.type instanceof GraphQLNonNull) {
        throw new GraphQLError('Argument "' + argument.name + '" is required.');
      }
    } else {
      const item = inputFromAST(value, argument.type, variables, true);
      if (item === undefined) {
        throw new GraphQLError('Invalid value for argument "' + argument.name + '".');
      }
      args[argument.name] = item;
    }
  }

  return args;
}

/** Returns coerced arguments for the first matching directive, if present. */
export function getDirectiveValues(
  definition: GraphQLDirective,
  node: { readonly directives?: readonly DirectiveNode[] },
  variableValues?: VariableValues | ObjMap | null,
): Record<string, unknown> | undefined {
  const directive = node.directives?.find(item => item.name.value === definition.name);
  return directive ? getArgumentValues(definition, directive, variableValues) : undefined;
}

/** Returns a literal node or `null` if the input has no literal representation. */
export function astFromValue(value: unknown, type: GraphQLInputType): ValueNode | null {
  if (value === undefined) return null;

  const required = type instanceof GraphQLNonNull;
  if (value === null) return required ? null : { kind: 'NullValue' };

  const nullable = required ? type.ofType : type;
  if (!(nullable instanceof GraphQLList)) return namedAST(value, nullable) ?? null;
  return (
    inputLiteral<ValueNode | null>(
      value,
      nullable,
      () => ({ kind: 'NullValue' }),
      null,
      namedAST,
      values => (values.every(item => item !== null) ? { kind: 'ListValue', values } : null),
    ) ?? null
  );
}

function namedAST(value: unknown, type: GraphQLNamedInputType): ValueNode | undefined {
  if (type instanceof GraphQLInputObjectType) {
    if (typeof value !== 'object') return;
    const fields = [];
    for (const field of Object.values(type.getFields())) {
      const item = astFromValue(own(value as ObjMap, field.name), field.type);
      if (item) {
        fields.push({
          kind: 'ObjectField' as const,
          name: { kind: 'Name' as const, value: field.name },
          value: item,
        });
      }
    }
    return { kind: 'ObjectValue', fields };
  }
  if (type instanceof GraphQLEnumType) return { kind: 'EnumValue', value: type.serialize(value) };

  const scalar = type.serialize(value);
  if (typeof scalar === 'boolean') return { kind: 'BooleanValue', value: scalar };
  if (typeof scalar === 'string') {
    if (type.name === 'ID' && /^-?(?:0|[1-9][0-9]*)$/.test(scalar)) {
      return { kind: 'IntValue', value: scalar };
    }
    return { kind: 'StringValue', value: scalar };
  }
  if (typeof scalar === 'number' && Number.isFinite(scalar)) {
    return { kind: Number.isInteger(scalar) ? 'IntValue' : 'FloatValue', value: String(scalar) };
  }
}
