import { expect, test } from 'vitest';
import { Kind } from '@gqqql/ast';
import type { Field, Node, SchemaDocument, StringValue } from '@gqqql/ast';
import { print } from '../index';
import { projectedScalar } from '../internal';

const string = (value: string, block = false): StringValue => ({ kind: Kind.String, value, block });
const textType = { kind: Kind.NamedType, name: 'String' } as const;
const requiredText = { kind: Kind.NonNullType, type: textType } as const;
const list = { kind: Kind.ListType, type: textType } as const;
const requiredItems = { kind: Kind.ListType, type: requiredText } as const;
const emptySet = { kind: Kind.SelectionSet, selections: [] } as const;
const directive = { kind: Kind.Directive, name: 'marker', arguments: [] } as const;

function field(value: StringValue): Field {
  return {
    kind: Kind.Field,
    name: 'f',
    alias: null,
    directives: [],
    selectionSet: null,
    arguments: [{ kind: Kind.Argument, name: 'arg', value }],
  };
}

test.each<[Node, string]>([
  [textType, 'String'],
  [requiredText, 'String!'],
  [list, '[String]'],
  [requiredItems, '[String!]'],
  [{ kind: Kind.NonNullType, type: list }, '[String]!'],
  [{ kind: Kind.NonNullType, type: requiredItems }, '[String!]!'],
  [{ kind: Kind.ListType, type: { kind: Kind.NonNullType, type: requiredItems } }, '[[String!]!]'],
])('prints type %j', (node, expected) => {
  expect(print(node)).toBe(expected);
});

test.each([
  [requiredText, 'String!!'],
  [{ kind: Kind.NonNullType, type: requiredText }, 'String!!!'],
  [{ kind: Kind.FieldDefinition, type: textType }, 'String!!'],
] as const)('preserves a caller-built non-null around %j', (type, expected) => {
  expect(print({ kind: Kind.NonNullType, type: type as never })).toBe(expected);
});

test.each<[Node, string]>([
  [{ kind: Kind.TypeCoordinate, name: 'Query' }, 'Query'],
  [{ kind: Kind.MemberCoordinate, type: 'Query', member: 'f' }, 'Query.f'],
  [{ kind: Kind.ArgumentCoordinate, type: 'Query', member: 'f', argument: 'arg' }, 'Query.f(arg:)'],
  [{ kind: Kind.DirectiveCoordinate, name: 'marker' }, '@marker'],
  [{ kind: Kind.DirectiveArgumentCoordinate, name: 'marker', argument: 'arg' }, '@marker(arg:)'],
])('prints coordinate %j', (node, expected) => {
  expect(print(node)).toBe(expected);
});

test('prints optional executable syntax and preserves an explicitly empty selection set', () => {
  const variable = {
    kind: Kind.VariableDefinition,
    name: 'v',
    description: string('Input'),
    type: { kind: Kind.NonNullType, type: { kind: Kind.ListType, type: textType } },
    defaultValue: { kind: Kind.List, items: [string('x')] },
    directives: [directive],
  } as const;
  expect(
    print({
      kind: Kind.Document,
      definitions: [
        {
          kind: Kind.Operation,
          operation: 'query',
          name: 'Test',
          description: string('Operation'),
          variables: [],
          directives: [],
          selectionSet: {
            kind: Kind.SelectionSet,
            selections: [
              {
                ...field(string('x')),
                alias: 'a',
                directives: [directive],
                selectionSet: emptySet,
              },
              {
                kind: Kind.FragmentSpread,
                name: 'F',
                directives: [],
                arguments: [
                  {
                    kind: Kind.Argument,
                    name: 'v',
                    value: { kind: Kind.Variable, name: 'input' },
                  },
                ],
              },
              {
                kind: Kind.InlineFragment,
                typeCondition: null,
                directives: [directive],
                selectionSet: emptySet,
              },
            ],
          },
        },
        {
          kind: Kind.Fragment,
          name: 'F',
          typeCondition: 'Query',
          variables: [variable],
          directives: [],
          description: null,
          selectionSet: emptySet,
        },
      ],
    }),
  ).toBe(
    [
      '"Operation"',
      'query Test {',
      '  a: f(arg: "x") @marker {}',
      '  ...F(v: $input)',
      '  ... @marker {}',
      '}',
      '',
      'fragment F("Input"',
      '$v: [String]! = ["x"] @marker) on Query {}',
    ].join('\n'),
  );
});

test('prints literal lexemes inside an input object', () => {
  expect(
    print({
      kind: Kind.Object,
      fields: [
        { kind: Kind.ObjectField, name: 'int', value: { kind: Kind.Int, value: '-0' } },
        { kind: Kind.ObjectField, name: 'float', value: { kind: Kind.Float, value: '1.0e+02' } },
        { kind: Kind.ObjectField, name: 'enum', value: { kind: Kind.Enum, value: 'FAST' } },
        { kind: Kind.ObjectField, name: 'bool', value: { kind: Kind.Boolean, value: false } },
      ],
    }),
  ).toBe('{int: -0, float: 1.0e+02, enum: FAST, bool: false}');
});

