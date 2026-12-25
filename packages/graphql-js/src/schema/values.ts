import { finishInput, InternalDefault } from '@gqqql/values/internal';
import { projectedScalar } from '@gqqql/printer/internal';
import { nullValue } from '@gqqql/ast/internal';
import { Kind, type ConstValue, type InputValueDefinition, type Value } from '@gqqql/ast';
import { fromNativeNode, toNativeNode, type ConstValueNode } from '../language/index';
import { GraphQLError } from '../error';
import { foldLists, type Branch } from '../language/lists';
import type { GraphQLSchema } from './schema';
import { specifiedScalars } from './builtins';
import { listItems, untypedLiteral } from './untyped';
import {
  argumentCoordinate,
  clearedFallback,
  getNamedType,
  isScalarType,
  defaultSlot,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isRequiredInputField,
  type DefaultSlot,
  type ListPosition,
  type GraphQLArgument,
  type GraphQLDefaultInput,
  type GraphQLLeafType,
  type GraphQLScalarType,
  type GraphQLInputType,
  type GraphQLInputFieldMap,
  GraphQLInputObjectType,
  type GraphQLNamedInputType,
} from './types';

export function inputLiteral<T>(
  value: unknown,
  type: GraphQLInputType,
  nullNode: () => T,
  invalid: T | undefined,
  named: (value: NonNullable<unknown>, type: GraphQLNamedInputType) => T | undefined,
  list: (items: T[]) => T,
  mode: 'ast' | 'external' | 'legacy' = 'ast',
  object?: (
    input: NonNullable<unknown>,
    type: GraphQLInputObjectType,
  ) => Branch<unknown, GraphQLInputType, T> | undefined,
  slot?: DefaultSlot,
): T | undefined {
  const external = mode === 'external';
  const positions: ListPosition[] | undefined = slot ? [] : undefined;
  return foldLists<unknown, GraphQLInputType, T>(
    value,
    type,
    (input, type, _, stack) => {
      if (input == null) {
        if ((input === null || external) && !isNonNullType(type)) {
          return { value: nullNode() };
        }
        if (external) throw new TypeError('Invalid default value');
        return invalid === undefined ? undefined : { value: invalid };
      }
      // NOTE(@kitten): A shared iterable can yield different items at each position.
      let position: ListPosition | undefined;
      if (slot && positions && typeof input === 'object') {
        const parent = stack[stack.length - 1];
        if (parent) {
          const key = parent.step.keys?.[parent.output.length] ?? parent.output.length;
          const children = (positions[stack.length - 1].children ??= new Map());
          position = children.get(key);
          if (!position) children.set(key, (position = {}));
        } else position = slot.lists ??= {};
        positions[stack.length] = position;
      }
      while (isNonNullType(type) || isListType(type)) {
        if (isListType(type) && typeof input === 'object') {
          const items = position ? readList(position, input) : listItems(input, external);
          if (items) {
            if (mode !== 'legacy') return { items, context: type.ofType };
            const printable: unknown[] = [];
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              if (item !== undefined) printable.push(item);
            }
            return { items: printable, context: type.ofType };
          }
        }
        type = type.ofType;
      }

      if (object && isInputObjectType(type)) return object(input, type);

      const value = named(input, type) ?? invalid;
      return value === undefined ? undefined : { value };
    },
    list,
  );
}

function readList(position: ListPosition, input: object) {
  const reads = (position.reads ??= new WeakMap());
  let read = reads.get(input);
  if (!read) {
    try {
      read = { items: listItems(input, true) };
    } catch (error) {
      read = { error };
    }
    reads.set(input, read);
  }
  if ('error' in read) throw read.error;
  return read.items;
}

interface ScalarPrinter {
  name: string;
  value: NonNullable<unknown>;
  external: boolean;
  fallback?: ConstValue;
}

interface ScalarDefault {
  printer?: ScalarPrinter;
  literal: ConstValue;
  external?: unknown;
  internal?: unknown;
  source?: ConstValueNode;
  results?: WeakMap<GraphQLScalarType, unknown>;
}

const scalarDefaults = new WeakMap<Value, ScalarDefault>();

export class LegacyInput {
  constructor(readonly value: unknown) {}
}

