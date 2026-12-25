import { falseValue, nullValue, trueValue } from '@gqqql/ast/internal';
import { createValueMap, isConstant } from '@gqqql/values/internal';
import { Kind, type ConstValue, type Value } from '@gqqql/ast';
import { nativeList } from '../language/conversion';
import { foldLists } from '../language/lists';
import { fromNativeNode, type ConstValueNode, type ValueNode } from '../language/index';

function variable(values: Readonly<Record<string, unknown>> | null | undefined, name: string) {
  return values && Object.hasOwn(values, name) ? values[name] : undefined;
}

/** Converts an input expression to a JavaScript value without schema coercion. */
export function valueFromASTUntyped(
  node: ValueNode,
  variables?: Readonly<Record<string, unknown>> | null,
): unknown {
  return readValue(node, variables);
}

function readValue(
  node: ValueNode | Value,
  variables: Readonly<Record<string, unknown>> | null | undefined,
): unknown {
  switch (node.kind) {
    case Kind.Null:
    case 'NullValue':
      return null;
    case Kind.Int:
    case Kind.Float:
    case 'IntValue':
    case 'FloatValue':
      return Number(node.value);
    case Kind.String:
    case Kind.Boolean:
    case Kind.Enum:
    case 'StringValue':
    case 'BooleanValue':
    case 'EnumValue':
      return node.value;
    case Kind.Variable:
    case 'Variable': {
      const name = node.name;
      return variable(variables, typeof name === 'string' ? name : name.value);
    }
    case Kind.List:
    case 'ListValue':
    case Kind.Object:
    case 'ObjectValue': {
      const active = new Set<ValueNode | Value>();
      return foldLists<ValueNode | Value, undefined, unknown>(
        node,
        undefined,
        item => {
          if (item.kind === Kind.List || item.kind === 'ListValue') {
            if (active.has(item)) throw new TypeError('Cyclic input literal');
            active.add(item);
            const items = item.kind === Kind.List ? item.items : (nativeList(item) ?? item.values);
            return { items, context: undefined };
          }
          if (item.kind === Kind.Object || item.kind === 'ObjectValue') {
            if (active.has(item)) throw new TypeError('Cyclic input literal');
            active.add(item);
            return {
              items: item.fields.map(field => field.value),
              context: undefined,
              finish(values) {
                active.delete(item);
                const object = createValueMap();
                for (let i = 0; i < values.length; i++) {
                  const name = item.fields[i].name;
                  object[typeof name === 'string' ? name : name.value] = values[i];
                }
                return object;
              },
            };
          }
          return { value: readValue(item, variables) };
        },
        (items, source) => {
          active.delete(source);
          return items;
        },
      );
    }
  }
}

// @ref LLP 0011#variable-and-argument-adaptation
export function listItems(input: object, external: boolean): readonly unknown[] | undefined {
  if (!external) return Array.isArray(input) ? input : undefined;
  const iterator = (input as Iterable<unknown>)[Symbol.iterator];
  if (typeof iterator !== 'function') return;
  if (Array.isArray(input) && iterator === Array.prototype.values) {
    const items: unknown[] = [];
    for (let i = 0; i < input.length; i++) items.push(input[i]);
    return items;
  }
  return Array.from({ [Symbol.iterator]: () => Reflect.apply(iterator, input, []) });
}

export function untypedLiteral(value: unknown, external = false): ConstValue | undefined {
  if (external && value === undefined) return nullValue;
  switch (typeof value) {
    case 'boolean':
      return value ? trueValue : falseValue;
    case 'number':
      if (Number.isFinite(value)) {
        const source = String(value);
        return { kind: /^-?\d+$/.test(source) ? Kind.Int : Kind.Float, value: source };
      }
      return external ? nullValue : undefined;
    case 'bigint':
      return { kind: Kind.Int, value: String(value) };
    case 'string':
      return { kind: Kind.String, value, block: false };
    case 'object': {
      if (!value) return nullValue;
      const active = new Set<object>();
      return foldLists<unknown, undefined, ConstValue>(
        value,
        undefined,
        item => {
          if (item !== null && typeof item === 'object') {
            if (active.has(item)) throw new TypeError('Cyclic input value');
            active.add(item);
            const items = listItems(item, external);
            if (items) return { items, context: undefined };

            const entries = Object.entries(item).filter(([, entry]) => entry !== undefined);
            return {
              items: entries.map(([, entry]) => entry),
              context: undefined,
              finish(values) {
                active.delete(item);
                return {
                  kind: Kind.Object,
                  fields: values.map((value, i) => ({
                    kind: Kind.ObjectField,
                    name: entries[i][0],
                    value,
                  })),
                };
              },
            };
          }
          const literal = untypedLiteral(item, external);
          return literal && { value: literal };
        },
        (items, source) => {
          active.delete(source as object);
          return { kind: Kind.List, items };
        },
      );
    }
    default:
      return undefined;
  }
}

export function replaceVariables(
  node: Value,
  variables?: Record<string, unknown> | null,
): ConstValueNode | undefined {
  function replace(value: Value): ConstValue | undefined {
    switch (value.kind) {
      case Kind.Variable:
        return untypedLiteral(variable(variables, value.name));
      case Kind.List:
        return foldLists<Value, undefined, ConstValue>(
          value,
          undefined,
          item =>
            item.kind === Kind.List
              ? { items: item.items, context: undefined }
              : { value: replace(item) ?? nullValue },
          (items, source) => ({ ...source, kind: Kind.List, items }),
        );
      case Kind.Object:
        return {
          ...value,
          fields: value.fields.flatMap(field => {
            const replaced = replace(field.value);
            return replaced === undefined ? [] : [{ ...field, value: replaced }];
          }),
        };
      default:
        return value;
    }
  }
  const result = isConstant(node) ? node : replace(node);
  return result && fromNativeNode(result);
}
