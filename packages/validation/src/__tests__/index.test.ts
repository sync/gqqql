import { Kind, type Node } from '@gqqql/ast';
import { formatError } from '@gqqql/errors';
import { parse, parseValue } from '@gqqql/query-parser';
import { print } from '@gqqql/printer';
import { schemaFromSDL } from '@gqqql/schema/internal';
import { parseSchema } from '@gqqql/schema-parser';
import { InputPlan, inputPlan } from '@gqqql/values/internal';
import { validate as validateInternal } from '../internal';
import { ruleCompletion } from '../integration';
import { Break, Next, Skip, compose } from '@gqqql/visitor';
import { expect, it } from 'vitest';
import {
  singletonListVariableUsages,
  specifiedRules,
  strictVariableUsages,
  validate,
  type ValidationRule,
} from '../index';

const schema = schemaFromSDL(
  parseSchema(
    'type Query { value(arg: Int!): Int items(list: [Int]): Int item: Item } type Item { id: ID name: String }',
  ),
);

it('exposes the active ancestry to both hooks across definition and selection siblings', () => {
  const stack: Node[] = [];
  const rule: ValidationRule = context => {
    function check(node: Node) {
      expect(context.frame.node).toBe(node);
      expect(context.parent?.node).toBe(stack.at(-2));
      expect(context.definition).toBe(stack[1]);
      expect(context.definitionChild).toBe(stack[2]);
    }
    return {
      enter(node) {
        stack.push(node);
        check(node);
        return Next;
      },
      leave(node) {
        check(node);
        stack.pop();
        return Next;
      },
    };
  };
  const document = parse(
    'query Q($n: Int!) @tag { value(arg: $n) item { ...F } } fragment F on Item { id name }',
  );
  expect(validate(schema, document, { rules: [rule] })).toEqual([]);
  expect(stack).toEqual([]);
});

it('uses the imported graph for variables and fragment pointers', () => {
  const query = schema.types.get('Query');
  if (query?.kind !== Kind.ObjectType) throw new Error('Expected Query');
  const current = { ...query.fields[0], name: 'current' };
  const copy = {
    ...schema,
    types: new Map(schema.types).set('Query', { ...query, fields: [current] }),
  };
  const document = parse('query($n: Int!) { ...F } fragment F on Query { current(arg: $n) }');
  expect(validate(copy, document)).toEqual([]);
  expect(validate(copy, parse('{ value(arg: 1) }'))).not.toEqual([]);
  expect(validate(schema, parse('{ value(arg: 1) }'))).toEqual([]);
});

it.each([8, 9, 16])('keeps first arguments and configured rule order at width %i', length => {
  const names = Array.from({ length }, (_, i) => 'n' + i);
  const schema = schemaFromSDL(
    parseSchema('type Query { f(' + names.map(n => n + ':Int!').join(' ') + '): Int }'),
  );
  const args = names.map(n => n + ':1');
  const document = parse(
    '{ a:f(n0:null ' + args.slice(0, -1).join(' ') + ') b:f(' + args.join(' ') + ') }',
  );
  const duplicate = 'Duplicate argument name n0.';
  const required = ['n0', names.at(-1)].map(
    name => 'Required argument ' + name + ' must have a non-null value.',
  );
  expect(validate(schema, document).map(issue => issue.message)).toEqual([
    duplicate,
    ...required,
    'Literal cannot be coerced to its input type.',
  ]);
  const rules = [specifiedRules.requiredArguments, specifiedRules.argumentUniqueness];
  expect(validate(schema, document, { rules }).map(issue => issue.message)).toEqual([
    ...required,
    duplicate,
  ]);
  expect(validate(schema, document, { maxErrors: 1 })[0].message).toBe(duplicate);
});

it('reports unknown spreads in the fragment-free schedule', () => {
  const document = parse('{ item { ...Missing } }');
  expect(validate(schema, document).map(issue => issue.message)).toContain(
    'Unknown fragment Missing.',
  );
});

it('checks variable uses in each operation even without a fragment graph', () => {
  const document = parse(`
    query A($used: Int!, $unused: Int) {
      value(arg: $used)
      item { ...Missing @include(if: $missing) }
    }
    query B($used: String) { value(arg: $used) }
  `);
  expect(validate(schema, document)).toEqual([
    { message: 'Unknown fragment Missing.' },
    { message: 'Variable $missing is not defined by this operation.' },
    { message: 'Variable $unused is not used by this operation.' },
    {
      message: 'Variable $used is not compatible with its input position.',
      coordinate: 'Query.value(arg:)',
    },
  ]);
});