export class RejectedDefault extends InternalDefault {
  constructor(
    message: string,
    readonly lists: DefaultSlot['lists'],
  ) {
    super(undefined, message);
  }
}

const internalDefaults = new WeakMap<ConstValue, InternalDefault>();

export function prepareInputDefault(definition: InputValueDefinition, literal: ConstValue) {
  return internalDefaults.get(literal) ?? runtimeDefault(definition, literal);
}

export function internalDefault(literal: ConstValue) {
  return internalDefaults.get(literal);
}

// @ref LLP 0011#variable-and-argument-adaptation
interface CompositeResult {
  value: object;
  dependencies: unknown[];
  stable?: readonly GraphQLInputObjectType[];
}

const compositeDefaults = new WeakMap<ConstValue, WeakMap<GraphQLInputType, CompositeResult>>();
const completedDefaults = new WeakMap<object, ConstValue>();

export function needsDefaultPlan(literal: ConstValue) {
  return internalDefaults.has(literal) || compositeDefaults.has(literal);
}

export function completeInputDefault(literal: ConstValue, value: object, prepared: ConstValue) {
  const occurrence = compositeDefaults.has(literal) ? literal : prepared;
  if (compositeDefaults.has(occurrence)) completedDefaults.set(value, occurrence);
}

export function completedDefault(input: object) {
  return completedDefaults.get(input);
}

export function stableDefault(literal: ConstValue, type: GraphQLInputType) {
  const previous = compositeDefaults.get(literal)?.get(type);
  return previous && stillStable(previous) ? previous : undefined;
}

export function stillStable(previous: CompositeResult) {
  if (!previous.stable) return false;
  for (const type of previous.stable) {
    if (!ordinaryLookup(type)) {
      previous.stable = undefined;
      return false;
    }
  }
  return true;
}

// NOTE(@kitten): Use only the fields observed by this coercion or projection.
export class DefaultObject {
  readonly types: Record<string, GraphQLInputType> = Object.create(null);
  stable = true;

  constructor(readonly fields: GraphQLInputFieldMap) {}

  record(name: string, field: GraphQLArgument, inner: GraphQLInputType) {
    this.types[name] = inner;
    if (this.stable && (!ownValue(this.fields, name, field) || !ownValue(field, 'type', inner))) {
      this.stable = false;
    }
  }
}

export type DefaultObjects = Map<object, DefaultObject>;

export function projectedDefault(
  type: GraphQLInputType,
  literal: ConstValue | undefined,
  value: object,
  objects?: DefaultObjects,
) {
  return literal ? reuseComposite(literal, type, value, objects, true) : value;
}

function reuseComposite<T>(
  literal: ConstValue,
  type: GraphQLInputType,
  value: T,
  objects?: DefaultObjects,
  native = false,
): T {
  const shared = compositeDefaults.get(literal);
  if (!shared || !value || typeof value !== 'object') return value;
  if (isNonNullType(type)) type = type.ofType;
  if (isScalarType(type)) return value;

  const previous = shared.get(type);
  if (previous?.value === value) return value;

  const { dependencies, stable } = defaultDependencies(literal, type, value, objects);
  if (
    previous &&
    dependencies.length === previous.dependencies.length &&
    dependencies.every((item, i) => Object.is(item, previous.dependencies[i]))
  ) {
    if (native) previous.stable = stable;
    return previous.value as T;
  }

  const result = native ? publicDefault(literal, type, value, objects) : value;
  shared.set(type, { value: result, dependencies, stable: native ? stable : undefined });
  return result as T;
}

// NOTE(@kitten): Repeated parents can project the same native input again.
function publicDefault(
  literal: ConstValue,
  type: GraphQLInputType,
  value: object,
  objects?: DefaultObjects,
) {
  return foldLists<{ node: ConstValue; data: unknown }, GraphQLInputType, unknown>(
    { node: literal, data: value },
    type,
    ({ node, data }, current) => {
      if (isNonNullType(current)) current = current.ofType;
      if (isListType(current) && Array.isArray(data)) {
        return {
          items: data.map((item, i) => ({
            node: node.kind === Kind.List ? node.items[i] : node,
            data: item,
          })),
          context: current.ofType,
        };
      }
      if (isInputObjectType(current) && node.kind === Kind.Object && data) {
        const record = data as Record<string, unknown>;
        const { types } = objects!.get(record)!;
        return {
          items: node.fields.map(field => ({ node: field.value, data: record[field.name] })),
          context: current,
          contexts: node.fields.map(field => types[field.name]),
          finish(items) {
            const result = Object.assign(Object.create(null), record);
            for (let i = 0; i < items.length; i++) result[node.fields[i].name] = items[i];
            return finishInput(result);
          },
        };
      }
      return { value: data };
    },
    items => finishInput(items),
  ) as object;
}

