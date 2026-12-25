import { atInput } from '../result';
import {
  argumentLayout,
  compileArgumentCoercion as compileInternalArguments,
  coerceVariables,
  compileFieldInputs,
  compileVariableArguments,
  coerceVariableArguments,
  InputPlan,
  isConstant,
  isNullOneOfVariable,
  prepareDefault,
  completeDefault,
} from '../internal';
import { Kind, type TypeRef } from '@gqqql/ast';
import { parse, parseType, parseValue } from '@gqqql/query-parser';
import { parseWithFragmentArguments } from '@gqqql/query-parser/internal';
import { rootType, schemaFromSDL } from '@gqqql/schema/internal';
import { parseSchema } from '@gqqql/schema-parser';
import { describe, expect, it, vi } from 'vitest';
import {
  compileArgumentCoercion,
  compileInputCoercion,
  compileLeafResultCoercion,
  compileVariableCoercion,
  type CoercionOptions,
  type CoercionResult,
} from '../index';

const schema = schemaFromSDL(
  parseSchema(`
  scalar Opaque
  enum Color { RED BLUE }
  input Point { x: Int!, y: Int = 2, next: Point }
  input Group { points: [[Point!]], next: Group }
  input Mixed { first: Int!, value: Opaque, color: Color }
  input Choice @oneOf { point: Point, color: Color }
  input Keys { constructor: Int, __proto__: Int }
  type Query {
    sample(n: Int! = 4, points: [Point!], list: [Int], strict: [Int!], choice: Choice): Int
    invalidDefault(n: Int! = "bad"): Int
    mixed(input: Mixed, later: Int!): Int
    opaque(value: Opaque!): Opaque
    constants(point: Point = { x: 1 }, value: Opaque = "cached"): Opaque
    keys(value: Keys): Int
    group(point: Point, points: [[Point]], group: Group): Int
  }
`),
);

function plans(source: string, options?: CoercionOptions) {
  const operation = parse(source).definitions[0];
  if (operation.kind !== Kind.Operation) throw new Error('Expected an operation');
  const selection = operation.selectionSet.selections[0];
  if (selection.kind !== Kind.Field) throw new Error('Expected a field');
  const field = rootType(schema, 'query')!.fieldMap.get(selection.name)!;
  return {
    variables: compileVariableCoercion(schema, operation.variables, options),
    arguments: compileArgumentCoercion(schema, field.arguments, selection.arguments, options),
  };
}