test('prints SDL definitions and extensions in grammar order', () => {
  const metadata = { description: null, directives: [], extension: false } as const;
  const arg = {
    kind: Kind.InputValueDefinition,
    name: 'arg',
    description: string('Argument'),
    type: textType,
    defaultValue: { kind: Kind.Null },
    directives: [],
  } as const;
  const definition = {
    kind: Kind.FieldDefinition,
    name: 'f',
    description: null,
    arguments: [arg],
    type: textType,
    directives: [],
  } as const;
  const schema: SchemaDocument = {
    kind: Kind.SchemaDocument,
    definitions: [
      {
        ...metadata,
        kind: Kind.Schema,
        operations: [{ kind: Kind.RootOperation, operation: 'query', type: 'Query' }],
      },
      { ...metadata, kind: Kind.Schema, extension: true, directives: [directive], operations: [] },
      { ...metadata, kind: Kind.ScalarType, name: 'Date' },
      {
        ...metadata,
        kind: Kind.ObjectType,
        name: 'Query',
        interfaces: ['A', 'B'],
        fields: [definition],
      },
      { ...metadata, kind: Kind.InterfaceType, name: 'A', interfaces: [], fields: [] },
      { ...metadata, kind: Kind.UnionType, name: 'Result', members: ['Query', 'Other'] },
      {
        ...metadata,
        kind: Kind.EnumType,
        name: 'Mode',
        values: [
          {
            kind: Kind.EnumValueDefinition,
            name: 'FAST',
            description: null,
            directives: [directive],
          },
        ],
      },
      { ...metadata, kind: Kind.InputObjectType, name: 'Input', fields: [arg] },
      {
        ...metadata,
        kind: Kind.DirectiveDefinition,
        name: 'note',
        arguments: [arg],
        directives: [directive],
        repeatable: true,
        locations: ['FIELD', 'QUERY'],
      },
      {
        ...metadata,
        kind: Kind.DirectiveDefinition,
        extension: true,
        name: 'note',
        arguments: [],
        directives: [directive],
        repeatable: false,
        locations: [],
      },
    ],
  };
  expect(print(schema)).toBe(
    [
      'schema {\n  query: Query\n}',
      'extend schema @marker',
      'scalar Date',
      'type Query implements A & B {\n  f("Argument"\n  arg: String = null): String\n}',
      'interface A',
      'union Result = Query | Other',
      'enum Mode {\n  FAST @marker\n}',
      'input Input {\n  "Argument"\n  arg: String = null\n}',
      'directive @note("Argument"\narg: String = null) @marker repeatable on FIELD | QUERY',
      'extend directive @note @marker',
    ].join('\n\n'),
  );
});

test.each([
  ['', '""""""'],
  ['  padded', '"""  padded"""'],
  ['first\n  second', '"""\n  first\n    second\n  """'],
  ['  first\nsecond', '"""  first\n  second\n  """'],
  ['one"""two"', '"""one\\"""two"\n  """'],
  ['backslash\\', '"""backslash\\\n  """'],
  ['  first\n  second', '"  first\\n  second"'],
  ['\nvalue', '"\\nvalue"'],
  ['value\n \t', '"value\\n \\t"'],
  [' \t\nvalue', '" \\t\\nvalue"'],
  ['first\n\n  last', '"""\n  first\n  \n    last\n  """'],
  ['first\n\u2028', '"""first\n  \u2028\n  """'],
  ['first\n\u2029', '"""first\n  \u2029\n  """'],
  ['a\rb', '"a\\rb"'],
])('prints a block string with value %j inside an indented field', (value, expected) => {
  expect(print({ kind: Kind.SelectionSet, selections: [field(string(value, true))] })).toBe(
    '{\n  f(arg: ' + expected + ')\n}',
  );
});

test('keeps query explicit when shorthand would start the preceding SDL body', () => {
  const bodylessType = {
    kind: Kind.ObjectType,
    name: 'T',
    description: null,
    extension: false,
    interfaces: [],
    directives: [],
    fields: [],
  } as const;
  const scalar = {
    kind: Kind.ScalarType,
    name: 'S',
    description: null,
    extension: false,
    directives: [],
  } as const;
  const query = {
    kind: Kind.Operation,
    operation: 'query',
    name: null,
    description: null,
    variables: [],
    directives: [],
    selectionSet: emptySet,
  } as const;

  expect(print({ kind: Kind.Document, definitions: [bodylessType, query, scalar, query] })).toBe(
    'type T\n\nquery {}\n\nscalar S\n\n{}',
  );
});

test('projects only the owned scalar occurrence at print time', () => {
  let calls = 0;
  const original = string('');
  const projected = projectedScalar(Kind.String, () => ({
    kind: Kind.List,
    items: [string(String(++calls))],
  }));
  expect(print(original)).toBe('""');
  expect(print({ ...projected })).toBe('""');
  expect(calls).toBe(0);
  expect(print(projected)).toBe('["1"]');
  expect(print(projected)).toBe('["2"]');
});

test('prints ordinary negative zero independently of a projected default', () => {
  const projected = projectedScalar(Kind.Int, () => ({ kind: Kind.Int, value: '0' }));
  expect(print(projected)).toBe('0');
  expect(print({ ...projected })).toBe('-0');
});