// NOTE(@kitten): Read the fresh result only. A helper may already have exposed the previous one.
function defaultDependencies(
  literal: ConstValue,
  type: GraphQLInputType,
  value: object,
  objects?: DefaultObjects,
) {
  let stable = true;
  let lookups: Set<GraphQLInputObjectType> | undefined;
  const result: unknown[] = [];
  const pending: [GraphQLInputType, ConstValue, unknown][] = [[type, literal, value]];
  while (pending.length) {
    let [current, node, data] = pending.pop()!;
    if (isNonNullType(current)) {
      const inner = current.ofType;
      if (stable && !ownValue(current, 'ofType', inner)) stable = false;
      current = inner;
    }
    if (isEnumType(current)) result.push(data);
    else if (isListType(current) && Array.isArray(data)) {
      const inner = current.ofType;
      if (stable && !ownValue(current, 'ofType', inner)) stable = false;
      if (isScalarType(inner)) continue;
      for (let i = 0; i < data.length; i++) {
        pending.push([inner, node.kind === Kind.List ? node.items[i] : node, data[i]]);
      }
    } else if (isInputObjectType(current) && node.kind === Kind.Object && data) {
      const record = data as Record<string, unknown>;
      const shape = objects!.get(record)!;
      if (stable && (!shape.stable || !ordinaryFields(current, shape.fields, node.fields.length))) {
        stable = false;
      }
      for (const entry of node.fields) {
        pending.push([shape.types[entry.name], entry.value, record[entry.name]]);
      }

      if (stable) {
        (lookups ??= new Set()).add(current);
        continue;
      }

      const supplied = new Set(node.fields.map(entry => entry.name));
      for (const name in record) {
        if (Object.hasOwn(record, name) && !supplied.has(name)) {
          result.push(node, name, record[name]);
        }
      }
    }
  }

  return {
    dependencies: result,
    stable: stable && result.length === 0 ? (lookups ? [...lookups] : []) : undefined,
  };
}

function ownValue(object: object, key: string, value: unknown) {
  try {
    return Object.getOwnPropertyDescriptor(object, key)?.value === value;
  } catch {
    return false;
  }
}

function ordinaryLookup(type: GraphQLInputObjectType) {
  try {
    return (
      Object.getPrototypeOf(type) === GraphQLInputObjectType.prototype &&
      !Object.hasOwn(type, 'getFields')
    );
  } catch {
    return false;
  }
}

function ordinaryFields(type: GraphQLInputObjectType, fields: object, count: number) {
  try {
    return ordinaryLookup(type) && Object.keys(fields).length === count;
  } catch {
    return false;
  }
}

const occurrenceDefaults = new WeakMap<InputValueDefinition, ConstValue>();

// @ref LLP 0011#variable-and-argument-adaptation
export function runtimeDefault(definition: InputValueDefinition, literal: ConstValue): ConstValue {
  const type = definition.type.kind === Kind.NonNullType ? definition.type.type : definition.type;
  const composite = type.kind === Kind.ListType || literal.kind === Kind.Object;
  if (!composite && literal.kind !== Kind.Boolean && literal.kind !== Kind.List) return literal;

  const existing = occurrenceDefaults.get(definition);
  if (existing) return existing;

  let result = mapDefault(literal);
  if (
    composite &&
    literal.kind !== Kind.Null &&
    !compositeDefaults.has(literal) &&
    !scalarDefaults.has(literal)
  ) {
    // NOTE(@kitten): SDL definitions can borrow the same literal, including singleton lists.
    if (result === literal) result = { ...literal };
    compositeDefaults.set(result, new WeakMap());
  }
  occurrenceDefaults.set(definition, result);
  return result;
}

