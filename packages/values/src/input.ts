import {
  Kind,
  type Argument,
  type ConstValue,
  type Field,
  type FragmentSpread,
  type InputValueDefinition,
  type ListType,
  type NamedType,
  type TypeRef,
  type Value,
  type VariableDefinition,
} from '@gqqql/ast';
import {
  inputType,
  type Enum,
  type InputObject,
  type InputType,
  type Schema,
} from '@gqqql/schema/internal';
import type { EnumMappings } from './enums';
import { builtinInput, isBuiltin, isConstant, scalarInput, type CoercionOptions } from './scalars';
import {
  atInput,
  EMPTY_VALUES,
  failure,
  finishInput,
  map,
  own,
  success,
  type CoercionFailure,
  type CoercionResult,
  type ValueMap,
} from './result';

// @ref LLP 0009#operation-recipes
export const prepareDefault = Symbol();
export const completeDefault = Symbol();
export const isNullOneOfVariable = Symbol();

// NOTE(@kitten): A distinct empty scope identifies prepared adapter defaults through nested and deferred steps.
const preparedDefaultScope: ValueMap = finishInput(map());

export class InternalDefault {
  constructor(
    readonly value: unknown,
    readonly error?: string,
  ) {}
}

interface InputOptions {
  readonly [isNullOneOfVariable]?: (type: TypeRef, value: unknown) => boolean;
  readonly scalars?: CoercionOptions['scalars'];
  readonly [completeDefault]?: (literal: ConstValue, value: object, prepared: ConstValue) => void;
  readonly [prepareDefault]?: (
    definition: InputValueDefinition,
    literal: ConstValue,
  ) => ConstValue | InternalDefault;
  readonly enums?: EnumMappings;
}

type Coerce = (raw: unknown, variables?: ValueMap, slot?: InputSlot) => CoercionResult;
type Step = (
  state: Coercion,
  depth: number,
  raw: unknown,
  variables?: ValueMap,
  slot?: InputSlot,
) => unknown;
type Resume = (value: unknown) => unknown;
interface Frame {
  step: Step | undefined;
  readonly raw: unknown;
  readonly variables: ValueMap | undefined;
  readonly slot: InputSlot | undefined;
  readonly resume: Resume;
}
const Fail = Symbol();
const maxDepth = 32;

class Coercion {
  error?: CoercionFailure;
  ancestors?: Map<InputObject, Set<ValueMap>>;
  defaults?: Set<Definition>;
  stack?: Frame[];

  fail(error: CoercionFailure): typeof Fail {
    this.error = error;
    return Fail;
  }

  // NOTE(@kitten): Only the first suspended parent drives the stack.
  defer(
    step: Step,
    raw: unknown,
    variables: ValueMap | undefined,
    slot: InputSlot | undefined,
    resume: Resume,
  ): unknown {
    const frame: Frame = { step, raw, variables, slot, resume };
    if (this.stack) {
      this.stack.push(frame);
      return;
    }
    const stack = (this.stack = [frame]);
    let value: unknown;
    while (stack.length) {
      const current = stack[stack.length - 1];
      const child = current.step;
      if (child) {
        current.step = undefined;
        value = child(this, maxDepth, current.raw, current.variables, current.slot);
      } else {
        stack.pop();
        value = current.resume(value);
      }
    }

    this.stack = undefined;
    return value;
  }
}

function compile(step: Step): Coerce {
  return (raw, variables, slot) => {
    const state = new Coercion();
    const value = step(state, 0, raw, variables, slot);
    return value === Fail ? state.error! : success(value);
  };
}

type Bound<T = unknown> = CoercionResult<T> | ((variables: ValueMap) => CoercionResult<T>);
type LiteralSlot = readonly [name: string, value: Bound];
const absent = success(undefined);
const nil = success(null);
const nullError = () => failure('Expected a non-null input value.');

type VariableArgument = readonly [
  name: string,
  variable: string,
  required: boolean,
  defaultValue: unknown,
];

export function compileVariableArguments(
  schema: Schema,
  definitions: readonly Definition[],
  args: readonly Argument[],
): readonly VariableArgument[] | undefined {
  if (!definitions.length || definitions.length !== args.length) return;

  let supplied: Map<string, Argument> | undefined;
  if (args.length > 8) {
    supplied = new Map();
    for (let i = args.length - 1; i >= 0; i--) supplied.set(args[i].name, args[i]);
  }
  const slots: VariableArgument[] = [];
  for (const definition of definitions) {
    const value =
      args.length <= 8
        ? args.find(argument => argument.name === definition.name)?.value
        : supplied!.get(definition.name)?.value;
    if (value?.kind !== Kind.Variable) return;

    const required = definition.type.kind === Kind.NonNullType;
    const type = required ? definition.type.type : definition.type;
    if (type.kind !== Kind.NamedType || inputType(schema, type)?.kind !== Kind.ScalarType) return;
    if (!isBuiltin(type.name)) return;

    let defaultValue: unknown;
    const literal = definition.defaultValue;
    if (literal?.kind === Kind.Null) {
      if (required) return;
      defaultValue = null;
    } else if (literal) {
      const coerced = scalarInput(type.name, undefined, literal, EMPTY_VALUES);
      if (!coerced.ok) return;
      defaultValue = coerced.value;
    }
    slots.push([definition.name, value.name, required, defaultValue]);
  }

  return slots;
}