function value<T>(result: CoercionResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function variableArguments(source: string) {
  const operation = parse(`{ f(${source}) }`).definitions[0];
  if (operation.kind !== Kind.Operation) throw new Error('Expected an operation');
  const field = operation.selectionSet.selections[0];
  if (field.kind !== Kind.Field) throw new Error('Expected a field');
  return field.arguments;
}

it.each([1, 4, 8, 9, 32, 64, 128])(
  'bounds name reads when compiling %i variable arguments',
  width => {
    const names = Array.from({ length: width }, (_, i) => 'a' + i);
    const local = schemaFromSDL(
      parseSchema('type Query { f(' + names.map(name => name + ': Int').join(' ') + '): Int }'),
    );
    const definitions = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
    for (const order of [names, [...names].reverse(), ['missing', ...names.slice(1)]]) {
      let reads = 0;
      const args = variableArguments(order.map(name => name + ': $v' + name).join(' ')).map(
        arg => ({
          ...arg,
          get name() {
            reads++;
            return arg.name;
          },
        }),
      );
      const slots = compileVariableArguments(local, definitions, args);
      if (order[0] === 'missing') expect(slots).toBeUndefined();
      else expect(slots).toEqual(names.map(name => [name, 'v' + name, false, undefined]));
      expect(reads).toBeLessThanOrEqual(width <= 8 ? width * width : width);
    }
  },
);

it.each([2, 10])('keeps the first matching argument and fallback paths at width %i', width => {
  const local = schemaFromSDL(parseSchema('type Query { f(a: Int! = 7): Int }'));
  const definition = rootType(local, 'query')!.fieldMap.get('f')!.arguments[0];
  const definitions = Array.from({ length: width }, () => definition);
  const args = variableArguments('a: $v ' + 'a: $other '.repeat(width - 1));
  const slots = compileVariableArguments(local, definitions, args)!;
  expect(slots).toEqual(definitions.map(() => ['a', 'v', true, 7]));
  expect(coerceVariableArguments(slots, { other: 5 })).toEqual({ ok: true, value: { a: 7 } });
  expect(coerceVariableArguments(slots, { v: 1 })).toEqual({ ok: true, value: { a: 1 } });
  expect(coerceVariableArguments(slots, { v: null })).toMatchObject({
    ok: false,
    error: { extensions: { inputPath: ['a'] } },
  });
  expect(compileVariableArguments(local, definitions, args.slice(1))).toBeUndefined();
  expect(
    compileVariableArguments(
      local,
      definitions,
      variableArguments('a: 1 ' + 'a: $v '.repeat(width - 1)),
    ),
  ).toBeUndefined();
});

describe('coercion plans', () => {
  it('matches bound arguments when reusing field inputs across aliases', () => {
    const definitions = rootType(schema, 'query')!.fieldMap.get('sample')!.arguments;
    const coerce = compileFieldInputs(schema, definitions);
    const operation = parse(`query($x: Int) {
      a: sample(n: $x, points: { x: 1, y: $x }, list: [0, $x], choice: { color: RED })
      b: sample(list: $x, n: 1, n: 2)
      c: sample(strict: [1, $x])
      d: sample(points: [{ x: 1 }, { x: $x }])
      e: sample(choice: { point: { x: 1 }, color: RED })
      f: sample(n: null)
      g: sample
    }`).definitions[0];
    if (operation.kind !== Kind.Operation) throw new Error('Expected query');
    for (const field of operation.selectionSet.selections) {
      if (field.kind !== Kind.Field) throw new Error('Expected field');
      const plan = compileArgumentCoercion(schema, definitions, field.arguments);
      const layout = argumentLayout(schema, definitions, field.arguments);
      for (const variables of [{}, { x: 7 }, { x: null }]) {
        const actual = coerce(field.arguments, variables);
        expect(actual).toEqual(plan.coerce(variables));
        expect(coerce(field.arguments, variables, layout)).toEqual(actual);
        if (actual.ok) {
          expect(Object.getPrototypeOf(actual.value)).toBeNull();
        }
      }
    }
  });

  it('matches ordinary binding across gaps, reordering and duplicate names at bit 31', () => {
    const names = Array.from({ length: 32 }, (_, i) => 'a' + i);
    const local = schemaFromSDL(
      parseSchema('type Query { f(' + names.map(name => name + ':Int').join(' ') + '):Int }'),
    );
    const definitions = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
    const coerce = compileFieldInputs(local, definitions);
    for (const source of [
      'a0:0 a1:1 a4:4 a7:7 a30:30 a31:31',
      'a0:0 a1:1 a4:4 a7:7 a31:31 a30:30',
      'a0:0 a1:1 a4:4 a7:7 a31:31 a31:42',
      'a0:0 a1:1 a4:4 unknown:99 a31:31',
    ]) {
      const args = variableArguments(source);
      const layout = argumentLayout(local, definitions, args);
      expect(coerce(args, {}, layout)).toEqual(
        compileArgumentCoercion(local, definitions, args).coerce({}),
      );
    }
  });

  it('keeps the ordinary input error for a structural String containing a lone surrogate', () => {
    const local = schemaFromSDL(parseSchema('type Query { f(s:String):String }'));
    const definitions = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
    const arg = variableArguments('s:"valid"')[0];
    const args = [{ ...arg, value: { kind: Kind.String, value: '\ud800', block: false } as const }];
    const coerce = compileFieldInputs(local, definitions);
    const result = coerce(args, {}, argumentLayout(local, definitions, args));
    expect(result).toEqual(coerce(args, {}));
    expect(result).toMatchObject({ ok: false, error: { extensions: { inputPath: ['s'] } } });
  });

  it.each(['[0, false]', '[0, null]', '[0, $missing]', '[0, [1]]', '[0, 2147483648]'])(
    'keeps the first ordinary coercion error for prepared strict list %s',
    list => {
      const definitions = rootType(schema, 'query')!.fieldMap.get('sample')!.arguments;
      const args = variableArguments(`choice:{} strict:${list}`);
      const layout = argumentLayout(schema, definitions, args);
      const result = compileFieldInputs(schema, definitions)(args, {}, layout);
      expect(result).toEqual(compileArgumentCoercion(schema, definitions, args).coerce({}));
      expect(result).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: ['strict', 1] } },
      });
    },
  );

  it.each([
    ['Int', '-0', -0, 3],
    ['Float', '0.25', 0.25, 1.5],
    ['String', '"hello"', 'hello', 'world'],
    ['Boolean', 'false', false, true],
    ['ID', '-0', '0', '42'],
  ] as const)(
    'binds prepared %s list items once and keeps indexed errors',
    (type, literal, expected, variable) => {
      const local = schemaFromSDL(
        parseSchema(
          `type Query { f(text:String, flag:Boolean, xs:[${type}], ys:[${type}!], tail:[${type}!]):Int }`,
        ),
      );
      const definitions = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
      const coerce = compileFieldInputs(local, definitions);
      const args = variableArguments(
        `tail:[$x,$y] flag:false xs:[${literal},$x,null,$missing] text:"ok" ys:[]`,
      );
      const layout = argumentLayout(local, definitions, args);
      const variables = { x: variable, y: variable };
      const first = value(coerce(args, variables, layout));
      expect(first).toEqual({
        text: 'ok',
        flag: false,
        xs: [expected, variable, null, null],
        ys: [],
        tail: [variable, variable],
      });
      expect(value(coerce(args, variables, layout)).xs).not.toBe(first.xs);
      const reads: string[] = [];
      const result = coerce(
        args,
        {
          get x() {
            reads.push('x');
            return variable;
          },
          get y() {
            reads.push('y');
            return null;
          },
        },
        layout,
      );
      expect(result).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: ['tail', 1] } },
      });
      expect(reads).toEqual(['x', 'x', 'y']);
    },
  );

  it('keeps dynamic literal input maps readonly, ordered and free of inherited keys', () => {
    const plan = plans('query($value: Int) { keys(value: { __proto__: $value, constructor: 2 }) }');
    const first = value(plan.arguments.coerce({ value: 3 })).value as object;
    const second = value(plan.arguments.coerce()).value as object;
    expect(Object.getPrototypeOf(first)).toBeNull();
    expect(Object.isFrozen(first)).toBe(process.env.NODE_ENV === 'development');
    expect(Object.keys(first)).toEqual(['constructor', '__proto__']);
    expect(JSON.stringify(first)).toBe('{"constructor":2,"__proto__":3}');
    expect(Object.keys(second)).toEqual(['constructor']);
  });

  it('uses the location default only for an omitted variable', () => {
    const plan = plans('query($n: Int) { sample(n: $n) }');
    expect(value(plan.arguments.coerce(value(plan.variables.coerce())))).toEqual({ n: 4 });
    expect(plan.arguments.coerce(value(plan.variables.coerce({ n: null })))).toMatchObject({
      ok: false,
      error: { extensions: { inputPath: ['n'] } },
    });
    expect(
      value(plan.arguments.coerce(value(plan.variables.coerce({ n: 7, unused: 123 })))),
    ).toEqual({ n: 7 });
  });

  it('combines variable and input-field defaults inside recursive inputs', () => {
    const plan = plans('query($y: Int = 3) { sample(points: {x: 0, y: $y, next: { x: 1 }}) }');
    expect(value(plan.arguments.coerce(value(plan.variables.coerce())))).toEqual({
      n: 4,
      points: [{ x: 0, y: 3, next: { x: 1, y: 2 } }],
    });
    expect(value(plan.arguments.coerce(value(plan.variables.coerce({ y: null }))))).toEqual({
      n: 4,
      points: [{ x: 0, y: null, next: { x: 1, y: 2 } }],
    });
  });

  it('reuses the readonly constant child when a sibling variable takes its location default', () => {
    const plan = plans(
      'query($y: Int) { sample(points: [{x: 1, next: {x: 2}, y: $y}]) }',
    ).arguments;
    const point = (variables: Record<string, unknown>) =>
      (value(plan.coerce(variables)).points as readonly { y: unknown; next: object }[])[0];
    const first = point({ y: 0 });
    const omitted = point({ y: undefined });
    expect([first.y, omitted.y, point({ y: null }).y]).toEqual([0, 2, null]);
    expect(omitted.next).toBe(first.next);
    expect(Object.isFrozen(first.next)).toBe(process.env.NODE_ENV === 'development');
  });

  it('preserves list positions for absent variables and checks required elements', () => {
    const plan = plans('query($n: Int) { sample(list: [1, $n]) }');
    expect(value(plan.arguments.coerce(value(plan.variables.coerce()))).list).toEqual([1, null]);
    const strict = plans('query($n: Int) { sample(strict: [1, $n]) }');
    expect(strict.arguments.coerce(value(strict.variables.coerce()))).toMatchObject({
      ok: false,
      error: { extensions: { inputPath: ['strict', 1] } },
    });
    expect(value(compileInputCoercion(schema, parseType('[[Int]]')).coerceInput(3))).toEqual([[3]]);
    const list = compileInputCoercion(schema, parseType('[Int]'));
    expect(value(list.coerceLiteral(parseValue('1')))).toEqual([1]);
    expect(value(list.coerceLiteral(parseValue('[1, $n]')))).toEqual([1, null]);
    expect(value(list.coerceInput([1, , 3]))).toEqual([1, null, 3]);
  });

  it('reads each list variable once and keeps missing items distinct from an absent list', () => {
    const list = compileInputCoercion(schema, parseType('[[Int]]'));
    const read = vi.fn(() => 7);
    const variables = Object.defineProperty({}, 'n', { get: read });
    expect(value(list.coerceLiteral(parseValue('[[$n, $missing], $missing]'), variables))).toEqual([
      [7, null],
      null,
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(value(list.coerceLiteral(parseValue('$missing'), variables))).toBeUndefined();
    const required = compileInputCoercion(schema, parseType('[[Int!]]'));
    for (const vars of [{}, { n: null }, { n: undefined }, Object.create({ n: 1 })]) {
      expect(required.coerceLiteral(parseValue('[[1, $n]]'), vars)).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: [0, 1] } },
      });
    }
  });

  it('binds already coerced variables through nested lists and fields without compiling raw inputs', () => {
    const scalars = new Map();
    const get = vi.spyOn(scalars, 'get');
    const plan = plans(
      '{ group(point: $p, points: [[$p, $missing], $row], group: {points: [[$p]]}) }',
      { scalars },
    ).arguments;
    const p = { x: 1, y: 2 };
    const row = [p];
    const result = value(plan.coerce({ p, row })) as {
      point: unknown;
      points: unknown[][];
      group: { points: unknown[][] };
    };
    expect(result.point).toBe(p);
    expect(result.points[0][0]).toBe(p);
    expect(result.points[0][1]).toBeNull();
    expect(result.points[1]).toBe(row);
    expect(result.group.points[0][0]).toBe(p);
    for (const variables of [{}, { p: null }]) {
      expect(plan.coerce(variables)).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: ['group', 'points', 0, 0] } },
      });
    }
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects non-input references even when a variable supplies the value', () => {
    const operation = parse('query($bad: Query) { group(bad: $p) }').definitions[0];
    if (operation.kind !== Kind.Operation) throw new Error('Expected an operation');
    const field = operation.selectionSet.selections[0];
    if (field.kind !== Kind.Field) throw new Error('Expected a field');
    for (const args of [field.arguments, []]) {
      const plan = compileArgumentCoercion(schema, operation.variables, args);
      expect(plan.coerce({ p: 1 })).toMatchObject({
        ok: false,
        error: { message: 'Unknown input type "Query".', extensions: { inputPath: ['bad'] } },
      });
    }
  });

  it('checks mapped OneOf variable members before returning variables without changing native values', () => {
    const op = parse('query($x: Choice = {color: RED}) { sample(choice: $x) }').definitions[0];
    if (op.kind !== Kind.Operation) throw new Error('Expected operation');
    const options = {
      [isNullOneOfVariable]: (type: TypeRef, value: unknown) =>
        type.kind === Kind.NamedType && value === 'RED',
    };
    for (const raw of [{}, { x: { color: 'RED' } }]) {
      expect(coerceVariables(schema, op.variables, raw, options)).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: ['x', 'color'] } },
      });
      expect(value(coerceVariables(schema, op.variables, raw))).toEqual({ x: { color: 'RED' } });
    }
    const valid = { x: { color: 'BLUE' } };
    expect(value(coerceVariables(schema, op.variables, valid, options))).toEqual(valid);
  });

  it('checks OneOf before and after substitution', () => {
    const plan = plans('query($color: Color) { sample(choice: { color: $color }) }');
    for (const raw of [{}, { color: null }]) {
      expect(plan.arguments.coerce(value(plan.variables.coerce(raw)))).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: ['choice', 'color'] } },
      });
    }
    expect(
      value(plan.arguments.coerce(value(plan.variables.coerce({ color: 'BLUE' })))).choice,
    ).toEqual({ color: 'BLUE' });
    const input = compileInputCoercion(schema, parseType('Choice'));
    for (const raw of [{}, { color: null }, { color: 'RED', point: { x: 1 } }, { extra: 'RED' }]) {
      expect(input.coerceInput(raw).ok).toBe(false);
    }
    expect(input.coerceLiteral(parseValue('{ color: "RED" }')).ok).toBe(false);
    expect(input.coerceLiteral(parseValue('{ color: RED, color: BLUE }')).ok).toBe(false);
  });

  it('treats undefined OneOf entries as omitted without treating null as omitted', () => {
    const input = compileInputCoercion(schema, parseType('Choice'));
    expect(
      value(input.coerceInput({ color: 'RED', point: undefined, unknown: undefined })),
    ).toEqual({ color: 'RED' });
    expect(input.coerceInput({ color: undefined, point: undefined }).ok).toBe(false);
    expect(input.coerceInput({ color: 'RED', point: null }).ok).toBe(false);
    expect(input.coerceInput({ color: 'RED', unknown: 1 }).ok).toBe(false);
  });

  it('reads only own input properties and retains GraphQL names used by JavaScript prototypes', () => {
    const input = compileInputCoercion(schema, parseType('Keys'));
    expect(value(input.coerceInput({}))).toEqual({});
    const keys = value(input.coerceInput(JSON.parse('{"constructor":1,"__proto__":2}')));
    expect(Object.getPrototypeOf(keys)).toBe(null);
    expect(Object.hasOwn(keys as object, '__proto__')).toBe(true);
    expect(
      value(plans('query($constructor: Int) { sample(n: $constructor) }').variables.coerce({})),
    ).toEqual({});
  });

  it('preserves internal scalar values across variable substitution and keeps hook failures', () => {
    const internal = { value: 'parsed' };
    const cause = new Error('invalid opaque value');
    const coerceInput = vi.fn(() => internal);
    const coerceLiteral = vi.fn(() => {
      throw cause;
    });
    const options: CoercionOptions = {
      scalars: new Map([['Opaque', { coerceInput, coerceLiteral }]]),
    };
    const variable = plans('query($x: Opaque!) { opaque(value: $x) }', options);
    const variables = value(variable.variables.coerce({ x: 'raw' }));
    expect(value(variable.arguments.coerce(variables)).value).toBe(internal);
    expect(coerceInput).toHaveBeenCalledTimes(1);
    expect(coerceLiteral).toHaveBeenCalledTimes(0);
    expect(plans('{ opaque(value: "bad") }', options).arguments.coerce()).toMatchObject({
      ok: false,
      error: { cause },
    });
  });

  it('associates only completed default containers with their original occurrence', () => {
    const local = schemaFromSDL(
      parseSchema('input Box { n: Int } type Query { f(x: Box = {n:0}): Int }'),
    );
    const args = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
    const complete = vi.fn();
    const prepared = { ...args[0].defaultValue! };
    const options = {
      [prepareDefault]: () => prepared,
      [completeDefault]: complete,
    };
    const plan = compileInternalArguments(local, args, variableArguments('x: $x'), options);
    expect(complete).not.toHaveBeenCalled();
    expect(value(plan.coerce({ x: { n: 5 } })).x).toEqual({ n: 5 });
    expect(complete).not.toHaveBeenCalled();
    const first = value(plan.coerce({})).x;
    expect(value(plan.coerce({})).x).toBe(first);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0]).toBe(args[0].defaultValue);
    expect(complete.mock.calls[0][1]).toBe(first);
    expect(complete.mock.calls[0][2]).toBe(prepared);
  });

  it('prepares schema default occurrences without changing variable or request literals', () => {
    const local = schemaFromSDL(
      parseSchema('scalar Token type Query { f(x: Token = true, y: Token = true): Int }'),
    );
    const args = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
    const shared = args[0].defaultValue;
    expect(args[1].defaultValue).toBe(shared);
    const coerceLiteral = vi.fn((node: unknown) => node);
    const options = {
      scalars: new Map([['Token', { coerceLiteral }]]),
      [completeDefault]: vi.fn(),
      [prepareDefault]: vi.fn((definition, literal) => {
        expect(args).toContain(definition);
        expect(literal).toBe(shared);
        return { ...literal };
      }),
    };
    const plan = compileInternalArguments(local, args, [], options);
    expect(coerceLiteral).not.toHaveBeenCalled();
    const first = value(plan.coerce());
    expect(first.x).toEqual(shared);
    expect(first.x).not.toBe(shared);
    expect(first.y).not.toBe(first.x);
    expect(options[completeDefault]).not.toHaveBeenCalled();
    expect(value(plan.coerce()).x).toBe(first.x);
    expect(args[0].defaultValue).toBe(shared);
    const explicit = compileInternalArguments(
      local,
      args,
      variableArguments('x: true, y: true'),
      options,
    );
    expect(value(explicit.coerce()).x).toBe(shared);
    const op = parse('query($x: Token = true) { f(x: $x) }').definitions[0];
    if (op.kind !== Kind.Operation) throw new Error('Expected operation');
    expect(value(coerceVariables(local, op.variables, {}, options)).x).toBe(shared);
  });

  it('isolates prepared scalar defaults from ordinary non-null coercion', () => {
    const local = schemaFromSDL(
      parseSchema('scalar Token type Query { f(x: Token! = true): Int }'),
    );
    const args = rootType(local, 'query')!.fieldMap.get('f')!.arguments;
    const scalars = new Map([['Token', { coerceLiteral: () => null }]]);
    const options = {
      scalars,
      [prepareDefault]: (
        _definition: unknown,
        literal: NonNullable<(typeof args)[0]['defaultValue']>,
      ) => literal,
    };
    expect(compileInternalArguments(local, args, [], { scalars }).coerce().ok).toBe(false);
    expect(value(compileInternalArguments(local, args, [], options).coerce()).x).toBeNull();
    for (const raw of ['true', 'null']) {
      const explicit = compileInternalArguments(
        local,
        args,
        variableArguments('x: ' + raw),
        options,
      );
      expect(explicit.coerce().ok).toBe(false);
    }
    const op = parse('query($x: Token! = true) { f(x: $x) }').definitions[0];
    if (op.kind !== Kind.Operation) throw new Error('Expected operation');
    expect(coerceVariables(local, op.variables, {}, options).ok).toBe(false);
  });

  it('reuses constant and default coercion across evaluations', () => {
    const coerceLiteral = vi.fn(() => Symbol('internal'));
    const options = { scalars: new Map([['Opaque', { coerceLiteral }]]) };
    const plan = plans('{ constants }', options).arguments;
    const first = value(plan.coerce());
    expect(value(plan.coerce())).toBe(first);
    expect(first.point).toEqual({ x: 1, y: 2 });
    expect(Object.isFrozen(first.point)).toBe(process.env.NODE_ENV === 'development');
    expect(coerceLiteral).toHaveBeenCalledTimes(1);
  });

  it('retains lazy scalar hooks and error order inside mixed literals', () => {
    const coerceLiteral = vi.fn((literal, variables) => ({ literal, variables }));
    const options = { scalars: new Map([['Opaque', { coerceLiteral }]]) };
    const plan = plans(
      'query($n: Int) { mixed(input: {color: RED, value: {nested: $n}, first: $n}, later: 1) }',
      options,
    ).arguments;
    expect(coerceLiteral).not.toHaveBeenCalled();
    expect(plan.coerce()).toMatchObject({
      ok: false,
      error: { extensions: { inputPath: ['input', 'first'] } },
    });
    expect(coerceLiteral).not.toHaveBeenCalled();

    for (const n of [2, 3]) {
      const variables = { n };
      expect(value(plan.coerce(variables)).input).toMatchObject({ first: n, color: 'RED' });
      expect(coerceLiteral.mock.lastCall?.[0]).toEqual(parseValue('{nested: $n}'));
      expect(coerceLiteral.mock.lastCall?.[1]).toBe(variables);
    }
    expect(coerceLiteral).toHaveBeenCalledTimes(2);

    const invalid = plans(
      'query($n: Int) { mixed(input: {first: $n, value: "token", color: "RED"}, later: false) }',
      options,
    ).arguments;
    expect(coerceLiteral).toHaveBeenCalledTimes(2);
    for (const n of [2, 3]) {
      expect(invalid.coerce({ n })).toMatchObject({
        ok: false,
        error: {
          message: 'Expected an enum value of type "Color".',
          extensions: { inputPath: ['input', 'color'] },
        },
      });
    }
    expect(coerceLiteral).toHaveBeenCalledTimes(4);
  });

  it('finds variables at the bottom of deeply nested lists', () => {
    for (const leaf of ['1', '$x']) {
      let literal = parseValue(leaf);
      for (let i = 0; i < 12000; i++) literal = { kind: Kind.List, items: [literal] };
      expect(isConstant(literal)).toBe(leaf === '1');
    }
  });

  it('binds and evaluates deeply nested list items with live variables', () => {
    const depth = 12000;
    const type = '['.repeat(depth) + 'Int!' + ']'.repeat(depth);
    const schema = schemaFromSDL(parseSchema('type Query { f(x: ' + type + '): Int }'));
    const field = rootType(schema, 'query')!.fieldMap.get('f')!;
    let nested = parseValue('$x');
    for (let i = 1; i < depth; i++) nested = { kind: Kind.List, items: [nested] };
    const literal = { kind: Kind.List, items: [parseValue('$missing'), nested] } as const;
    const plan = compileArgumentCoercion(schema, field.arguments, [
      { kind: Kind.Argument, name: 'x', value: literal },
    ]);
    for (const x of [1, 2]) {
      const list = value(plan.coerce({ x })).x as unknown[];
      expect(list[0]).toBeNull();
      let item = list[1];
      for (let i = 1; i < depth; i++) item = (item as unknown[])[0];
      expect(item).toBe(x);
    }
    const result = plan.coerce();
    expect(!result.ok && result.error.extensions?.inputPath).toHaveLength(depth + 1);
  });

  it('passes current variables to a constant scalar child of a mixed input', () => {
    const options: CoercionOptions = {
      scalars: new Map([['Opaque', { coerceLiteral: (_, variables) => variables.n }]]),
    };
    const plan = plans(
      'query($n: Int) { mixed(input: { first: $n, value: "token" }, later: 1) }',
      options,
    );
    for (const n of [2, 3]) {
      expect(value(plan.arguments.coerce({ n })).input).toEqual({ first: n, value: n });
    }
  });

  it('reports an invalid prepared default only when the variable is omitted', () => {
    const plan = plans('query($n: Int) { invalidDefault(n: $n) }').arguments;
    expect(value(plan.coerce({ n: 1 }))).toEqual({ n: 1 });
    expect(plan.coerce()).toMatchObject({
      ok: false,
      error: {
        message: 'Expected an input value of type "Int".',
        extensions: { inputPath: ['n'] },
      },
    });
    expect(plan.coerce({ n: null })).toMatchObject({
      ok: false,
      error: { message: 'Expected a non-null input value.', extensions: { inputPath: ['n'] } },
    });
  });

  it('checks recursive defaults only when the variable is omitted', () => {
    const recursive = schemaFromSDL(
      parseSchema(`
      input Loop { child: Loop = {} }
      type Query { loop(input: Loop = {}): Int }
    `),
    );
    const field = rootType(recursive, 'query')!.fieldMap.get('loop')!;
    const plan = compileArgumentCoercion(recursive, field.arguments, [
      { kind: Kind.Argument, name: 'input', value: parseValue('$x') },
    ]);
    const x = { child: null };
    expect(value(plan.coerce({ x })).input).toBe(x);
    expect(plan.coerce()).toMatchObject({
      ok: false,
      error: {
        message: 'Input defaults form a cycle.',
        extensions: { inputPath: ['input', 'child', 'child'] },
      },
    });
    expect(value(plan.coerce({ x: null })).input).toBeNull();
  });

  it('checks invalid constants and required variables in list and singleton literals', () => {
    const invalid = plans('query($n: Int) { sample(points: {x: "bad", y: $n}) }').arguments;
    expect(invalid.coerce({ n: 1 })).toMatchObject({
      ok: false,
      error: {
        message: 'Expected an input value of type "Int".',
        extensions: { inputPath: ['points', 0, 'x'] },
      },
    });
    const strict = plans('query($n: Int) { sample(strict: [$n, false]) }').arguments;
    for (const variables of [{}, { n: null }]) {
      expect(strict.coerce(variables)).toMatchObject({
        ok: false,
        error: { extensions: { inputPath: ['strict', 0] } },
      });
    }
    expect(strict.coerce({ n: 1 })).toMatchObject({
      ok: false,
      error: { extensions: { inputPath: ['strict', 1] } },
    });
  });

  it('reuses structural coercers without trusting new raw variables or sharing scalar registries', () => {
    const first = plans('query($points: [Point!]) { sample(points: $points) }').variables;
    const second = plans('query($p: Point) { sample(points: $p) }').variables;
    expect(value(first.coerce({ points: { x: 1, next: { x: 4 } } }))).toEqual({
      points: [{ x: 1, y: 2, next: { x: 4, y: 2 } }],
    });
    expect(second.coerce({ p: { x: 1, next: { x: false } } })).toMatchObject({
      ok: false,
      error: { extensions: { inputPath: ['p', 'next', 'x'] } },
    });
    const type = parseType('Opaque');
    const one = compileInputCoercion(schema, type, {
      scalars: new Map([['Opaque', { coerceInput: () => 1 }]]),
    });
    const two = compileInputCoercion(schema, type, {
      scalars: new Map([['Opaque', { coerceInput: () => 2 }]]),
    });
    expect(value(one.coerceInput('first'))).toBe(1);
    expect(value(two.coerceInput('second'))).toBe(2);
    expect(compileInputCoercion(schema, type).coerceInput('unregistered').ok).toBe(false);
  });

  it('checks result strings and IDs without changing valid Unicode or integer IDs', () => {
    for (const name of ['String', 'ID']) {
      const scalar = schema.types.get(name);
      if (scalar?.kind !== Kind.ScalarType) throw new Error('Missing scalar type ' + name);
      const output = compileLeafResultCoercion(scalar);
      for (const raw of ['', 'ascii', '\u00e9\u{1f642}'.repeat(2048), 'a\udbff\udfffz']) {
        expect(value(output.coerce(raw))).toBe(raw);
      }
      for (const raw of ['\ud800', '\udc00', 'a\ud800z', '\udc00\ud800']) {
        expect(output.coerce(raw)).toMatchObject({
          ok: false,
          error: { message: `Expected a result value of type "${name}".` },
        });
      }
      if (name === 'ID') {
        for (const [raw, expected] of [
          [-0, '0'],
          [1e21, '1000000000000000000000'],
          [9007199254740993n, '9007199254740993'],
        ] as const) {
          expect(value(output.coerce(raw))).toBe(expected);
        }
        expect(output.coerce(1.5).ok).toBe(false);
      } else {
        expect(output.coerce(1).ok).toBe(false);
      }
    }
  });

  it('reports errors for invalid input and result leaves', () => {
    expect(compileInputCoercion(schema, parseType('Int')).coerceInput(2147483648).ok).toBe(false);
    expect(compileInputCoercion(schema, parseType('String')).coerceInput('\ud800').ok).toBe(false);
    const id = compileInputCoercion(schema, parseType('ID'));
    expect(value(id.coerceLiteral(parseValue('9007199254740993')))).toBe('9007199254740993');
    expect(id.coerceLiteral(parseValue('4.0')).ok).toBe(false);
    const float = schema.types.get('Float');
    const color = schema.types.get('Color');
    const opaque = schema.types.get('Opaque');
    if (
      float?.kind !== Kind.ScalarType ||
      color?.kind !== Kind.EnumType ||
      opaque?.kind !== Kind.ScalarType
    ) {
      throw new Error('Missing leaf types');
    }
    expect(compileLeafResultCoercion(float).coerce(Infinity).ok).toBe(false);
    expect(compileLeafResultCoercion(color).coerce('missing').ok).toBe(false);
    expect(value(compileLeafResultCoercion(color).coerce('RED'))).toBe('RED');
    const result = compileLeafResultCoercion(opaque, {
      scalars: new Map([['Opaque', { coerceResult: raw => ({ serialized: String(raw) }) }]]),
    });
    expect(value(result.coerce(7))).toEqual({ serialized: '7' });
  });

  it('accepts enum names as variable strings but requires enum literals for defaults', () => {
    const operation = parse(`query(
      $optional: Color, $empty: Color = null, $required: Color! = RED, $color: Color = "BLUE"
    ) { sample }`).definitions[0];
    if (operation.kind !== Kind.Operation) throw new Error('Expected an operation');
    const coerce = (raw: Record<string, unknown>) =>
      coerceVariables(schema, operation.variables, raw);
    const result = value(coerce({ color: 'BLUE' }));
    expect(result).toEqual({ empty: null, required: 'RED', color: 'BLUE' });
    expect(Object.hasOwn(result, 'optional')).toBe(false);
    expect(value(coerce({ color: null })).color).toBeNull();
    expect(coerce({ required: null })).toMatchObject({
      ok: false,
      error: {
        message: 'Expected a non-null input value.',
        extensions: { inputPath: ['required'] },
      },
    });
    for (const raw of [{}, { color: 'GREEN' }, { color: parseValue('BLUE') }]) {
      expect(coerce(raw)).toMatchObject({
        ok: false,
        error: {
          message: 'Expected an enum value of type "Color".',
          extensions: { inputPath: ['color'] },
        },
      });
    }
  });

  it('matches compiled variable coercion for built-in scalars, defaults, __proto__, and complex inputs', () => {
    const source = `query Q(
      $i: Int! = 7,
      $f: Float = 1.5,
      $s: String = null,
      $b: Boolean! = true,
      $id: ID,
      $__proto__: Int,
      $color: Color = RED,
      $point: Point,
      $opaque: Opaque
    ) { sample }`;
    const operation = parse(source).definitions[0];
    if (operation.kind !== Kind.Operation) throw new Error('Expected an operation');
    const options: CoercionOptions = {
      scalars: new Map([['Opaque', { coerceInput: raw => `v:${String(raw)}` }]]),
    };
    const compiled = compileVariableCoercion(schema, operation.variables, options);
    const cases: (Record<string, unknown> | undefined)[] = [
      undefined,
      {},
      {
        i: 42,
        f: 2.25,
        s: 'ok',
        b: false,
        id: 9n,
        ['__proto__']: 3,
        color: 'BLUE',
        point: { x: 1 },
        opaque: 'x',
      },
      { i: null },
      { i: 1.5 },
      { s: '\ud800' },
      { b: 'yes' },
      { f: Infinity },
      { id: true },
      { id: 123 },
      { color: 'INVALID' },
      { point: { x: 'bad' } },
    ];
    for (const raw of cases) {
      const expected = compiled.coerce(raw);
      const actual = coerceVariables(schema, operation.variables, raw, options);
      expect(actual).toEqual(expected);
      if (actual.ok) {
        expect(Object.getPrototypeOf(actual.value)).toBeNull();
        expect(Object.isFrozen(actual.value)).toBe(false);
        expect(Object.isFrozen(value(expected))).toBe(process.env.NODE_ENV === 'development');
      }
    }
    const protoCase = coerceVariables(
      schema,
      operation.variables,
      Object.assign(Object.create(null), { ['__proto__']: 5 }),
      options,
    );
    expect(protoCase.ok).toBe(true);
    if (protoCase.ok) {
      expect(Object.getPrototypeOf(protoCase.value)).toBeNull();
      expect(Object.hasOwn(protoCase.value, '__proto__')).toBe(true);
      expect(protoCase.value['__proto__']).toBe(5);
    }
  });
});