it('gives external rules a fresh fragment index for fragment-free documents', () => {
  const document = parse('{ item { id } }');
  const indexes: unknown[] = [];
  const rule: ValidationRule = context => {
    expect(context.fragments.size).toBe(0);
    indexes.push(context.fragments);
    return {};
  };
  expect(validate(schema, document, { rules: [rule] })).toEqual([]);
  expect(validate(schema, document, { rules: [rule] })).toEqual([]);
  expect(indexes).toHaveLength(2);
  expect(indexes[0]).not.toBe(indexes[1]);
});

it('propagates a cutoff thrown by an earlier validation', () => {
  const document = parse('{ item { id } }');
  let earlier: unknown;
  expect(
    validate(schema, document, {
      maxErrors: 1,
      rules: [
        context => ({
          enter() {
            try {
              context.report('first issue');
            } catch (cutoff) {
              earlier = cutoff;
              return Break;
            }
            return Next;
          },
        }),
      ],
    }),
  ).toEqual([{ message: 'first issue' }]);
  expect(earlier).toBeDefined();
  let thrown: unknown;
  try {
    validate(schema, document, {
      maxErrors: 1,
      rules: [
        () => ({
          enter() {
            throw earlier;
          },
        }),
      ],
    });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(earlier);
});

it('checks possible spreads when both abstract types have indexed members', () => {
  const definitions = Array.from(
    { length: 32 },
    (_, index) =>
      `type Left${index} implements Left { id: ID } type Right${index} implements Right { id: ID }`,
  );
  const wide = schemaFromSDL(
    parseSchema(
      [
        'type Query { item: Left }',
        'interface Left { id: ID } interface Right { id: ID }',
        ...definitions,
        'type Both implements Left & Right { id: ID }',
      ].join('\n'),
    ),
  );
  expect(validate(wide, parse('{ item { ... on Right { id } } }'))).toEqual([]);
  expect(validate(wide, parse('{ item { ... on Right31 { id } } }'))).toEqual([
    { message: 'Fragment on Right31 cannot be spread in Left.' },
  ]);
});

it('recognizes the full configured schedule by the current factories in order', () => {
  const document = parse('{ missing }');
  const rules = Object.values(specifiedRules);
  const field = rules.indexOf(specifiedRules.fieldSelections);
  expect(validate(schema, document, { rules })).toEqual([
    { message: 'Field missing is not defined on Query.', coordinate: 'Query' },
  ]);
  rules[field] = () => ({});
  expect(validate(schema, document, { rules })).toEqual([]);
  rules[field] = specifiedRules.fieldSelections;
  expect(validate(schema, document, { rules: [...rules] })).toEqual(validate(schema, document));

  const args = parse('{ value(extra: 1, extra: 2) }');
  const capped = { rules, maxErrors: 1 };
  expect(validate(schema, args, capped)[0].message).toBe('Duplicate argument name extra.');
  const unique = rules.indexOf(specifiedRules.argumentUniqueness);
  const required = rules.indexOf(specifiedRules.requiredArguments);
  [rules[unique], rules[required]] = [rules[required], rules[unique]];
  expect(validate(schema, args, capped)[0].message).toBe(
    'Required argument arg must have a non-null value.',
  );
});

it('preserves each rule’s diagnostic multiset under composition', () => {
  const document = parse(
    'query A($v: String) { item { id missing } value(arg: $v) } fragment Unused on Item { name }',
  );
  const rules = Object.values(specifiedRules);
  const sorted = (errors: readonly unknown[]) => errors.map(error => JSON.stringify(error)).sort();
  expect(sorted(validate(schema, document))).toEqual(
    sorted(rules.flatMap(rule => validate(schema, document, { rules: [rule] }))),
  );
});

it('finishes configured merging from the resolved fields after other exit hooks', () => {
  const document = parse('{ item { key: id key: name } }');
  const first: ValidationRule = context => ({
    leave(node) {
      if (node.kind === Kind.Document) context.report('first');
      return Next;
    },
  });
  expect(
    validate(schema, document, { rules: [first, specifiedRules.fieldSelectionMerging] }),
  ).toEqual([
    { message: 'first' },
    {
      message:
        'Fields with response name "key" conflict because they have incompatible return types.',
      coordinate: 'Item.id',
    },
  ]);
});

it('permits a configured rule to forward only the built-in document-exit hook', () => {
  const mergeOnLeave: ValidationRule = context => ({
    leave: specifiedRules.fieldSelectionMerging(context).leave,
  });
  const document = parse('{ item { key: id key: name } } fragment Unused on Item { name }');
  expect(
    validate(schema, document, {
      rules: [mergeOnLeave, specifiedRules.fragmentsMustBeUsed],
      maxErrors: 1,
    }),
  ).toEqual([
    {
      message:
        'Fields with response name "key" conflict because they have incompatible return types.',
      coordinate: 'Item.id',
    },
  ]);
});

it('keeps custom skip and break local while maintaining schema context', () => {
  const document = parse('{ item { missing id } value(arg: "bad") }');
  const seen: string[] = [];
  const tracker: ValidationRule = () => ({
    enter(node) {
      if (node.kind === Kind.Field) {
        seen.push(node.name);
        return node.name === 'item' ? Skip : Break;
      }
      return Next;
    },
  });
  const errors = validate(schema, document, {
    rules: [tracker, specifiedRules.fieldSelections, specifiedRules.valuesOfCorrectType],
  });
  expect(seen).toEqual(['item', 'value']);
  expect(errors.map(formatError)).toEqual([
    { message: 'Field missing is not defined on Item.', extensions: { coordinate: 'Item' } },
    {
      message: 'Literal cannot be coerced to its input type.',
      extensions: { coordinate: 'Query.value(arg:)' },
    },
  ]);
});

it('bounds diagnostics and leaves later validation calls independent', () => {
  const document = parse('{ missing first last }');
  expect(validate(schema, document, { maxErrors: 1 })).toHaveLength(1);
  expect(validate(schema, document, { maxErrors: 0 })).toHaveLength(0);
  expect(validate(schema, document)).toHaveLength(3);
});

it('resumes configured validation after nested rule hooks throw or hit the error cap', () => {
  const document = parse('{ item { id } }');
  const nested = parse('{ missing }');
  const failure = new Error('nested rule failure');
  const failing: ValidationRule = () => ({
    enter() {
      throw failure;
    },
  });
  const capped = { rules: [specifiedRules.fieldSelections], maxErrors: 1 };
  const paths: (readonly (string | number)[])[] = [];
  const outer: ValidationRule = context => ({
    enter(node, { path }) {
      if (node.kind === Kind.Field) {
        paths.push([...path]);
        if (node.name === 'item') {
          const frame = context.frame;
          expect(() => validate(schema, nested, { rules: [failing] })).toThrow(failure);
          expect(validate(schema, nested, capped)).toHaveLength(1);
          expect(context.frame).toBe(frame);
          expect(path).toEqual(['definitions', 0, 'selectionSet', 'selections', 0]);
        }
      }
      return Next;
    },
  });
  expect(validate(schema, document, { rules: [outer, specifiedRules.fieldSelections] })).toEqual(
    [],
  );
  expect(paths).toEqual([
    ['definitions', 0, 'selectionSet', 'selections', 0],
    ['definitions', 0, 'selectionSet', 'selections', 0, 'selectionSet', 'selections', 0],
  ]);
});

it('checks transitive variable usages separately for each operation', () => {
  const document = parse(
    'query A($v: Int!) { ...Outer } query B($v: String) { ...Outer } ' +
      'fragment Outer on Query { ...Inner } fragment Inner on Query { value(arg: $v) }',
  );
  expect(validate(schema, document).map(formatError)).toEqual([
    {
      message: 'Variable $v is not compatible with its input position.',
      extensions: { coordinate: 'Query.value(arg:)' },
    },
  ]);
});

it.each([
  [
    'reports unused definitions in order when there are no variable usages',
    'query A($first: Int, $second: Int) { ...Shared } query B($third: Int) { ...Shared } ' +
      'fragment Shared on Query { item { id } } fragment Unused on Query { item { id } }',
    [
      { message: 'Fragment Unused is not used by an operation.' },
      { message: 'Variable $first is not used by this operation.' },
      { message: 'Variable $second is not used by this operation.' },
      { message: 'Variable $third is not used by this operation.' },
    ],
    2,
  ],
  [
    'reports fragment variable uses even when an operation defines no variables',
    'query A { ...Shared } query B($v: String) { ...Shared } fragment Shared on Query { value(arg: $v) }',
    [
      { message: 'Variable $v is not defined by this operation.' },
      {
        message: 'Variable $v is not compatible with its input position.',
        coordinate: 'Query.value(arg:)',
      },
    ],
    1,
  ],
] as const)('%s', (_name, source, expected, maxErrors) => {
  const document = parse(source);
  expect(validate(schema, document)).toEqual(expected);
  expect(validate(schema, document, { rules: Object.values(specifiedRules) })).toEqual(expected);
  expect(validate(schema, document, { maxErrors })).toEqual(expected.slice(0, maxErrors));
});

it('follows the first definition of each spread from all operation roots', () => {
  const document = parse(`
    query A { ...Left ...Shared ...Missing }
    query B { ...Right ...Shared }
    fragment Left on Query { ...Tail }
    fragment Right on Query { ...Tail }
    fragment Shared on Query { ...Tail }
    fragment Shared on Query { ...Shadow }
    fragment Tail on Query { item { id } }
    fragment Lost on Query { ...Other }
    fragment Shadow on Query { item { id } }
    fragment Other on Query { ...Lost }
  `);
  const options = { rules: [specifiedRules.fragmentsMustBeUsed] };
  expect(validate(schema, document, options)).toEqual([
    { message: 'Fragment Lost is not used by an operation.' },
    { message: 'Fragment Shadow is not used by an operation.' },
    { message: 'Fragment Other is not used by an operation.' },
  ]);
});

it('preserves rule order for variables in overlapping fragment closures', () => {
  const document = parse(`
    query A($unusedA: Int) { ...Left ...Right }
    query B($unusedB: Int, $v: String) { ...Right ...Left }
    fragment Left on Query { ...Tail }
    fragment Right on Query { ...Tail }
    fragment Tail on Query { value(arg: $v) }
    fragment Lost on Query { item { id } }
  `);
  const expected = [
    { message: 'Fragment Lost is not used by an operation.' },
    { message: 'Variable $v is not defined by this operation.' },
    { message: 'Variable $unusedA is not used by this operation.' },
    { message: 'Variable $unusedB is not used by this operation.' },
    {
      message: 'Variable $v is not compatible with its input position.',
      coordinate: 'Query.value(arg:)',
    },
  ];
  for (const rules of [undefined, Object.values(specifiedRules)]) {
    expect(validate(schema, document, { rules })).toEqual(expected);
    for (let maxErrors = 1; maxErrors < expected.length; maxErrors++) {
      expect(validate(schema, document, { rules, maxErrors })).toEqual(
        expected.slice(0, maxErrors),
      );
    }
  }
});

it('reports operation variable uses before uses in its shared fragment', () => {
  const document = parse(
    'query A { first: value(arg: $own) ...Shared } query B { ...Shared } ' +
      'fragment Shared on Query { second: value(arg: $shared) } fragment Unused on Query { item { id } }',
  );
  const expected = [
    { message: 'Fragment Unused is not used by an operation.' },
    { message: 'Variable $own is not defined by this operation.' },
    { message: 'Variable $shared is not defined by this operation.' },
    { message: 'Variable $shared is not defined by this operation.' },
  ];
  for (const rules of [undefined, Object.values(specifiedRules)]) {
    expect(validate(schema, document, { rules })).toEqual(expected);
    for (let maxErrors = 0; maxErrors <= expected.length; maxErrors++) {
      expect(validate(schema, document, { rules, maxErrors })).toEqual(
        expected.slice(0, maxErrors),
      );
    }
  }
});

// @ref LLP 0008#unspecified-readings
it('requires a non-null variable for a OneOf field, with or without a default', () => {
  const oneOf = schemaFromSDL(
    parseSchema(`
      input Choice @oneOf { y: Int z: Int }
      type Query { pick(choice: Choice, choices: [Choice]): Int }
    `),
  );
  const issue = {
    message: 'Variable $v is not compatible with its input position.',
    coordinate: 'Choice.y',
  };
  for (const [type, selection, expected] of [
    ['Int', 'pick(choice: { y: $v })', [issue]],
    ['Int = 2', 'pick(choice: { y: $v })', [issue]],
    ['Int = 2', 'pick(choices: [{ y: $v }])', [issue]],
    ['Int!', 'pick(choice: { y: $v })', []],
    ['Int! = 2', 'pick(choice: { y: $v })', []],
    ['Choice', 'pick(choice: $v)', []],
  ] as const) {
    expect(validate(oneOf, parse(`query Q($v: ${type}) { ${selection} }`))).toEqual(expected);
  }
});

it('keeps the extensions a rule reports', () => {
  const extensions = { code: 'REFUSED' };
  const refuse: ValidationRule = context => {
    context.report('plain');
    context.report('coded', undefined, extensions);
    context.report('located', 'Query.value', extensions);
    return {};
  };
  expect(validate(schema, parse('{ value }'), { rules: [refuse] })).toEqual([
    { message: 'plain' },
    { message: 'coded', extensions },
    { message: 'located', coordinate: 'Query.value', extensions },
  ]);
});

it('keeps strict and singleton variable rules opt-in', () => {
  const withDefault = parse('query Q($v: Int = 1) { value(arg: $v) }');
  const list = parse('query Q($v: Int) { items(list: $v) }');
  expect(validate(schema, withDefault)).toHaveLength(0);
  expect(validate(schema, withDefault, { rules: [strictVariableUsages] })).toHaveLength(1);
  expect(validate(schema, list)).toHaveLength(1);
  expect(validate(schema, list, { rules: [singletonListVariableUsages] })).toHaveLength(0);
});

it('keeps routed default diagnostics in the composed visitor order', () => {
  const document = parse(
    'query A($x: String, $x: Int) { item { name @missing id id: name missing } ' +
      'value(arg: $undefined) value(arg: "wrong") ...Absent } ' +
      'fragment Unused on Item { id }',
  );
  const rules = Object.values(specifiedRules);
  const expected = validate(schema, document, { rules });
  expect(expected.length).toBeGreaterThan(8);
  expect(validate(schema, document)).toEqual(expected);
  for (const maxErrors of [1, 2, 5, 8]) {
    expect(validate(schema, document, { maxErrors })).toEqual(expected.slice(0, maxErrors));
  }
});

it('preserves reference diagnostic order across operations sharing a cyclic fragment closure', () => {
  const document = parse(
    'query A($v: String) { value(arg: $a) ...Shared } ' +
      'query B($v: String) { ...Shared } ' +
      'fragment Shared on Query { value(arg: $v) ...Left ...Right } ' +
      'fragment Left on Query { value(arg: $left) ...Tail } ' +
      'fragment Right on Query { value(arg: $right) ...Tail } ' +
      'fragment Tail on Query { value(arg: $tail) ...Shared }',
  );
  const rules = Object.values(specifiedRules);
  const expected = validate(schema, document, { rules });
  expect(
    expected
      .filter(error => error.message.includes('not defined by this operation'))
      .map(error => error.message),
  ).toEqual(
    ['a', 'left', 'tail', 'right', 'left', 'tail', 'right'].map(
      name => 'Variable $' + name + ' is not defined by this operation.',
    ),
  );
  expect(validate(schema, document)).toEqual(expected);
  for (let maxErrors = 1; maxErrors <= expected.length; maxErrors++) {
    expect(validate(schema, document, { maxErrors })).toEqual(expected.slice(0, maxErrors));
  }
});

it('checks argument names at known field and directive positions in traversal order', () => {
  const document = parse(
    '{ value(arg: 1, fieldExtra: 2) @include(if: true, directiveExtra: 2) missing(extra: 3) }',
  );
  const expected = [
    { message: 'Unknown argument fieldExtra.', coordinate: 'Query.value' },
    { message: 'Unknown argument directiveExtra.', coordinate: '@include' },
    { message: 'Field missing is not defined on Query.', coordinate: 'Query' },
  ];
  expect(validate(schema, document)).toEqual(expected);
  expect(validate(schema, document, { rules: Object.values(specifiedRules) })).toEqual(expected);
  expect(validate(schema, document, { maxErrors: 2 })).toEqual(expected.slice(0, 2));
});

it('keeps additive control local and refuses to certify interrupted or suppressed checks', () => {
  const document = parse('{ item { missing } }');
  const visited: string[] = [];
  const stop: ValidationRule = () => compose({ enter: () => Break }, { enter: () => Skip });
  const record: ValidationRule = () => ({
    enter(node) {
      if (node.kind === Kind.Field) visited.push(node.name);
      return Next;
    },
  });
  const proof = { standard: false, rules: new WeakSet<ValidationRule>() };
  const options = { additionalRules: [stop, record], [ruleCompletion]: proof };
  expect(validate(schema, document, { ...options, maxErrors: 0 })).toEqual([]);
  expect(validateInternal(schema, document, { ...options, rules: [] })).toEqual([]);
  expect(visited).toEqual([]);
  expect(proof.standard).toBe(false);
  expect(validate(schema, document, options)).toHaveLength(1);
  expect(visited).toEqual(['item', 'missing']);
  expect(proof.standard).toBe(false);
  expect(proof.rules.has(stop)).toBe(false);
  expect(proof.rules.has(record)).toBe(true);
});

const tokenSchema = schemaFromSDL(
  parseSchema('scalar Token type Query { single(value: Token): String }'),
);
const limit = 1024;
const truncated = '... (truncated)';
const rejections = [
  ['returns undefined', () => undefined, 'Expected value of type "Token", found: '],
  [
    'throws',
    () => {
      throw new Error('Token rejected');
    },
    'Expected value of type "Token", but encountered error "Token rejected"; found: ',
  ],
] as const;

function rejectLiteral(literal: string, coerceLiteral: () => unknown) {
  const document = parse('query Q($v: Token = ' + literal + ') { single(value: $v) }');
  const scalars = new Map([['Token', { coerceLiteral }]]);
  const issues = validate(tokenSchema, document, { scalars });
  return issues.map(issue => issue.message);
}

it.each(rejections)(
  'renders small rejected custom scalar literals completely when the hook %s',
  (_, hook, prefix) => {
    const wide =
      '{ list: ["' +
      'a'.repeat(36) +
      '", "' +
      'b'.repeat(36) +
      '"], nested: { text: """first\nsecond""", ' +
      'items: [' +
      '123456789, '.repeat(8) +
      '0], empty: [[], {}] } }';
    for (const literal of [
      wide,
      '[1, 2.5, true, null, RED, "a"]',
      '{a: 1, b: [2, {c: "x"}]}',
      '[[], {}]',
      '1'.repeat(limit),
    ]) {
      expect(rejectLiteral(literal, hook)).toEqual([prefix + print(parseValue(literal)) + '.']);
    }
  },
);

it.each(rejections)(
  'bounds nested and wide rejected literals when the hook %s',
  (_, hook, prefix) => {
    for (const literal of [
      '['.repeat(120) + '"""' + 'a\n'.repeat(60_000) + '"""' + ']'.repeat(120),
      '[' + '1, '.repeat(50_000) + '1]',
      '1'.repeat(limit + 1),
      '{' + 'k'.repeat(100_000) + ': 1}',
      '"' + 'a'.repeat(100_000) + '"',
      '"' + 'a'.repeat(limit - 2) + '😀'.repeat(8) + '"',
      '""" ' + 'a'.repeat(100_000) + '"""',
      '[' + '{a: ['.repeat(60) + '"' + 'x'.repeat(1200) + '"' + ']}'.repeat(60) + ']',
    ]) {
      const expected = print(parseValue(literal))
        .slice(0, limit)
        .replace(/[\uD800-\uDBFF]$/, '');
      expect(rejectLiteral(literal, hook)).toEqual([prefix + expected + truncated + '.']);
    }
  },
);

it('escapes only the visible string prefix and keeps paired code units together', () => {
  const [, hook, prefix] = rejections[0];
  const long = 'x'.repeat(100_000);
  for (const [literal, visible] of [
    ['"' + '\\n'.repeat(100_000) + '"', '"' + '\\n'.repeat(511) + '\\'],
    ['"""' + 'a'.repeat(1020) + '\\"""' + long + '"""', '"""' + 'a'.repeat(1020) + '\\'],
    ['"""' + 'a'.repeat(1020) + '😀' + long + '"""', '"""' + 'a'.repeat(1020)],
    ['"""\n' + long + '\n  last"""', '"""\n' + 'x'.repeat(1020)],
  ]) {
    expect(rejectLiteral(literal, hook)).toEqual([prefix + visible + truncated + '.']);
  }
});

it('keeps retained owner frames stable for external rules alongside built-ins', () => {
  const frames: { readonly owner?: string }[] = [];
  const capture: ValidationRule = context => ({
    enter(node) {
      if (node.kind === Kind.Field || node.kind === Kind.Directive) frames.push(context.frame);
      return Next;
    },
  });
  const document = parse('{ items @skip(if: false) value(arg: 1) @include(if: true) }');
  const options = { additionalRules: [specifiedRules.fieldSelections, capture] };
  expect(validate(schema, document, options)).toEqual([]);
  expect(validate(schema, document)).toEqual([]);
  expect(frames.map(frame => frame.owner)).toEqual([
    'Query.items',
    '@skip',
    'Query.value',
    '@include',
  ]);
});

it('retains field and directive coordinates through document-exit variable checks', () => {
  const document = parse(
    'query Q($v: String) { items(list: [$v]) @skip(if: $v) value(arg: 1) @include(if: true) }',
  );
  for (const rules of [undefined, [specifiedRules.allVariableUsagesAreAllowed]]) {
    expect(validate(schema, document, { rules }).map(error => error.coordinate)).toEqual([
      'Query.items(list:)',
      '@skip(if:)',
    ]);
  }
});

it.each([8, 9])('checks late alias collisions at width %i', width => {
  const fields = Array.from({ length: width - 1 }, (_, i) => 'f' + i + ': items').join(' ');
  const document = parse('{ ' + fields + ' f1: value(arg: 1) }');
  expect(
    validate(schema, document, { rules: [specifiedRules.fieldSelectionMerging] }),
  ).toHaveLength(1);
});

it('starts each sibling list at zero even when scalar coercion re-enters validation', () => {
  const graph = schemaFromSDL(
    parseSchema('scalar Token type Query { f(a: [Token], b: [Token]): Int }'),
  );
  const document = parse('{ f(a: [1, 2], b: [3]) }');
  const field = document.definitions[0].selectionSet.selections[0];
  if (field.kind !== Kind.Field) throw new Error('Expected field');
  const scalars = new Map([
    [
      'Token',
      {
        coerceLiteral() {
          expect(validate(graph, document)).toEqual([]);
          return true;
        },
      },
    ],
  ]);
  const inputs = new InputPlan(scalars);
  expect(validateInternal(graph, document, { [inputPlan]: inputs, scalars })).toEqual([]);
  const slots = inputs.program(field).children!;
  expect(Object.keys(slots.a.children!)).toEqual(['0', '1']);
  expect(Object.keys(slots.b.children!)).toEqual(['0']);
});

it('compares singleton variable positions through deep schema wrappers', () => {
  const type = '['.repeat(12000) + 'Int' + ']'.repeat(12000);
  const graph = schemaFromSDL(parseSchema('type Query { f(x: ' + type + '): Int }'));
  const document = parse('query($x:Int) { f(x:$x) }');
  expect(validate(graph, document, { rules: [singletonListVariableUsages] })).toEqual([]);
  expect(validate(graph, document)).toHaveLength(1);
});

it('bounds names in variable diagnostics from shared fragments at the reporting hook', () => {
  const name = 'v'.repeat(4096);
  const document = parse(
    `query A { ...F } query B { ...F } fragment F on Query { value(arg: $${name}) }`,
  );
  const error = {
    message:
      'Variable $' + name.slice(0, 256) + '... (truncated) is not defined by this operation.',
  };
  expect(validate(schema, document)).toEqual([error, error]);
  expect(
    validate(schema, document, { rules: [specifiedRules.allVariableUsesDefined], maxErrors: 1 }),
  ).toEqual([error]);
});

it('bounds cumulative reference diagnostics even for short names and an unlimited error count', () => {
  const queries = Array.from({ length: 64 }, (_, i) => `query Q${i} { ...F }`);
  const fields = Array.from({ length: 64 }, (_, i) => `v${i}: value(arg: $v${i})`);
  const document = parse(queries.join(' ') + ' fragment F on Query { ' + fields.join(' ') + ' }');
  const errors = validate(schema, document, { maxErrors: Infinity });
  expect(errors[0].message).toBe('Variable $v0 is not defined by this operation.');
  expect(errors.at(-1)?.message).toBe('Validation aborted.');
  expect(errors.reduce((size, error) => size + error.message.length, 0)).toBeLessThanOrEqual(
    65_536,
  );
});

it('shortens names in field, argument, directive, type and fragment errors at reporting', () => {
  const name = 'n'.repeat(4096);
  const short = name.slice(0, 256) + truncated;
  const document = parse(
    `{ ${name} value(arg: 1, ${name}: 2) @${name} ... on ${name} { item { id } } ...${name} }`,
  );
  const messages = [
    `Field ${short} is not defined on Query.`,
    `Unknown argument ${short}.`,
    `Unknown directive @${short}.`,
    `Unknown fragment condition type ${short}.`,
    `Unknown fragment ${short}.`,
  ];
  for (const rules of [undefined, Object.values(specifiedRules)]) {
    expect(validate(schema, document, { rules }).map(issue => issue.message)).toEqual(messages);
  }
});

it.each([255, 256, 257])('bounds only names longer than the excerpt limit (%i)', length => {
  const name = 'n'.repeat(length);
  const excerpt = length > 256 ? name.slice(0, 256) + truncated : name;
  const parent = 'Root'.repeat(100);
  const against = schemaFromSDL(
    parseSchema(`schema { query: ${parent} } type ${parent} { value: Int }`),
  );
  const document = parse(`{ ${name} @${name} ... on ${name} { value } }`);
  const rules = [
    specifiedRules.fieldSelections,
    specifiedRules.directivesAreDefined,
    specifiedRules.fragmentSpreadTypeExistence,
  ];
  expect(validate(against, document, { rules })).toEqual([
    { message: `Field ${excerpt} is not defined on ${parent}.`, coordinate: parent },
    { message: `Unknown directive @${excerpt}.` },
    { message: `Unknown fragment condition type ${excerpt}.` },
  ]);
});

it('bounds scalar rejection text and stops invoking hooks when the text budget runs out', () => {
  const cause = new Error('x'.repeat(4096));
  const document = parse(
    '{ ' + Array.from({ length: 100 }, (_, i) => `v${i}: single(value: 1)`).join(' ') + ' }',
  );
  let calls = 0;
  const scalars = new Map([
    [
      'Token',
      {
        coerceLiteral() {
          calls++;
          throw cause;
        },
      },
    ],
  ]);
  const issues = validate(tokenSchema, document, { scalars });
  expect(issues[0].message).toContain('x'.repeat(limit) + truncated);
  expect(issues[0].cause).toBe(cause);
  expect(issues.at(-1)).toEqual({ message: 'Validation aborted.' });
  expect(calls).toBe(issues.length);
  expect(calls).toBeLessThan(100);
});

it('preserves custom rule text and schema coordinates within the diagnostic budget', () => {
  const parent = 'Root'.repeat(100);
  const custom: ValidationRule = context => ({
    enter(node) {
      if (node.kind === Kind.Document) context.report('Host ' + parent, parent + '.value');
      return Next;
    },
  });
  const against = schemaFromSDL(
    parseSchema(`schema { query: ${parent} } type ${parent} { value: Int }`),
  );
  const rules = [custom, specifiedRules.fieldSelections];
  expect(validate(against, parse('{ missing }'), { rules })).toEqual([
    { message: 'Host ' + parent, coordinate: parent + '.value' },
    { message: 'Field missing is not defined on ' + parent + '.', coordinate: parent },
  ]);
});

it('appends additional rules to standard checks and replaces them with explicit rules', () => {
  const rule: ValidationRule = context => ({
    enter(node) {
      if (node.kind === Kind.Field) context.report('custom');
    },
  });
  const document = parse('{ missing }');
  expect(validate(schema, document, { additionalRules: [rule] })).toHaveLength(2);
  expect(validate(schema, document, { rules: [rule] }).map(error => error.message)).toEqual([
    'custom',
  ]);
});

it('retries only interrupted members of an additional rule list', () => {
  const proof = { standard: false, rules: new WeakSet<ValidationRule>() };
  const counts = [0, 0, 0];
  const additionalRules: ValidationRule[] = [
    () => {
      counts[0]++;
      return compose({ enter: () => Skip }, { leave() {} });
    },
    () => {
      counts[1]++;
      return compose({ enter() {} }, { leave: () => Break });
    },
    () => {
      counts[2]++;
      return compose({ enter() {} }, { leave: () => Skip });
    },
  ];
  const document = parse('{ item { __typename } }');
  for (let i = 0; i < 2; i++)
    expect(
      validateInternal(schema, document, { additionalRules, [ruleCompletion]: proof }),
    ).toEqual([]);
  expect(counts).toEqual([2, 2, 1]);
});