export function coerceVariableArguments(
  slots: readonly VariableArgument[],
  variables: ValueMap,
): CoercionResult<ValueMap> {
  const values = map();
  for (let i = 0; i < slots.length; i++) {
    const [name, variable, required, defaultValue] = slots[i];
    const raw = own(variables, variable);
    const value = raw === undefined ? defaultValue : raw;
    if (value == null && required) return atInput(nullError(), name);
    if (value !== undefined) values[name] = value;
  }
  return success(finishInput(values));
}

function enumInput(
  type: Enum,
  mapping: ReadonlyMap<string, string> | undefined,
  raw: unknown,
  literal?: Value,
): string | CoercionFailure {
  const value = literal ? (literal.kind === Kind.Enum ? literal.value : undefined) : raw;
  if (typeof value === 'string') {
    if (mapping) {
      const internal = mapping.get(value);
      if (internal !== undefined) return internal;
    } else if (type.valueMap.has(value)) return value;
  }
  return failure(`Expected an enum value of type "${type.name}".`);
}

export function coerceVariablesDirect(
  schema: Schema,
  definitions: readonly VariableDefinition[],
  variables: ValueMap = EMPTY_VALUES,
  options?: InputOptions,
): CoercionResult<ValueMap> {
  if (!definitions.length) return success(EMPTY_VALUES);
  const values = map();
  let compiler: ReturnType<typeof inputCompiler> | undefined;
  for (let i = 0; i < definitions.length; i++) {
    const definition = definitions[i];
    const name = definition.name;
    const raw = own(variables, name);
    const required = definition.type.kind === Kind.NonNullType;
    const nullable = required ? definition.type.type : definition.type;
    if (nullable.kind === Kind.NamedType) {
      const typeName = nullable.name;
      const named = inputType(schema, nullable);
      if (
        (named?.kind === Kind.ScalarType && isBuiltin(typeName)) ||
        named?.kind === Kind.EnumType
      ) {
        const literal = raw === undefined ? definition.defaultValue : null;
        if (raw == null && (!literal || literal.kind === Kind.Null)) {
          if (required) return atInput(nullError(), name);
          if (raw === null || literal) values[name] = null;
        } else if (named.kind === Kind.EnumType) {
          const value = enumInput(
            named,
            options?.enums?.get(named.valueMap)?.input,
            raw,
            literal ?? undefined,
          );
          if (typeof value !== 'string') return atInput(value, name);
          values[name] = value;
        } else {
          const value = builtinInput(typeName, raw, literal ?? undefined);
          if (value === undefined) {
            return atInput(failure(`Expected an input value of type "${typeName}".`), name);
          }
          values[name] = value;
        }
        continue;
      }
    }
    compiler ??= options?.[isNullOneOfVariable]
      ? inputCompiler(schema, options, options[isNullOneOfVariable])
      : createInputCompiler(schema, options ?? {});
    const result = compiler.compileSlot(definition)(raw);
    if (!result.ok) return atInput(result, name);
    if (result.value !== undefined) values[name] = result.value;
  }
  return success(values);
}

function bindValues(slots: readonly LiteralSlot[]): Bound<ValueMap> {
  function evaluate(variables: ValueMap): CoercionResult<ValueMap> {
    const values = map();
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index];
      const name = slot[0];
      const bound = slot[1];
      const result = typeof bound === 'function' ? bound(variables) : bound;
      if (!result.ok) return atInput(result, name);
      if (result.value !== undefined) values[name] = result.value;
    }
    return success(finishInput(values));
  }
  return slots.some(([, bound]) => typeof bound === 'function') ? evaluate : evaluate(EMPTY_VALUES);
}

function record(raw: unknown): raw is ValueMap {
  if (raw === null || typeof raw !== 'object') return false;
  const prototype = Object.getPrototypeOf(raw);
  return prototype === null || prototype === Object.prototype;
}

function deferList(
  state: Coercion,
  coerce: Step,
  items: readonly unknown[] | undefined,
  raw: unknown,
  variables: ValueMap | undefined,
  slot: InputSlot | undefined,
  values: unknown[],
) {
  let index = 0;
  function visit(value?: unknown): unknown {
    if (index) {
      if (value === Fail) return state.fail(atInput(state.error!, index - 1));
      values[index - 1] = value;
    }
    if (index === values.length) return finishInput(values);

    const entry = items ? items[index] : raw;
    const child = items ? slot?.children?.[index] : slot;
    index++;
    return state.defer(coerce, entry ?? null, variables, child, visit);
  }
  return visit();
}

function compileList(compileItem: () => Step): Step {
  let item: Step | undefined;
  return (state, depth, raw, variables, slot) => {
    const coerce = (item ??= compileItem());
    const literal = raw as Value;
    const items =
      variables === undefined
        ? Array.isArray(raw)
          ? raw
          : undefined
        : literal.kind === Kind.List
          ? literal.items
          : undefined;
    const values = new Array<unknown>(items ? items.length : 1);
    if (depth >= maxDepth) return deferList(state, coerce, items, raw, variables, slot, values);
    for (let index = 0; index < values.length; index++) {
      const entry: unknown = items ? items[index] : raw;
      const child = items ? slot?.children?.[index] : slot;
      const value = coerce(state, depth + 1, entry ?? null, variables, child);
      if (value === Fail) return state.fail(atInput(state.error!, index));
      values[index] = value;
    }

    return finishInput(values);
  };
}