const printableDefaults = new WeakSet<ConstValue>();

export function hasScalarPrinter(literal: ConstValue) {
  return literal.kind === Kind.String
    ? !!scalarDefaults.get(literal)?.printer
    : printableDefaults.has(literal);
}

// @ref LLP 0011#variable-and-argument-adaptation
export function copyPrinters(literal: ConstValue, owner: GraphQLSchema) {
  const result = mapDefault(literal, owner);
  if (result.kind !== Kind.String) printableDefaults.add(result);
  if (compositeDefaults.has(literal)) compositeDefaults.set(result, new WeakMap());
  const internal = internalDefaults.get(literal);
  if (internal) internalDefaults.set(result, internal);
  return result;
}

function mapDefault(literal: ConstValue, owner?: GraphQLSchema) {
  return foldLists<ConstValue, undefined, ConstValue>(
    literal,
    undefined,
    node => {
      const slot = scalarDefaults.get(node);
      if (slot) {
        const value = owner && slot.printer ? scalarLiteral(owner, slot.printer) : node;
        return { value };
      }
      if (node.kind === Kind.List) return { items: node.items, context: undefined };
      if (node.kind === Kind.Object) {
        return { items: node.fields.map(field => field.value), context: undefined };
      }
      if (owner || node.kind !== Kind.Boolean) return { value: node };

      const value = { ...node };
      scalarDefaults.set(value, { literal: value });
      return { value };
    },
    (items, node) => {
      if (node.kind === Kind.List) {
        return items.every((item, i) => item === node.items[i]) ? node : { ...node, items };
      }
      if (node.kind !== Kind.Object || items.every((item, i) => item === node.fields[i].value)) {
        return node;
      }
      return { ...node, fields: node.fields.map((field, i) => ({ ...field, value: items[i] })) };
    },
  )!;
}

export function scalarDefault(literal: Value) {
  return scalarDefaults.get(literal);
}

export function literalDefault(literal: ConstValue): ScalarDefault {
  let slot = scalarDefaults.get(literal);
  if (!slot) {
    slot = { literal };
    if (literal.kind !== Kind.Boolean && literal.kind !== Kind.Null) {
      scalarDefaults.set(literal, slot);
    }
  }
  return slot;
}

export function coerceScalarDefault(slot: ScalarDefault, type: GraphQLScalarType): unknown {
  if (slot.internal !== undefined) return slot.internal;
  const value =
    slot.external !== undefined
      ? type.coerceInputValue(slot.external)
      : readScalarLiteral(type, slot.literal, slot.source);
  if (value === undefined) throw new TypeError('Invalid default value for ' + type.name);
  return value;
}

export function readScalarDefault(slot: ScalarDefault, type: GraphQLScalarType): unknown {
  const cached = slot.results?.get(type);
  if (cached !== undefined) return cached;

  const value = coerceScalarDefault(slot, type);
  (slot.results ??= new WeakMap()).set(type, value);
  return value;
}

function scalarLiteral(
  owner: GraphQLScalarType | GraphQLSchema,
  printer: ScalarPrinter,
): ConstValue {
  const { value, external, name } = printer;
  const literal = projectedScalar(Kind.String, () => {
    const type = 'getType' in owner ? (owner.getType(name) as GraphQLScalarType) : owner;
    let printed: ConstValue | undefined;
    if (external && type.valueToLiteral) {
      const node = type.valueToLiteral(value);
      printed = node && prepareLiteral(undefined, node);
    } else if (external) {
      printed = printer.fallback ??= untypedLiteral(value, true);
    } else {
      printed = untypedLiteral(type.coerceOutputValue(value));
    }
    if (!printed) throw new TypeError('Invalid default value');
    return printed;
  });
  scalarDefaults.set(
    literal,
    external ? { literal, printer, external: value } : { literal, printer, internal: value },
  );
  return literal;
}

type PreparedFields = Map<ConstValue, GraphQLInputFieldMap>;