it('compiles foreign input types from visible OneOf applications and enum values', () => {
  const choice = schema.types.get('Choice'),
    color = schema.types.get('Color');
  if (choice?.kind !== Kind.InputObjectType || color?.kind !== Kind.EnumType)
    throw new Error('Expected Choice and Color');
  const types = new Map(schema.types)
    .set('Choice', { ...choice, isOneOf: false })
    .set('Color', { ...color, values: [color.values[0]] });
  const copy = { ...schema, types };
  expect(compileInputCoercion(copy, parseType('Choice')).coerceInput({}).ok).toBe(false);
  expect(compileInputCoercion(copy, parseType('Color')).coerceInput('BLUE').ok).toBe(false);
  const operation = parse('query($choice: Choice) { sample(choice: {}) }').definitions[0];
  if (operation.kind !== Kind.Operation) throw new Error('Expected operation');
  const field = operation.selectionSet.selections[0];
  if (field.kind !== Kind.Field) throw new Error('Expected sample');
  const args = rootType(schema, 'query')!.fieldMap.get('sample')!.arguments;
  expect(compileVariableCoercion(copy, operation.variables).coerce({ choice: {} }).ok).toBe(false);
  expect(compileArgumentCoercion(copy, args, field.arguments).coerce().ok).toBe(false);
  expect(compileInputCoercion(schema, parseType('Color')).coerceInput('BLUE').ok).toBe(true);
});