type Definition = InputValueDefinition | VariableDefinition;

function once<T>(evaluate: () => CoercionResult<T>): () => CoercionResult<T> {
  let cached: CoercionResult<T> | undefined;
  let active = false;
  return () => {
    if (active) return failure('Input defaults form a cycle.');
    if (cached !== undefined) return cached;
    active = true;
    try {
      const result = evaluate();
      if (result.ok) cached = result;
      return result;
    } finally {
      active = false;
    }
  };
}

/** Resolves argument literals and variable references into named input values. */
export interface ArgumentCoercionPlan {
  coerce(variables?: ValueMap): CoercionResult<ValueMap>;
}

export const inputPlan = Symbol.for('gqqql.values.inputPlan');

export interface InputSlot {
  children?: Record<string, InputSlot>;
  scalar?: string;
  result?: CoercionResult;
}
interface Program extends InputSlot {
  definitions?: readonly Definition[];
  plan?: ArgumentCoercionPlan;
  alternatives?: WeakMap<readonly Definition[], ArgumentCoercionPlan>;
}

// @ref LLP 0017#fragment-argument-semantics
class FragmentScope {
  readonly [name: string]: unknown;
  private visible?: ValueMap;

  constructor(
    readonly declared: ReadonlyMap<string, TypeRef>,
    readonly operation: ValueMap,
    readonly locals: ValueMap,
  ) {}

  // NOTE(@kitten): Only custom scalar hooks receive the whole record.
  record(): ValueMap {
    if (this.visible) return this.visible;
    const values = Object.assign(map(), this.operation, this.locals);
    for (const name of this.declared.keys()) {
      if (!Object.hasOwn(this.locals, name)) delete values[name];
    }
    return (this.visible = finishInput(values));
  }
}

// @ref LLP 0009#field-plans
export class InputPlan {
  private programs?: WeakMap<Field | FragmentSpread | VariableDefinition, Program>;
  private declarations?: WeakMap<readonly VariableDefinition[], ReadonlyMap<string, TypeRef>>;

  constructor(
    readonly scalars?: CoercionOptions['scalars'],
    readonly enums?: EnumMappings,
  ) {}

  fragmentScope(
    definitions: readonly VariableDefinition[],
    operation: ValueMap,
    locals: ValueMap,
  ): ValueMap {
    const declarations = (this.declarations ??= new WeakMap());
    let names = declarations.get(definitions);
    if (!names) {
      declarations.set(
        definitions,
        (names = new Map(definitions.map(({ name, type }) => [name, type]))),
      );
    }
    return new FragmentScope(names, operation, locals);
  }

  static variable(variables: ValueMap, name: string): unknown {
    if (variables instanceof FragmentScope) {
      return own(variables.declared.has(name) ? variables.locals : variables.operation, name);
    }
    return own(variables, name);
  }

  // @ref LLP 0017#fragment-argument-semantics
  static same(schema: Schema, left: ValueMap | undefined, right: ValueMap | undefined): boolean {
    if (left === right) return true;
    if (
      !(left instanceof FragmentScope && right instanceof FragmentScope) ||
      left.declared !== right.declared ||
      left.operation !== right.operation
    ) {
      return false;
    }

    const compared: [type: TypeRef, left: unknown, right: unknown][] = [];
    const compareSlot = (name: string, type: TypeRef, a: ValueMap, b: ValueMap) => {
      compared.push([type, own(a, name), own(b, name)]);
      return Object.hasOwn(a, name) === Object.hasOwn(b, name);
    };
    for (const [name, type] of left.declared) {
      if (!compareSlot(name, type, left.locals, right.locals)) return false;
    }

    const seen = new Map<unknown, Map<unknown, Set<unknown>>>();
    for (let next = compared.pop(); next; next = compared.pop()) {
      const [type, a, b] = next;
      if (Object.is(a, b)) continue;
      if (a == null || b == null) return false;

      const nullable = nullableType(type);
      const list = nullable.kind === Kind.ListType ? nullable : undefined;
      const named = list ? undefined : inputType(schema, nullable);
      const composite = named?.kind === Kind.InputObjectType ? named : list;
      if (!composite) return false;

      let partners = seen.get(a);
      if (!partners) seen.set(a, (partners = new Map()));
      const types = partners.get(b);
      if (types?.has(composite)) continue;
      if (types) types.add(composite);
      else partners.set(b, new Set([composite]));

      if (composite.kind === Kind.ListType) {
        const items = a as readonly unknown[];
        const others = b as readonly unknown[];
        if (items.length !== others.length) return false;
        for (let i = 0; i < items.length; i++) compared.push([composite.type, items[i], others[i]]);
      } else {
        for (const field of composite.fields) {
          if (!compareSlot(field.name, field.type, a as ValueMap, b as ValueMap)) return false;
        }
      }
    }

    return true;
  }

  program(owner: Field | FragmentSpread | VariableDefinition): Program {
    const programs = (this.programs ??= new WeakMap());
    let program = programs.get(owner);
    if (!program) programs.set(owner, (program = {}));
    return program;
  }