function prepareLiteral(
  type: GraphQLInputType | undefined,
  literal: ConstValueNode,
  prepared?: PreparedFields,
): ConstValue {
  let active: Set<ConstValueNode> | undefined;
  return foldLists<ConstValueNode, GraphQLInputType | undefined, ConstValue>(
    literal,
    type,
    (node, type) => {
      if (node.kind === 'NullValue') return { value: nullValue };
      while (type && (isNonNullType(type) || isListType(type))) {
        if (isListType(type) && node.kind === 'ListValue') {
          return { items: node.values, context: type.ofType };
        }
        type = type.ofType;
      }

      const scalar = type && isScalarType(type) && !specifiedScalars.has(type.name);
      if (node.kind === 'ObjectValue' || node.kind === 'ListValue') {
        const fields = type && isInputObjectType(type) ? type.getFields() : undefined;
        if (active?.has(node)) throw new TypeError('Input defaults form a cycle.');
        (active ??= new Set()).add(node);
        return {
          items: node.kind === 'ObjectValue' ? node.fields.map(field => field.value) : node.values,
          context: undefined,
          contexts:
            node.kind === 'ObjectValue' && fields
              ? node.fields.map(field => fields[field.name.value]?.type)
              : undefined,
          finish(items) {
            active!.delete(node);
            const result: ConstValue =
              node.kind === 'ListValue'
                ? { kind: Kind.List, items }
                : {
                    kind: Kind.Object,
                    fields: node.fields.map((field, i) => ({
                      kind: Kind.ObjectField,
                      name: field.name.value,
                      value: items[i],
                    })),
                  };
            if (fields) prepared?.set(result, fields);
            if (scalar) scalarDefaults.set(result, { literal: result, source: node });
            return result;
          },
        };
      }
      const native = toNativeNode(node);
      if (!scalar) return { value: native };

      const unique = { ...native };
      scalarDefaults.set(unique, { literal: unique, source: node });
      return { value: unique };
    },
    items => ({ kind: Kind.List, items }),
  )!;
}

// @ref LLP 0011#variable-and-argument-adaptation
export function invalidDefault(field: GraphQLArgument): ConstValue {
  const message = 'Invalid default value for "' + argumentCoordinate(field) + '".';
  const literal = projectedScalar(Kind.String, () => {
    throw new TypeError(message);
  });
  internalDefaults.set(literal, new RejectedDefault(message, defaultSlot(field).lists));
  return literal;
}

export function defaultLiteral(field: GraphQLArgument): ConstValue | undefined {
  const supplied = field.default;
  if (supplied) return suppliedLiteral(field, supplied);

  const internal = field.defaultValue;
  if (internal === undefined) return;

  const fallback = clearedFallback(field)?.literal;
  const literal = fallback ? { ...fallback } : literalValue(internal, field.type, false);
  if (
    literal &&
    (literal.kind === Kind.List || literal.kind === Kind.Object || literal.kind === Kind.Enum)
  ) {
    const value = isScalarType(getNamedType(field.type)) ? internal : new LegacyInput(internal);
    internalDefaults.set(literal, new InternalDefault(value));
  }
  return literal;
}

function suppliedLiteral(
  field: GraphQLArgument,
  supplied: GraphQLDefaultInput,
  slot = defaultSlot(field),
  prepared?: PreparedFields,
): ConstValue {
  if (slot.readSDL) return slot.literal!;
  if (slot.source !== supplied || slot.type !== field.type) {
    slot.source = supplied;
    slot.type = field.type;
    slot.literal = undefined;
    slot.lists = undefined;
  } else if (slot.literal) return slot.literal;

  let literal = supplied.literal
    ? prepareLiteral(field.type, supplied.literal, prepared)
    : literalValue(supplied.value, field.type, true, slot, prepared);
  if (literal === undefined) throw new TypeError('Invalid default value');

  const type = isNonNullType(field.type) ? field.type.ofType : field.type;
  if (literal.kind !== Kind.Null && (isListType(type) || isInputObjectType(type))) {
    // NOTE(@kitten): Singleton lists can start with a shared scalar literal.
    if (
      (supplied.literal || literal.kind === Kind.Boolean) &&
      literal.kind !== Kind.List &&
      literal.kind !== Kind.Object &&
      !scalarDefaults.has(literal)
    ) {
      literal = { ...literal };
    }
    compositeDefaults.set(literal, new WeakMap());
  }
  slot.lists = undefined;
  slot.literal = literal;
  return literal;
}