it('keeps nested input failure paths independent when a plan is reused', () => {
  const plan = compileInputCoercion(schema, parseType('Group'));
  const child = { points: [[{ x: 'bad' }]] };
  let group: object = child;
  for (let i = 0; i < 128; i++) group = { next: group };
  const deep = plan.coerceInput(group);
  const shallow = plan.coerceInput(child);
  const tail = ['points', 0, 0, 'x'];
  expect(shallow).toMatchObject({ ok: false, error: { extensions: { inputPath: tail } } });
  expect(JSON.parse(JSON.stringify(deep)).error.extensions.inputPath).toEqual([
    ...Array(128).fill('next'),
    ...tail,
  ]);
});

it('isolates recursive input checks when a getter starts another coercion', () => {
  const outer = compileInputCoercion(schema, parseType('Group'));
  const inner = compileInputCoercion(schema, parseType('Group'));
  let nested: CoercionResult | undefined;
  let entered = false;
  const input = {
    get next() {
      if (!entered) {
        entered = true;
        nested = inner.coerceInput(this);
      }
      return null;
    },
  };
  const expected = { ok: true, value: { next: null } };
  expect(outer.coerceInput(input)).toEqual(expected);
  expect(nested).toEqual(expected);
});

it('releases active input ancestors after cycles and throwing getters', () => {
  const plan = compileInputCoercion(schema, parseType('Group'));
  const cycle: { next?: object } = {};
  cycle.next = cycle;
  expect(plan.coerceInput(cycle)).toMatchObject({
    ok: false,
    error: { extensions: { inputPath: ['next'] } },
  });
  let throws = true;
  const input = {
    get next() {
      if (throws) throw new Error('read failed');
      return null;
    },
  };
  expect(() => plan.coerceInput(input)).toThrow('read failed');
  throws = false;
  expect(plan.coerceInput(input)).toMatchObject({ ok: true, value: { next: null } });
});