  arguments(schema: Schema, owner: Field | FragmentSpread, definitions: readonly Definition[]) {
    const entry = this.program(owner);
    if (entry.definitions === definitions) return entry.plan!;

    const prior = entry.alternatives?.get(definitions);
    if (prior) return prior;

    const plan = compileArgumentCoercion(schema, definitions, owner.arguments, this, entry);
    if (!entry.plan) {
      entry.definitions = definitions;
      entry.plan = plan;
    } else (entry.alternatives ??= new WeakMap()).set(definitions, plan);
    return plan;
  }
}

export function compileArgumentCoercion(
  schema: Schema,
  definitions: readonly Definition[],
  args: readonly Argument[],
  options: InputOptions = {},
  program?: InputSlot,
): ArgumentCoercionPlan {
  if (!definitions.length) return { coerce: () => success(EMPTY_VALUES) };

  const supplied = new Map(args.map(argument => [argument.name, argument.value]));
  const compiler = createInputCompiler(schema, options);
  let dynamic = false;
  const slots = definitions.map(definition => {
    const literal = supplied.get(definition.name);
    if (literal !== undefined && !isConstant(literal)) {
      dynamic = true;
      return [definition.name, compiler.bindSlot(definition, literal)] as const;
    }
    const slot = literal && program?.children?.[definition.name];
    if (slot) {
      const coerce = compiler.compileType(definition.type);
      return [definition.name, once(() => coerce(literal, EMPTY_VALUES, slot))] as const;
    }
    const bound = compiler.bindSlot(definition, literal);
    return [
      definition.name,
      typeof bound === 'function' ? once(() => bound(EMPTY_VALUES)) : bound,
    ] as const;
  });
  const bound = bindValues(slots);
  if (typeof bound !== 'function') return { coerce: () => bound };
  return {
    coerce: dynamic
      ? (variables = EMPTY_VALUES) => bound(variables)
      : once(() => bound(EMPTY_VALUES)),
  };
}

type OwnedValue = (value: unknown, variables: ValueMap) => unknown;
type OwnedArguments = (values: ValueMap, variables: ValueMap) => ValueMap;

// @ref LLP 0009#field-plans
export function compileOwnedArguments(
  schema: Schema,
  definitions: readonly Definition[],
  args: readonly Argument[],
  scalars: InputOptions['scalars'],
): OwnedArguments {
  function compileValue(type: TypeRef, literal: Value | undefined): OwnedValue | undefined {
    if (!literal || literal.kind === Kind.Variable) return;

    const nullable = nullableType(type);
    if (nullable.kind === Kind.ListType) {
      const items = literal.kind === Kind.List ? literal.items : [literal];
      const owned = items.map(item => compileValue(nullable.type, item));
      if (!owned.some(Boolean)) return value => (Array.isArray(value) ? value.slice() : value);

      return (value, variables) =>
        Array.isArray(value)
          ? value.map((item, index) => owned[index]?.(item, variables) ?? item)
          : value;
    }

    const named = inputType(schema, nullable);
    if (named?.kind === Kind.InputObjectType) {
      const fields = literal.kind === Kind.Object ? literal.fields : [];
      const copy = compileRecord(named.fields, fields);
      return (value, variables) => (record(value) ? copy(value, variables) : value);
    }
    if (named?.kind !== Kind.ScalarType || isBuiltin(named.name)) return;

    const hooks = scalars?.get(named.name);
    return (value, variables) => {
      if (value === null || typeof value !== 'object') return value;
      const result = scalarInput(
        named.name,
        hooks,
        literal,
        variables instanceof FragmentScope ? variables.record() : variables,
      );
      return result.ok ? result.value : value;
    };
  }

  function compileRecord(
    definitions: readonly Definition[],
    supplied: readonly { readonly name: string; readonly value: Value }[],
  ): OwnedArguments {
    const literals = new Map(supplied.map(({ name, value }) => [name, value]));
    const slots: [name: string, own: OwnedValue][] = [];
    for (const { name, type } of definitions) {
      const own = compileValue(type, literals.get(name));
      if (own) slots.push([name, own]);
    }
    if (!definitions.length) return map;

    return (values, variables) => {
      const copy = map();
      for (const name in values) copy[name] = values[name];
      for (const [name, own] of slots) {
        if (copy[name] != null) copy[name] = own(copy[name], variables);
      }
      return copy;
    };
  }

  return compileRecord(definitions, args);
}

export type ArgumentLayout = number | 'prefix' | 'indexed';

const enum ArgumentStep {
  Slot,
  Variable,
  Literal,
  ScalarList,
}

function nullableType(type: TypeRef) {
  return type.kind === Kind.NonNullType ? type.type : type;
}

function argumentStep(schema: Schema, type: TypeRef, literal: Value): ArgumentStep {
  if (literal.kind === Kind.Variable) return ArgumentStep.Variable;
  const named = nullableType(type);
  if (named.kind === Kind.ListType) {
    if (literal.kind !== Kind.List) return ArgumentStep.Slot;
    const item = nullableType(named.type);
    if (
      item.kind === Kind.NamedType &&
      isBuiltin(item.name) &&
      inputType(schema, item)?.kind === Kind.ScalarType
    ) {
      return ArgumentStep.ScalarList;
    }
  } else if (
    ((named.name === 'String' && literal.kind === Kind.String) ||
      (named.name === 'Boolean' && literal.kind === Kind.Boolean)) &&
    inputType(schema, named)?.kind === Kind.ScalarType &&
    builtinInput(named.name, literal, literal) !== undefined
  ) {
    return ArgumentStep.Literal;
  }
  return ArgumentStep.Slot;
}