function literalValue(
  value: unknown,
  type: GraphQLInputType,
  external: boolean,
  slot?: DefaultSlot,
  prepared?: PreparedFields,
): ConstValue | undefined {
  if (value != null && isScalarType(type) && !specifiedScalars.has(type.name)) {
    return scalarLiteral(type, { name: type.name, value, external });
  }

  let active: Set<object> | undefined;
  let printable = false;
  const result = inputLiteral<ConstValue>(
    value,
    type,
    () => nullValue,
    undefined,
    (value, type) => {
      if (isInputObjectType(type)) return undefined;
      if (isScalarType(type) && !specifiedScalars.has(type.name)) {
        printable = true;
        return scalarLiteral(type, { name: type.name, value, external });
      }
      return namedLiteral(value, type, external);
    },
    items => ({ kind: Kind.List, items }),
    external ? 'external' : 'legacy',
    (input, type) => {
      if (typeof input !== 'object' || Array.isArray(input)) return undefined;
      if (active?.has(input)) throw new TypeError('Input defaults form a cycle.');
      (active ??= new Set()).add(input);
      const definitions = type.getFields();
      if (external) {
        for (const name of Object.keys(input)) {
          if (
            !Object.hasOwn(definitions, name) &&
            (input as Record<string, unknown>)[name] !== undefined
          ) {
            throw new TypeError('Unknown default field "' + name + '".');
          }
        }
      }
      const names: string[] = [];
      const items: unknown[] = [];
      const contexts: GraphQLInputType[] = [];
      for (const field of Object.values(definitions)) {
        const present = Object.hasOwn(input, field.name);
        const raw = present ? (input as Record<string, unknown>)[field.name] : undefined;
        if (raw === undefined) {
          if (external && isRequiredInputField(field)) {
            throw new TypeError('Missing default field "' + field.name + '".');
          }
          continue;
        }
        names.push(field.name);
        items.push(raw);
        contexts.push(field.type);
      }

      return {
        items,
        context: type,
        contexts,
        keys: names,
        finish(values) {
          active!.delete(input);
          if (external && type.isOneOf && (values.length !== 1 || values[0].kind === Kind.Null)) {
            throw new TypeError('Invalid OneOf default value');
          }
          const result: ConstValue = {
            kind: Kind.Object,
            fields: values.map((value, i) => ({ kind: Kind.ObjectField, name: names[i], value })),
          };
          prepared?.set(result, definitions);
          return result;
        },
      };
    },
    slot,
  );
  if (result && printable && result.kind !== Kind.String) printableDefaults.add(result);
  return result;
}

function namedLiteral(
  value: NonNullable<unknown>,
  type: GraphQLLeafType,
  external: boolean,
): ConstValue | undefined {
  if (isEnumType(type)) {
    if (!external) return { kind: Kind.Enum, value: type.coerceOutputValue(value) };
    if (typeof value !== 'string' || !type.getValue(value)) {
      throw new TypeError(`Invalid input value for enum ${type.name}.`);
    }
    return { kind: Kind.Enum, value };
  }
  if (external) {
    type.coerceInputValue(value);
    if (type.name === 'ID' && typeof value === 'number') {
      const spelling = String(value);
      return spelling.includes('e')
        ? { kind: Kind.String, value: spelling, block: false }
        : { kind: Kind.Int, value: spelling };
    }
    if (Object.is(value, -0)) {
      return projectedScalar(Kind.Int, () => ({
        kind: Kind.Int,
        value: '0',
      }));
    }

    const literal = untypedLiteral(value);
    if (!literal) throw new TypeError('Invalid default value');
    return literal;
  }
  if (type.valueToLiteral) {
    const node = type.valueToLiteral(value);
    return node && toNativeNode(node);
  }
  return untypedLiteral(type.coerceOutputValue(value));
}

