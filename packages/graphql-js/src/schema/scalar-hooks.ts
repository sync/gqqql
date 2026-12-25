import { Kind, type TypeRef } from '@gqqql/ast';
import {
  InputPlan,
  isNullOneOfVariable,
  prepareDefault,
  completeDefault,
  type ScalarHooks,
} from '@gqqql/values/internal';
import { fromNativeNode } from '../language/index';
import { specifiedScalars } from './builtins';
import { hasInternalDefaults, toNativeSchema, type GraphQLSchema } from './schema';
import { isEnumType, isScalarType } from './types';
import {
  scalarDefault,
  readScalarDefault,
  prepareInputDefault,
  completeInputDefault,
} from './values';
import { replaceVariables } from './untyped';

const hooksBySchema = new WeakMap<
  GraphQLSchema,
  {
    scalars: ReadonlyMap<string, ScalarHooks>;
    oneOf: boolean;
  }
>();

/** Adapts the schema's custom scalars to native coercion hooks keyed by name. */
export function scalarHooks(schema: GraphQLSchema): ReadonlyMap<string, ScalarHooks> {
  return hooks(schema).scalars;
}

function hooks(schema: GraphQLSchema) {
  const existing = hooksBySchema.get(schema);
  if (existing) return existing;

  const scalars = new Map<string, ScalarHooks>();
  let oneOf = false;
  const native = toNativeSchema(schema);
  for (const record of native.types.values()) {
    if (!oneOf && record.kind === Kind.InputObjectType && record.isOneOf) {
      oneOf = record.fields.some(
        ({ type }) =>
          type.kind === Kind.NamedType && native.types.get(type.name)?.kind === Kind.EnumType,
      );
    }
    if (record.kind !== Kind.ScalarType || specifiedScalars.has(record.name)) continue;
    const type = schema.getType(record.name);
    if (!isScalarType(type)) continue;
    scalars.set(type.name, {
      coerceInput: value => type.coerceInputValue(value),
      coerceResult: value => type.coerceOutputValue(value),
      coerceLiteral(literal, variables) {
        const slot = scalarDefault(literal);
        if (slot) return readScalarDefault(slot, type);
        if (!type.coerceInputLiteral) return type.parseLiteral(fromNativeNode(literal), variables);
        const constant = replaceVariables(literal, variables);
        return constant === undefined ? undefined : type.coerceInputLiteral(constant);
      },
      coerceConstant(literal) {
        const slot = scalarDefault(literal);
        if (slot) return readScalarDefault(slot, type);
        const node = fromNativeNode(literal);
        if (!type.coerceInputLiteral) return type.parseLiteral(node, undefined);
        return type.coerceInputLiteral(node);
      },
    });
  }

  const result = { scalars, oneOf };
  hooksBySchema.set(schema, result);
  return result;
}

// @ref LLP 0011#variable-and-argument-adaptation
export function shimInputPlan(schema: GraphQLSchema) {
  const { scalars, oneOf } = hooks(schema);
  if (!oneOf && !scalars.size && !hasInternalDefaults(schema)) return;
  function mappedNull(ref: TypeRef, value: unknown) {
    if (ref.kind !== Kind.NamedType || typeof value !== 'string') return false;
    const type = schema.getType(ref.name);
    return isEnumType(type) && type.getValue(value)?.value == null;
  }
  return Object.assign(new InputPlan(scalars), {
    [prepareDefault]: prepareInputDefault,
    [completeDefault]: completeInputDefault,
    [isNullOneOfVariable]: oneOf ? mappedNull : undefined,
  });
}