it('tracks cycles through list wrappers without rejecting shared siblings', () => {
  const nested = schemaFromSDL(
    parseSchema('input Node { children: [[Node!]!] } type Query { f: Int }'),
  );
  const plan = compileInputCoercion(nested, parseType('Node'));
  const parent: { children: object[][] } = { children: [[]] };
  parent.children[0].push(parent);
  expect(plan.coerceInput(parent)).toMatchObject({
    ok: false,
    error: { message: 'Input values form a cycle.', extensions: { inputPath: ['children', 0, 0] } },
  });
  const child = {};
  expect(value(plan.coerceInput({ children: [[child, child]] }))).toEqual({ children: [[{}, {}]] });
});

it('wraps singleton values and reports each list index across suspended coercion', () => {
  const depth = 64;
  const plan = compileInputCoercion(
    schema,
    parseType('['.repeat(depth) + 'Int' + ']'.repeat(depth)),
  );
  let item = value(plan.coerceInput(7));
  for (let i = 0; i < depth; i++) {
    if (!Array.isArray(item) || item.length !== 1) throw new Error('Missing list at depth ' + i);
    item = item[0];
  }
  expect(item).toBe(7);
  expect(plan.coerceInput('bad')).toMatchObject({
    error: { extensions: { inputPath: Array(depth).fill(0) } },
  });
});