export function readDefault(field: GraphQLArgument): unknown {
  try {
    const source = field.default;
    if (!source) return field.defaultValue;

    const slot = defaultSlot(field);
    if (slot.readSDL) return slot.readSDL();

    const type = field.type;
    const prepared: PreparedFields | undefined =
      slot.literal && slot.source === source && slot.type === type ? undefined : new Map();
    const literal = suppliedLiteral(field, source, slot, prepared);
    return readLiteral(type, literal, prepared);
  } catch (cause) {
    const detail = cause instanceof Error ? ': ' + cause.message : '';
    throw new GraphQLError(
      'Invalid default value for "' + argumentCoordinate(field) + '"' + detail,
      { cause },
    );
  }
}

export function readLiteral(
  type: GraphQLInputType,
  value: ConstValue,
  prepared?: PreparedFields,
): unknown {
  let active: Set<GraphQLArgument> | undefined;
  let objects: DefaultObjects | undefined;
  const coerced = foldLists<ConstValue | GraphQLArgument, GraphQLInputType, unknown>(
    value,
    type,
    (node, type) => {
      if (!('kind' in node)) {
        const source = node.default;
        const fallback = source ? undefined : clearedFallback(node)?.prepare();
        if (!source && !fallback) return { value: node.defaultValue };
        if (fallback && 'value' in fallback) return fallback;
        if (active?.has(node)) throw new TypeError('Input defaults form a cycle.');
        (active ??= new Set()).add(node);
        const literal = fallback
          ? fallback.literal
          : suppliedLiteral(node, source!, defaultSlot(node), (prepared ??= new Map()));
        return {
          items: [literal],
          context: node.type,
          finish(items) {
            active!.delete(node);
            const result = reuseComposite(literal, node.type, items[0], objects);
            fallback?.save(result);
            return result;
          },
        };
      }
      if (node.kind === Kind.Null) {
        if (isNonNullType(type)) throw new TypeError('Invalid non-null default');
        return { value: null };
      }
      if (isNonNullType(type)) type = type.ofType;
      if (isListType(type)) {
        return { items: node.kind === Kind.List ? node.items : [node], context: type.ofType };
      }
      if (isInputObjectType(type)) {
        return objectInputs(
          type,
          node,
          prepared?.get(node) ?? type.getFields(),
          (objects ??= new Map()),
        );
      }
      if (!isEnumType(type) && !specifiedScalars.has(type.name)) {
        return { value: readScalarDefault(literalDefault(node), type) };
      }
      return { value: readScalarLiteral(type, node) };
    },
    items => finishInput(items),
  );
  return reuseComposite(value, type, coerced, objects);
}

function objectInputs(
  type: GraphQLInputObjectType,
  value: ConstValue,
  fields: GraphQLInputFieldMap,
  objects: DefaultObjects,
): Branch<ConstValue | GraphQLArgument, GraphQLInputType, unknown> {
  if (value.kind !== Kind.Object) throw new TypeError('Invalid default value');

  const byName = new Map<string, ConstValue>();
  for (const field of value.fields) {
    if (!Object.hasOwn(fields, field.name) || byName.has(field.name)) {
      throw new TypeError('Invalid default field "' + field.name + '".');
    }
    byName.set(field.name, field.value);
  }

  if (type.isOneOf && (value.fields.length !== 1 || value.fields[0].value.kind === Kind.Null)) {
    throw new TypeError('Invalid OneOf default value');
  }

  const entries = Object.values(fields);
  const contexts = entries.map(field => field.type);
  return {
    items: entries.map(field => byName.get(field.name) ?? field),
    contexts,
    context: type,
    finish(values) {
      const result: Record<string, unknown> = Object.create(null);
      const shape = new DefaultObject(fields);
      objects.set(result, shape);
      for (let i = 0; i < entries.length; i++) {
        const field = entries[i];
        const supplied = byName.has(field.name);
        if (supplied) shape.record(field.name, field, contexts[i]);
        const data = values[i];
        if (type.isOneOf && supplied && data == null) {
          throw new TypeError('Invalid OneOf default value');
        }
        if (data !== undefined) result[field.name] = data;
        else if (isNonNullType(contexts[i])) {
          throw new TypeError('Missing default field "' + field.name + '".');
        }
      }
      return finishInput(result);
    },
  };
}

function readScalarLiteral(type: GraphQLLeafType, value: ConstValue, node = fromNativeNode(value)) {
  return type.coerceInputLiteral ? type.coerceInputLiteral(node) : type.parseLiteral(node);
}