function lastArgumentPosition(args: readonly Argument[], name: string) {
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i].name === name) return i + 1;
  }
  return 0;
}

export function builtinArguments(schema: Schema, definitions: readonly Definition[]): boolean {
  for (const definition of definitions) {
    const named = inputType(schema, definition.type);
    if (named?.kind !== Kind.ScalarType || !isBuiltin(named.name)) return false;
  }
  return true;
}

export function argumentLayout(
  schema: Schema,
  definitions: readonly Definition[],
  args: readonly Argument[],
): ArgumentLayout {
  if (definitions.length <= 8 && args.length <= 8) {
    // NOTE(@kitten): Each nibble holds the last supplied position plus one, or zero for omission.
    let positions = 0;
    for (let index = 0; index < definitions.length; index++) {
      const definition = definitions[index];
      const position = lastArgumentPosition(args, definition.name);
      positions |= position << (index * 4);
      // NOTE(@kitten): Five positions leave room for two instruction bits each above bit 19.
      if (position && definitions.length <= 5) {
        const step = argumentStep(schema, definition.type, args[position - 1].value);
        positions |= step << (20 + 2 * index);
      }
    }
    return positions;
  }
  if (args.length > definitions.length) return 'indexed';

  let cursor = 0;
  while (cursor < args.length && args[cursor].name === definitions[cursor].name) cursor++;
  if (cursor === args.length) return 'prefix';
  if (definitions.length > 32) return 'indexed';

  // NOTE(@kitten): The matched prefix occupies the low bits. Skip the first omitted definition.
  let presence = (1 << cursor) - 1;
  for (let i = cursor + 1; i < definitions.length; i++) {
    if (definitions[i].name === args[cursor].name) {
      presence |= 1 << i;
      if (++cursor === args.length) return presence;
    }
  }

  return 'indexed';
}

function bindScalarList(
  state: Coercion,
  type: TypeRef,
  items: readonly Value[],
  variables: ValueMap,
) {
  // NOTE(@kitten): The prepared instruction proves a single list layer over a built-in scalar.
  const item = (nullableType(type) as ListType).type;
  const scalar = (nullableType(item) as NamedType).name;
  const values = new Array<unknown>(items.length);
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    const value =
      entry.kind === Kind.Variable
        ? InputPlan.variable(variables, entry.name)
        : builtinInput(scalar, entry, entry);
    if (value == null) {
      if (entry.kind !== Kind.Variable && entry.kind !== Kind.Null) {
        return state.fail(atInput(failure(`Expected an input value of type "${scalar}".`), i));
      }
      if (item.kind === Kind.NonNullType) return state.fail(atInput(nullError(), i));
      values[i] = null;
    } else {
      values[i] = value;
    }
  }
  return finishInput(values);
}

export function compileFieldInputs(
  schema: Schema,
  definitions: readonly Definition[],
  options: InputOptions = {},
) {
  const compiler = createInputCompiler(schema, options);
  const slots = definitions.map(compiler.slotStep);
  return (
    args: readonly Argument[],
    variables: ValueMap,
    layout?: ArgumentLayout,
  ): CoercionResult<ValueMap> => {
    let cursor = 0;
    const sparse = definitions.length > 8 && typeof layout === 'number';
    let supplied: Map<string, Value> | undefined;
    if (layout === 'indexed') {
      supplied = new Map();
      for (const argument of args) supplied.set(argument.name, argument.value);
    }
    const state = new Coercion();
    const values = map();
    for (let index = 0; index < slots.length; index++) {
      const name = definitions[index].name;
      let literal: Value | undefined;
      if (sparse) {
        if (layout & (1 << index)) literal = args[cursor++].value;
      } else if (supplied) {
        literal = supplied.get(name);
      } else if (layout === 'prefix') {
        if (index < args.length) literal = args[index].value;
      } else {
        const position =
          typeof layout === 'number'
            ? (layout >>> (index * 4)) & 15
            : lastArgumentPosition(args, name);
        if (position) literal = args[position - 1].value;
      }

      if (literal && typeof layout === 'number' && slots.length <= 5) {
        const step = (layout >>> (20 + 2 * index)) & 3;
        if (step === ArgumentStep.Variable && literal.kind === Kind.Variable) {
          const value = InputPlan.variable(variables, literal.name);
          if (value != null) {
            values[name] = value;
            continue;
          }
        } else if (
          step === ArgumentStep.Literal &&
          (literal.kind === Kind.String || literal.kind === Kind.Boolean)
        ) {
          values[name] = literal.value;
          continue;
        } else if (step === ArgumentStep.ScalarList && literal.kind === Kind.List) {
          const list = bindScalarList(state, definitions[index].type, literal.items, variables);
          if (list === Fail) return atInput(state.error!, name);
          values[name] = list;
          continue;
        }
      }

      const value = slots[index](state, 0, literal, variables);
      if (value === Fail) return atInput(state.error!, name);
      if (value !== undefined) values[name] = value;
    }

    return success(finishInput(values));
  };
}

const defaultCompilers = new WeakMap<Schema, ReturnType<typeof inputCompiler>>();

export function createInputCompiler(schema: Schema, options: InputOptions) {
  if (options.scalars !== undefined || options.enums !== undefined || options[prepareDefault]) {
    return inputCompiler(schema, options);
  }
  let compiler = defaultCompilers.get(schema);
  if (!compiler) defaultCompilers.set(schema, (compiler = inputCompiler(schema, {})));
  return compiler;
}