it('resumes deep lists and objects in order without replaying earlier fields', () => {
  const nested = schemaFromSDL(
    parseSchema('input Node { id: Int children: [Node!] tail: Int = 7 } type Query { f: Int }'),
  );
  const plan = compileInputCoercion(nested, parseType('Node'));
  let reads = 0;
  let input: object = { id: 0 };
  for (let i = 1; i <= 4000; i++) {
    input = {
      get id() {
        reads++;
        return i;
      },
      children: [input, { id: -i }],
    };
  }
  interface Node {
    id: number;
    tail: number;
    children: Node[];
  }
  let node = value(plan.coerceInput(input)) as Node;
  expect(reads).toBe(4000);
  for (let i = 4000; i > 0; i--) {
    if (node.id !== i || node.tail !== 7 || node.children[1].id !== -i)
      throw new Error('Unexpected node ' + i);
    node = node.children[0];
  }
  expect(node).toEqual({ id: 0, tail: 7 });
});

it('unwinds a deep omitted default cycle on repeated evaluations', () => {
  const types = Array.from(
    { length: 100 },
    (_, i) => 'input T' + i + ' { next: T' + ((i + 1) % 100) + ' = {} }',
  );
  const nested = schemaFromSDL(parseSchema(types.join(' ') + ' type Query { f: Int }'));
  const plan = compileInputCoercion(nested, parseType('T0'));
  for (let i = 0; i < 2; i++) {
    const result = plan.coerceInput({});
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: 'Input defaults form a cycle.',
        extensions: { inputPath: Array(101).fill('next') },
      },
    });
  }
});

