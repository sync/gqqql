import { expectTypeOf } from 'vitest';
import {
  getNullableType,
  isListType,
  isNonNullType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
  type GraphQLInputType,
  type GraphQLNamedInputType,
  type GraphQLNamedOutputType,
  type GraphQLNullableInputType,
  type GraphQLNullableOutputType,
  type GraphQLNullableType,
  type GraphQLOutputType,
  type GraphQLType,
} from '../../index';

declare const input: GraphQLInputType;
declare const output: GraphQLOutputType;
declare const maybeInput: GraphQLInputType | null | undefined;
declare const maybeOutput: GraphQLOutputType | null | undefined;
declare const type: GraphQLType;
declare const value: unknown;

expectTypeOf(getNullableType(input)).toEqualTypeOf<GraphQLNullableInputType>();
expectTypeOf(getNullableType(output)).toEqualTypeOf<GraphQLNullableOutputType>();
expectTypeOf(getNullableType(maybeInput)).toEqualTypeOf<GraphQLNullableInputType | undefined>();
expectTypeOf(getNullableType(maybeOutput)).toEqualTypeOf<GraphQLNullableOutputType | undefined>();
expectTypeOf(getNullableType(type)).toEqualTypeOf<GraphQLNullableType>();
expectTypeOf(getNullableType(null)).toBeUndefined();
expectTypeOf(getNullableType(undefined)).toBeUndefined();
const list = new GraphQLList(new GraphQLNonNull(GraphQLString));
expectTypeOf(getNullableType(list)).toEqualTypeOf<typeof list>();
expectTypeOf(getNullableType(new GraphQLNonNull(list))).toEqualTypeOf<typeof list>();

expectTypeOf(
  getNullableType<typeof GraphQLString>(new GraphQLNonNull(GraphQLString)),
).toEqualTypeOf<typeof GraphQLString>();

function unwrapNullable<T extends GraphQLNullableType>(type: T | GraphQLNonNull<T>): T {
  return getNullableType(type);
}

expectTypeOf(unwrapNullable(input)).toEqualTypeOf<GraphQLNullableInputType>();
expectTypeOf(unwrapNullable(output)).toEqualTypeOf<GraphQLNullableOutputType>();

if (isNonNullType(value)) expectTypeOf(value.ofType).toEqualTypeOf<GraphQLNullableType>();

if (isListType(input)) expectTypeOf(input.ofType).toEqualTypeOf<GraphQLInputType>();
else if (isNonNullType(input)) expectTypeOf(input.ofType).toEqualTypeOf<GraphQLNullableInputType>();
else expectTypeOf(input).toEqualTypeOf<GraphQLNamedInputType>();

if (isNonNullType(input)) expectTypeOf(input.ofType).toEqualTypeOf<GraphQLNullableInputType>();
else if (isListType(input)) expectTypeOf(input.ofType).toEqualTypeOf<GraphQLInputType>();
else expectTypeOf(input).toEqualTypeOf<GraphQLNamedInputType>();

if (isListType(output)) expectTypeOf(output.ofType).toEqualTypeOf<GraphQLOutputType>();
else if (isNonNullType(output))
  expectTypeOf(output.ofType).toEqualTypeOf<GraphQLNullableOutputType>();
else expectTypeOf(output).toEqualTypeOf<GraphQLNamedOutputType>();

if (isNonNullType(output)) expectTypeOf(output.ofType).toEqualTypeOf<GraphQLNullableOutputType>();
else if (isListType(output)) expectTypeOf(output.ofType).toEqualTypeOf<GraphQLOutputType>();
else expectTypeOf(output).toEqualTypeOf<GraphQLNamedOutputType>();