function inputCompiler(
  schema: Schema,
  options: InputOptions,
  mappedNull?: InputOptions[typeof isNullOneOfVariable],
) {
  const objects = new Map<InputObject, Step>();

  type FieldSlots = {
    readonly entries: readonly (readonly [string, Step])[];
    readonly mayNest: boolean;
  };

  function compileFields(fields: readonly InputValueDefinition[]): FieldSlots {
    let mayNest = false;
    const entries = fields.map(field => {
      mayNest ||= inputType(schema, field.type)?.kind === Kind.InputObjectType;
      return [field.name, slotStep(field)] as const;
    });
    return { entries, mayNest };
  }

  function compileObject(type: InputObject): Step {
    const existing = objects.get(type);
    if (existing !== undefined) return existing;

    let slots: FieldSlots | undefined;
    const fields = type.fieldMap;
    const oneOf = type.isOneOf;
    // NOTE(@kitten): Unchecked schemas can still require work for omitted fields.
    const choices =
      oneOf &&
      fields.size === type.fields.length &&
      type.fields.every(
        field => field.defaultValue === null && field.type.kind !== Kind.NonNullType,
      )
        ? new Map<InputValueDefinition, FieldSlots>()
        : undefined;
    const display = `"${type.name}"`;
    function unknownField(key: string, variables?: ValueMap) {
      const issue = failure(`Unknown field of input ${display}.`);
      return variables === undefined ? issue : atInput(issue, key);
    }
    const oneOfError = () =>
      failure(`Expected exactly one non-null field of OneOf input ${display}.`);
    function finishObject(
      state: Coercion,
      selected: string | undefined,
      values: ValueMap,
      count: number,
    ) {
      if (
        selected !== undefined &&
        (values[selected] == null ||
          count !== 1 ||
          mappedNull?.(fields.get(selected)!.type, values[selected]))
      ) {
        return state.fail(atInput(oneOfError(), selected));
      }
      return finishInput(values);
    }
    function deferObject(
      state: Coercion,
      input: ValueMap,
      variables: ValueMap | undefined,
      slot: InputSlot | undefined,
      selected: string | undefined,
      active: Set<ValueMap> | undefined,
      entries: FieldSlots['entries'],
    ) {
      const values = map();
      let count = 0;
      let index = 0;
      function visit(value?: unknown): unknown {
        if (index) {
          const name = entries[index - 1][0];
          if (value === Fail) return state.fail(atInput(state.error!, name));
          if (value !== undefined) {
            values[name] = value;
            count++;
          }
        }
        if (index === entries.length) {
          active?.delete(input);
          return finishObject(state, selected, values, count);
        }
        const [name, field] = entries[index++];
        return state.defer(field, own(input, name), variables, slot?.children?.[name], visit);
      }
      return visit();
    }
    const coerce: Step = (state, depth, raw, variables, slot) => {
      let input: ValueMap;
      if (variables !== undefined) {
        const literal = raw as Value;
        if (literal.kind !== Kind.Object) {
          return state.fail(failure(`Expected an input object of type ${display}.`));
        }
        const supplied = map();
        for (const field of literal.fields) {
          if (Object.hasOwn(supplied, field.name)) {
            return state.fail(atInput(failure(`Duplicate field of input ${display}.`), field.name));
          }
          supplied[field.name] = field.value;
        }
        input = supplied;
      } else {
        if (!record(raw)) {
          return state.fail(failure(`Expected an input object of type ${display}.`));
        }
        input = raw;
      }

      let selected: string | undefined;
      let program: FieldSlots | undefined;
      if (oneOf) {
        for (const key in input) {
          if (!Object.hasOwn(input, key)) continue;
          const value = input[key];
          if (variables === undefined && value === undefined) continue;
          if (
            selected !== undefined ||
            (variables === undefined ? value === null : (value as Value).kind === Kind.Null)
          ) {
            return state.fail(oneOfError());
          }
          selected = key;
        }
        if (selected === undefined) return state.fail(oneOfError());
        const field = fields.get(selected);
        if (!field) return state.fail(unknownField(selected, variables));
        if (choices) {
          program = choices.get(field);
          if (!program) choices.set(field, (program = compileFields([field])));
        }
      } else {
        for (const key in input) {
          if (!Object.hasOwn(input, key)) continue;
          if (!fields.has(key)) return state.fail(unknownField(key, variables));
        }
      }
      const { entries, mayNest } = program ?? (slots ??= compileFields(type.fields));
      let active: Set<ValueMap> | undefined;
      if (mayNest && variables === undefined) {
        const ancestors = (state.ancestors ??= new Map());
        active = ancestors.get(type);
        if (!active) ancestors.set(type, (active = new Set()));
        if (active.has(input)) return state.fail(failure('Input values form a cycle.'));
        active.add(input);
      }
      if (depth >= maxDepth) {
        return deferObject(state, input, variables, slot, selected, active, entries);
      }

      const values = map();
      let count = 0;
      for (let index = 0; index < entries.length; index++) {
        const [name, field] = entries[index];
        const value = field(state, depth + 1, own(input, name), variables, slot?.children?.[name]);
        if (value === Fail) return state.fail(atInput(state.error!, name));
        if (value !== undefined) {
          values[name] = value;
          count++;
        }
      }

      active?.delete(input);
      return finishObject(state, selected, values, count);
    };
    objects.set(type, coerce);
    return coerce;
  }

  function typeStep(type: TypeRef, listItem = false): Step {
    const required = type.kind === Kind.NonNullType;
    const nullable = required ? type.type : type;
    let nonNull: Step;
    if (nullable.kind === Kind.ListType) {
      nonNull = compileList(() => typeStep(nullable.type, true));
    } else {
      const name = nullable.name;
      const named = inputType(schema, nullable);
      if (named?.kind === Kind.InputObjectType) {
        nonNull = compileObject(named);
      } else if (named?.kind === Kind.EnumType) {
        const mapping = options.enums?.get(named.valueMap)?.input;
        nonNull = (state, _depth, raw, variables) => {
          const value = enumInput(
            named,
            mapping,
            raw,
            variables === undefined ? undefined : (raw as Value),
          );
          return typeof value === 'string' ? value : state.fail(value);
        };
      } else if (named?.kind === Kind.ScalarType) {
        const builtin = isBuiltin(name);
        const hooks = options.scalars?.get(name);
        nonNull = (state, _depth, raw, variables, slot) => {
          if (builtin && slot?.scalar !== name) {
            const value = builtinInput(
              name,
              raw,
              variables === undefined ? undefined : (raw as Value),
            );
            return value === undefined
              ? state.fail(failure(`Expected an input value of type "${name}".`))
              : value;
          }
          const result =
            slot?.scalar === name
              ? slot.result!
              : scalarInput(
                  name,
                  hooks,
                  raw,
                  hooks?.coerceLiteral && variables instanceof FragmentScope
                    ? variables.record()
                    : variables,
                );
          return result.ok ? result.value : state.fail(result);
        };
      } else {
        return state => state.fail(failure(`Unknown input type "${name}".`));
      }
    }

    return (state, depth, raw, variables, slot) => {
      const literal = raw as Value | undefined;
      if (variables !== undefined && literal?.kind === Kind.Variable) {
        const value = InputPlan.variable(variables, literal.name);
        if (required && value == null) return state.fail(nullError());
        return listItem && value === undefined ? null : value;
      }
      if (raw == null || (variables !== undefined && (raw as Value).kind === Kind.Null)) {
        return required ? state.fail(nullError()) : raw === undefined ? undefined : null;
      }
      const value = nonNull(state, depth, raw, variables, slot);
      return required && value === null && variables !== preparedDefaultScope
        ? state.fail(nullError())
        : value;
    };
  }

  function slotStep(definition: Definition): Step {
    const coerce = typeStep(definition.type);
    const literal = definition.defaultValue;
    if (literal === null) return coerce;

    const prepared =
      definition.kind === Kind.InputValueDefinition
        ? options[prepareDefault]?.(definition, literal)
        : undefined;
    const scope = prepared === undefined ? EMPTY_VALUES : preparedDefaultScope;
    const internal = prepared instanceof InternalDefault;
    const fallback = internal ? literal : (prepared ?? literal);
    let cached: unknown = internal ? prepared.value : undefined;
    function finish(active: Set<Definition>, value: unknown) {
      active.delete(definition);
      if (value !== Fail) {
        if (prepared && value !== null && typeof value === 'object') {
          const type = nullableType(definition.type);
          if (
            type.kind === Kind.ListType ||
            (type.kind === Kind.NamedType &&
              schema.types.get(type.name)?.kind === Kind.InputObjectType)
          ) {
            options[completeDefault]?.(literal!, value, fallback);
          }
        }
        cached = value;
      }
      return value;
    }
    function deferDefault(state: Coercion, active: Set<Definition>, program?: InputSlot) {
      return state.defer(coerce, fallback, scope, program, value => finish(active, value));
    }
    return (state, depth, raw, variables, slot) => {
      const literal = raw as Value | undefined;
      if (
        raw !== undefined &&
        !(
          variables !== undefined &&
          literal?.kind === Kind.Variable &&
          InputPlan.variable(variables, literal.name) === undefined
        )
      ) {
        return coerce(state, depth, raw, variables, slot);
      }
      if (cached !== undefined) return cached;
      if (internal && prepared.error) return state.fail(failure(prepared.error));

      const active = (state.defaults ??= new Set());
      if (active.has(definition)) return state.fail(failure('Input defaults form a cycle.'));
      active.add(definition);
      const program =
        options instanceof InputPlan && definition.kind === Kind.VariableDefinition
          ? options.program(definition)
          : undefined;
      if (depth >= maxDepth) return deferDefault(state, active, program);
      return finish(active, coerce(state, depth + 1, fallback, scope, program));
    };
  }

  function compileType(type: TypeRef): Coerce {
    return compile(typeStep(type));
  }

  function compileSlot(definition: Definition): Coerce {
    return compile(slotStep(definition));
  }

  function bindVariable(
    type: TypeRef,
    literal: Extract<Value, { kind: typeof Kind.Variable }>,
    omitted?: Bound,
  ) {
    const required = type.kind === Kind.NonNullType;
    const nullable = required ? type.type : type;
    if (nullable.kind !== Kind.ListType && inputType(schema, nullable) === undefined) {
      return bindFallback(type, literal);
    }
    const name = literal.name;
    return (variables: ValueMap) => {
      const value = InputPlan.variable(variables, name);
      if (value === undefined && omitted !== undefined) {
        return typeof omitted === 'function' ? omitted(variables) : omitted;
      }
      return required && value == null ? nullError() : success(value);
    };
  }

  function bindFallback(type: TypeRef, literal: Value): Bound {
    const coerce = compileType(type);
    return (variables: ValueMap) => coerce(literal, variables);
  }

  type Branch = {
    fields: readonly InputValueDefinition[] | undefined;
    length: number;
    child(index: number): Bound | Branch;
  };
  type Group = { fields: Branch['fields']; items: (Bound | Group)[] };

  function evaluate(root: Group, variables: ValueMap): CoercionResult {
    const stack: { group: Group; index: number; output: Record<string, unknown> | unknown[] }[] =
      [];
    let current: Bound | Group = root;
    for (;;) {
      while ('items' in current) {
        stack.push({ group: current, index: 0, output: current.fields ? map() : [] });
        current = current.items[0];
      }
      let result = typeof current === 'function' ? current(variables) : current;
      while (stack.length) {
        const frame = stack[stack.length - 1];
        const { group, index, output } = frame;
        if (!result.ok) result = atInput(result, group.fields?.[index].name ?? index);
        else {
          if (Array.isArray(output)) output.push(result.value);
          else if (result.value !== undefined) output[group.fields![index].name] = result.value;
          if (++frame.index < group.items.length) {
            current = group.items[frame.index];
            break;
          }
          result = success(finishInput(output));
        }
        stack.pop();
      }
      if (!stack.length) return result;
    }
  }

  function bindSlot(definition: Definition, literal: Value | undefined): Bound {
    const stack: { branch: Branch; group: Group }[] = [];
    let current = prepareSlot(definition, literal);
    for (;;) {
      while ('child' in current) {
        if (!current.length) {
          current = success(finishInput(current.fields ? map() : []));
          break;
        }
        stack.push({ branch: current, group: { fields: current.fields, items: [] } });
        current = current.child(0);
      }
      let result: Bound | Group = current;
      while (stack.length) {
        const { branch, group } = stack[stack.length - 1];
        const index = group.items.push(result);
        if (index < branch.length) {
          current = branch.child(index);
          break;
        }
        stack.pop();
        result = group.items.some(item => !('ok' in item)) ? group : evaluate(group, EMPTY_VALUES);
      }
      if (!stack.length) {
        return 'items' in result ? variables => evaluate(result, variables) : result;
      }
    }
  }

  function bindLiteral(type: TypeRef, literal: Value): Bound | Branch {
    const required = type.kind === Kind.NonNullType;
    const nullable = required ? type.type : type;
    const named = nullable.kind === Kind.ListType ? undefined : inputType(schema, nullable);
    if (nullable.kind !== Kind.ListType && named === undefined) return bindFallback(type, literal);
    if (literal.kind === Kind.Null) return required ? nullError() : nil;

    if (nullable.kind === Kind.ListType) {
      const item = nullable.type;
      if (literal.kind !== Kind.List) return bindFallback(type, literal);
      return {
        fields: undefined,
        length: literal.items.length,
        child(index) {
          const entry = literal.items[index];
          return entry.kind === Kind.Variable
            ? bindVariable(item, entry, item.kind === Kind.NonNullType ? nullError() : nil)
            : bindLiteral(item, entry);
        },
      };
    }

    if (named?.kind === Kind.InputObjectType) {
      const fields = named.fieldMap;
      if (literal.kind !== Kind.Object || named.isOneOf || fields.size !== named.fields.length) {
        return bindFallback(type, literal);
      }
      const supplied = new Map<string, Value>();
      for (const field of literal.fields) {
        if (supplied.has(field.name) || !fields.has(field.name)) return bindFallback(type, literal);
        supplied.set(field.name, field.value);
      }
      return {
        fields: named.fields,
        length: named.fields.length,
        child(index) {
          const field = named.fields[index];
          return prepareSlot(field, supplied.get(field.name));
        },
      };
    }
    return isPureLeaf(named)
      ? compileType(type)(literal, EMPTY_VALUES)
      : bindFallback(type, literal);
  }

  function isPureLeaf(named: InputType | undefined): boolean {
    if (named?.kind === Kind.EnumType) return true;
    return named?.kind === Kind.ScalarType && isBuiltin(named.name);
  }

  function prepareSlot(definition: Definition, literal: Value | undefined): Bound | Branch {
    const { type, defaultValue } = definition;
    if (literal !== undefined && literal.kind !== Kind.Variable) return bindLiteral(type, literal);
    if (defaultValue === null) {
      if (literal !== undefined) return bindVariable(type, literal);
      const nullable = type.kind === Kind.NonNullType ? type.type : type;
      if (nullable.kind !== Kind.ListType && inputType(schema, nullable) === undefined) {
        return compileType(type)(undefined);
      }
      return type.kind === Kind.NonNullType ? nullError() : absent;
    }
    const coerce = compileSlot(definition);
    const omitted = isPureLeaf(inputType(schema, type))
      ? coerce(undefined, EMPTY_VALUES)
      : () => coerce(undefined, EMPTY_VALUES);
    return literal === undefined ? omitted : bindVariable(type, literal, omitted);
  }

  return { compileType, compileSlot, bindSlot, slotStep };
}