it('isolates active defaults when a scalar hook starts an independent coercion', () => {
  const local = schemaFromSDL(
    parseSchema('scalar Token input Config { key: Token = "x" } type Query { f: Int }'),
  );
  let nested: CoercionResult | undefined;
  let entered = false;
  function coerceLiteral() {
    if (!entered) {
      entered = true;
      nested = plan.coerceInput({});
    }
    return 'token';
  }
  const plan = compileInputCoercion(local, parseType('Config'), {
    scalars: new Map([['Token', { coerceLiteral }]]),
  });
  const expected = { ok: true, value: { key: 'token' } };
  expect(plan.coerceInput({})).toEqual(expected);
  expect(nested).toEqual(expected);
});

it('keeps field slots independent when two arguments use the same variable', () => {
  const local = schemaFromSDL(
    parseSchema('input Config { n: Int } type Query { f(a: Config b: Config): Int }'),
  );
  const coerce = compileFieldInputs(local, rootType(local, 'query')!.fieldMap.get('f')!.arguments);
  const operation = parse('query($x: Config) { f(a: $x b: $x) }').definitions[0];
  if (operation.kind !== Kind.Operation) throw new Error('Expected operation');
  const field = operation.selectionSet.selections[0];
  if (field.kind !== Kind.Field) throw new Error('Expected field');
  const x = { n: 1 };
  const args = value(coerce(field.arguments, { x }));
  expect(args.a).toBe(x);
  expect(args.b).toBe(x);
});

it('retains list indices on failures below the recursion bound', () => {
  const local = schemaFromSDL(
    parseSchema('input Node { children: [Node!] n: Int } type Query { f: Int }'),
  );
  const plan = compileInputCoercion(local, parseType('Node'));
  let node: object = { n: 'bad' };
  for (let i = 0; i < 100; i++) node = { children: [{ n: i }, node] };
  const path = Array.from({ length: 100 }, () => ['children', 1]).flat();
  expect(plan.coerceInput(node)).toMatchObject({
    ok: false,
    error: { extensions: { inputPath: [...path, 'n'] } },
  });
});

it('preserves extensions alongside the lazy input path', () => {
  const cause = { ok: false, error: { message: 'bad', extensions: { code: 'BAD' } } } as const;
  expect(atInput(atInput(cause, 0), 'items').error.extensions).toEqual({
    code: 'BAD',
    inputPath: ['items', 0],
  });
});

it('compares equal fragment arguments by content without opening custom scalars', () => {
  const plan = new InputPlan();
  const operation = {};
  const document = parseWithFragmentArguments(
    'fragment F($first: Opaque $p: Point $g: [[Point!]] $o: Opaque $n: Float) on Query { f }',
  );
  const fragment = document.definitions[0];
  if (fragment.kind !== Kind.Fragment) throw new Error('Expected fragment');
  const scope = (locals: Record<string, unknown>, values = operation) =>
    plan.fragmentScope(fragment.variables, values, locals);
  const opaque = () => ({
    get value() {
      throw new Error('opened');
    },
  });
  const shared = opaque();
  const both = (value: object) => ({ first: value, p: value });
  const repeated = () => {
    let point: Record<string, unknown> = { x: 1 };
    for (let i = 0; i < 2000; i++) point = { x: i, next: point };
    return { g: [[point, point], [point]] };
  };
  for (const [left, right] of [
    [{ n: NaN }, { n: NaN }],
    [{ p: { x: 1, next: { x: 2 } } }, { p: { x: 1, next: { x: 2 } } }],
    [{ o: shared }, { o: shared }],
    [repeated(), repeated()],
  ]) {
    expect(InputPlan.same(schema, scope(left), scope(right))).toBe(true);
  }
  for (const [left, right] of [
    [{ n: 0 }, { n: -0 }],
    [{ n: null }, {}],
    [{ p: { x: 1 } }, { p: null }],
    [{ p: { x: 1 } }, { p: { x: 1, next: null } }],
    [{ g: [[{ x: 1 }]] }, { g: [[{ x: 1 }], []] }],
    [{ o: opaque() }, { o: opaque() }],
    [both({ x: 1 }), both({ x: 1 })],
  ]) {
    expect(InputPlan.same(schema, scope(left), scope(right))).toBe(false);
    expect(InputPlan.same(schema, scope(right), scope(left))).toBe(false);
  }
  expect(InputPlan.same(schema, scope({ n: 1 }), scope({ n: 1 }, {}))).toBe(false);
  expect(InputPlan.same(schema, undefined, undefined)).toBe(true);
});
