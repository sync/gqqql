// @ref LLP 0011#shapes-at-the-boundary-decided
import assert from 'node:assert/strict';
import fc from 'fast-check';
import * as g from '@gqqql/graphql-js';
import { Parser } from '@gqqql/graphql-js/language/parser';
import { isObjectLike } from '@gqqql/graphql-js/jsutils/isObjectLike';
import { shimSchemaProperties } from './shim-schema.mjs';
import { shimValueProperties } from './shim-values.mjs';
import { shimDefaultProperties } from './shim-defaults.mjs';
import { shimExecutionProperties } from './shim-execution.mjs';
import { shimValidationProperties } from './shim-validation.mjs';
import { matrix } from '../harness/property.mjs';

const separators = [' ', ',\t', '\n', '\r', '\r\n', ' # 🌍\r\n', '\ufeff'];
const texts = ['"plain"', '"a # , b"', '"c\\"d"', '"💡"', '"""\n  hi\n  bye\n"""'];

function tokens(source) {
  const lexer = new g.Lexer(source);
  const result = [];
  while (lexer.lookahead().kind !== g.TokenKind.EOF) {
    assert.ok(result.length < source.body.length, 'Lexer did not advance');
    const next = lexer.lookahead();
    assert.equal(lexer.advance(), next);
    assert.deepEqual(g.getLocation(source, next.start), { line: next.line, column: next.column });
    result.push([next.kind, next.value]);
  }
  assert.equal(lexer.advance().kind, g.TokenKind.EOF);
  return result;
}

export function shimLanguageProperties(suite) {
  const { property } = suite;
  shimExecutionProperties(suite);
  shimValidationProperties(suite);
  shimSchemaProperties(suite);
  shimValueProperties(suite);
  shimDefaultProperties(suite);
  property({
    name: 'shim compact tokens',
    states: ['lexed', 'compact', 'parsed', 'limit'],
    examples: separators.map((gap, i) => ({ gap, text: texts[i % texts.length], n: i })),
    arbitrary: fc.record({
      gap: fc.constantFrom(...separators),
      text: fc.constantFrom(...texts),
      n: fc.nat(999),
    }),
    predicate({ gap, text, n }, observe) {
      const parts = [
        'query',
        'Q_' + n,
        '{',
        'a(b:',
        '[',
        text,
        '-' + n,
        '1.23e+4',
        '])',
        'c',
        '...F',
        '}',
      ];
      const source = new g.Source(parts.join(gap));
      const sequence = tokens(source);
      observe('lexed', sequence.length);
      const compact = g.stripIgnoredCharacters(source);
      observe('compact', compact);
      assert.equal(g.stripIgnoredCharacters(compact), compact);
      assert.deepEqual(tokens(new g.Source(compact)), sequence);
      const parsed = g.parse(source);
      const expected = g.toNativeDocument(parsed);
      observe('parsed', parsed.definitions.length);
      assert.deepEqual(g.toNativeDocument(g.parse(compact)), expected);
      const limit = sequence.length - 1;
      for (const lexer of [undefined, new g.Lexer(source)]) {
        assert.throws(
          () => g.parse(source, { lexer, maxLexicalTokens: limit, maxTokens: limit + 1 }),
          error => {
            observe('limit', error.positions);
            assert.ok(error instanceof g.GraphQLError);
            assert.equal(error.source, source);
            assert.match(error.message, new RegExp('more than ' + limit + ' tokens'));
            return true;
          },
        );
      }
    },
  });

  property({
    name: 'shim fragment dependencies',
    states: ['original', 'combined', 'lookup', 'dependencies'],
    ...matrix({
      root: ['A', '__proto__', 'constructor'],
      depth: [1, 2, 4],
      cycle: [true, false],
      second: [true, false],
    }),
    predicate({ root, depth, cycle, second }, observe) {
      const fragments = Array.from({ length: depth }, (_, i) => {
        const next = i + 1 < depth ? '...F' + (i + 1) : cycle ? '...F0' : 'leaf';
        return 'fragment F' + i + ' on Query { child { ' + next + ' } }';
      });
      const sources = [
        fragments.pop(),
        'query ' + root + ' { child { ... on Query { ...F0 ...F0 } } }',
        ...fragments,
        'fragment Unused on Query { leaf }',
        ...(second ? ['query B { ...Unused }'] : []),
      ];
      const original = g.parse(sources.join('\n'));
      const combined = g.concatAST(sources.map(text => g.parse(text)));
      for (const [phase, document] of Object.entries({ original, combined })) {
        const defs = document.definitions;
        observe(
          phase,
          defs.map(d => d.name.value),
        );
        assert.equal(g.getOperationAST(document, root), defs[1]);
        assert.equal(g.getOperationAST(document), second ? null : defs[1]);
        assert.equal(g.getOperationAST(document, 'unknown'), null);
        observe('lookup', root);
        const separated = g.separateOperations(document);
        observe('dependencies', Object.keys(separated));
        assert.equal(Object.getPrototypeOf(separated), null);
        assert.deepEqual(Object.keys(separated), second ? [root, 'B'] : [root]);
        assert.deepEqual(separated[root].definitions, defs.slice(0, depth + 1));
        if (second) assert.deepEqual(separated.B.definitions, defs.slice(-2));
      }
    },
  });

  property({
    name: 'shim definition predicates',
    states: ['categories', 'object', 'edits'],
    examples: [0, 1, 3],
    arbitrary: fc.nat(8),
    predicate(count, observe) {
      const text =
        'query Q { ...F } fragment F on A { field } schema { query: A } ' +
        'directive @d on FIELD type A { field: Int } extend type A { other: Int }';
      const document = g.parse(text);
      const [operation] = document.definitions;
      const field = document.definitions[1].selectionSet.selections[0];
      const nodes = [...document.definitions, field];
      const predicates = [
        g.isDefinitionNode,
        g.isExecutableDefinitionNode,
        g.isTypeSystemDefinitionNode,
        g.isTypeDefinitionNode,
        g.isTypeSystemExtensionNode,
      ];
      const categories = predicates.map(test =>
        nodes.flatMap((node, i) => (test(node) ? [i] : [])),
      );
      observe('categories', categories);
      assert.deepEqual(categories, [[0, 1, 2, 3, 4, 5], [0, 1], [2, 3, 4], [4], [5]]);
      const flags = [
        operation,
        [],
        Object.create(null),
        null,
        undefined,
        false,
        count,
        's',
        () => {},
      ].map(isObjectLike);
      observe('object', flags);
      assert.deepEqual(flags, [true, true, true, false, false, false, false, false, false]);
      const source = g.parse(
        '{ left ' + 'child { '.repeat(count) + 'before skip ' + ' }'.repeat(count) + 'right }',
      );
      const original = g.print(source);
      const names = [];
      const edited = g.visit(source, {
        Field(node, key, parent, path) {
          assert.equal(parent[key], node);
          assert.equal(path.at(-1), key);
          if (node.name.value === 'skip') return null;
          if (node.name.value === 'before')
            return { ...node, name: { kind: g.Kind.NAME, value: 'after' } };
        },
      });
      g.visit(
        edited,
        g.visitInParallel([
          {
            Field(node) {
              names.push(node.name.value);
            },
          },
          {
            Field() {
              return g.BREAK;
            },
          },
        ]),
      );
      observe('edits', names);
      assert.deepEqual(names, ['left', ...Array(count).fill('child'), 'after', 'right']);
      assert.equal(g.print(source), original);
    },
  });

  property({
    name: 'shim language source spans',
    states: ['span', 'positions', 'excerpt'],
    ...matrix({ newline: ['\r', '\n', '\r\n'], frozen: [false, true] }),
    draws: 0,
    predicate({ newline, frozen }, observe) {
      const body = ['alpha #💡', '  beta', 'gamma'].join(newline);
      const source = new g.Source(body, 'example', { line: 9, column: 3 });
      if (frozen) Object.freeze(source);
      assert.ok(g.isSource(source));
      assert.ok(!g.isSource({ body }));
      assert.throws(() => new g.Source(1), TypeError);
      for (const offset of [
        { line: 0, column: 1 },
        { line: 1, column: -1 },
      ]) {
        assert.throws(() => new g.Source(body, 'bad', offset), /positive/);
      }
      const lexer = new g.Lexer(source);
      const first = lexer.advance();
      const second = lexer.advance();
      const loc = new g.Location(first, second, source);
      const tags = [source, lexer, first, loc].map(value => Object.prototype.toString.call(value));
      assert.deepEqual(tags, [
        '[object Source]',
        '[object Lexer]',
        '[object Token]',
        '[object Location]',
      ]);
      assert.equal(first.next.kind, g.TokenKind.COMMENT);
      assert.equal(second.prev, first.next);
      observe('span', [loc.toJSON(), second.toJSON()]);
      assert.deepEqual(loc.toJSON(), { start: 0, end: body.indexOf('beta') + 4 });
      assert.deepEqual(second.toJSON(), {
        kind: g.TokenKind.NAME,
        value: 'beta',
        line: 2,
        column: 3,
      });
      const positions = [body.length, 9, second.start, 0, body.indexOf('gamma')].map(offset =>
        g.getLocation(source, offset),
      );
      observe('positions', positions);
      assert.deepEqual(positions, [
        { line: 3, column: 6 },
        { line: 1, column: 10 },
        { line: 2, column: 3 },
        { line: 1, column: 1 },
        { line: 3, column: 1 },
      ]);
      const excerpt = g.printLocation(loc);
      observe('excerpt', excerpt);
      assert.equal(excerpt, 'example:9:3\n 9 |   alpha #💡\n   |   ^\n10 |   beta');
      assert.equal(
        g.printSourceLocation(source, positions[2]),
        'example:10:3\n 9 |   alpha #💡\n10 |   beta\n   |   ^\n11 | gamma',
      );
    },
  });

  property({
    name: 'shim language error locations',
    states: ['sources', 'cause', 'rewrite'],
    ...matrix({ readFirst: [true, false], causeKind: ['error', 'object', 'explicit'] }),
    draws: 0,
    predicate({ readFirst, causeKind }, observe) {
      function named(source) {
        const token = new g.Lexer(source).advance();
        return { kind: g.Kind.NAME, value: token.value, loc: new g.Location(token, token, source) };
      }
      const first = named(new g.Source('  A', 'one'));
      const second = named(new g.Source('\nB', 'two'));
      const missing = g.parseValue('C', { noLocation: true });
      const nodes = [missing, first, second];
      const cause = Object.assign(causeKind === 'object' ? {} : new Error('private'), {
        extensions: { code: 'inherited' },
      });
      const extensions = causeKind === 'explicit' ? { code: 'explicit' } : undefined;
      const error = new g.GraphQLError('failed', { nodes, cause, extensions });
      observe('sources', error.positions);
      assert.deepEqual(error.positions, [2, 1]);
      assert.equal(error.source, first.loc.source);
      assert.deepEqual(error.locations, [
        { line: 1, column: 3 },
        { line: 2, column: 1 },
      ]);
      assert.equal(
        String(error),
        'failed\n\none:1:3\n1 |   A\n  |   ^\n\ntwo:2:1\n1 | \n2 | B\n  | ^',
      );
      assert.equal(error.cause, cause);
      assert.equal(error.originalError, causeKind === 'object' ? undefined : cause);
      const expectedCode =
        causeKind === 'object' ? undefined : (extensions ?? cause.extensions).code;
      observe('cause', error.toJSON());
      assert.equal(error.toJSON().extensions?.code, expectedCode);
      assert.ok(!JSON.stringify(error).includes('private'));
      assert.equal(Object.prototype.toString.call(error), '[object GraphQLError]');
      for (const options of [
        {},
        { nodes: missing },
        { nodes },
        { source: first.loc.source, positions: [] },
      ]) {
        const rewritten = new g.GraphQLError('original', options);
        if (readFirst) {
          assert.equal(rewritten.locations?.length, options.nodes === nodes ? 2 : undefined);
          assert.equal(rewritten.positions?.length, options.nodes === nodes ? 2 : undefined);
        }
        rewritten.message = 'public';
        rewritten.stack = 'host stack';
        rewritten.extensions = { code: 'public' };
        rewritten.positions = [0];
        rewritten.locations = [{ line: 1, column: 1 }];
        const located = g.locatedError(rewritten, first, ['list', 0]);
        observe('rewrite', located.toJSON());
        assert.equal(rewritten.stack, 'host stack');
        assert.deepEqual(rewritten.positions, [0]);
        assert.deepEqual(located.toJSON(), {
          message: 'public',
          locations: [{ line: 1, column: 1 }],
          path: ['list', 0],
          extensions: { code: 'public' },
        });
        assert.equal(g.locatedError(located, second, ['other']), located);
      }
    },
  });

  property({
    name: 'shim language syntax records',
    states: ['syntax', 'converted', 'invalid'],
    ...matrix({ prefixed: [true, false], bad: ['01', '1e+', '#\ud800', '"\\q"', '~'] }),
    draws: 0,
    predicate({ prefixed, bad }, observe) {
      const body = '#💡\r\n  ' + bad;
      const source = new g.Source(body, 'request');
      const message = prefixed ? 'Syntax Error: bad' : 'bad';
      const offset = body.length - bad.length;
      const record = { kind: 'syntax', source: body, offset, message };
      const error = g.syntaxError(source, offset, message);
      observe('syntax', error.toJSON());
      assert.deepEqual(error.toJSON(), {
        message: 'Syntax Error: bad',
        locations: [{ line: 2, column: 3 }],
      });
      assert.deepEqual(g.fromErrorRecord(record, source).toJSON(), error.toJSON());
      assert.deepEqual(g.fromErrorRecord(record).locations, error.locations);
      const locations = [{ line: 4, column: 5 }];
      const converted = g.fromErrorRecord(
        { ...record, locations, coordinate: 'A.b', extensions: { code: 'BAD' } },
        source,
      );
      observe('converted', converted.toJSON());
      assert.equal(converted.source, source);
      assert.deepEqual(converted.positions, [offset]);
      assert.deepEqual(converted.locations, locations);
      assert.deepEqual({ ...converted.extensions }, { code: 'BAD', coordinate: 'A.b' });
      for (const parse of [
        () => new g.Lexer(source).advance(),
        () => g.stripIgnoredCharacters(source),
        () => g.parseValue(source),
      ]) {
        assert.throws(parse, failure => {
          observe('invalid', failure.toJSON());
          assert.ok(failure instanceof g.GraphQLError);
          assert.equal(failure.source, source);
          assert.match(failure.message, /^Syntax Error:/);
          assert.equal(failure.locations[0].line, 2);
          assert.ok(failure.positions[0] >= offset && failure.positions[0] <= body.length);
          return true;
        });
      }
    },
  });

  property({
    name: 'shim language scalar errors',
    states: ['record', 'response'],
    examples: [0, 1022, 1023, 1024, 1025],
    arbitrary: fc.integer({ min: 1000, max: 1050 }),
    draws: 8,
    predicate(size, observe) {
      const prefix = 'a'.repeat(size);
      const message = prefix + '💡';
      const expected = size <= 1022 ? message : prefix.slice(0, 1024) + '... (truncated)';
      const path = ['field', 1];
      const cause = new g.GraphQLError(message, {
        path: ['ignored'],
        extensions: { code: 'BAD', inputPath: ['old'], coordinate: 'old' },
      });
      const extensions = { inputPath: ['new'] };
      const record = { message: 'generic', path, extensions, cause, coordinate: 'T.field' };
      const converted = {
        record: g.fromErrorRecord(record),
        response: g.fromResponseError(
          { message: record.message, path, extensions: { ...extensions, coordinate: 'T.field' } },
          cause,
        ),
      };
      for (const [phase, error] of Object.entries(converted)) {
        observe(phase, [error.message.length, error.extensions]);
        assert.equal(error.message, expected);
        assert.equal(error.cause, cause);
        assert.equal(error.originalError, cause);
        assert.deepEqual(error.path, path);
        assert.deepEqual(
          { ...error.extensions },
          { code: 'BAD', inputPath: ['new'], coordinate: 'T.field' },
        );
      }
      assert.deepEqual(cause.extensions, { code: 'BAD', inputPath: ['old'], coordinate: 'old' });
    },
  });

  property({
    name: 'shim language visitor phases',
    states: ['callbacks', 'traversal'],
    ...matrix({ mode: ['function', 'pair', 'map', 'generic'], stop: ['enter', 'leave'] }),
    draws: 0,
    predicate({ mode, stop }, observe) {
      const log = [];
      function callback(phase) {
        return node => {
          if (node.kind !== g.Kind.FIELD) return;
          const name = node.name.value;
          log.push(phase + ' ' + name);
          if (name === 'skip') return false;
          if (name === 'stop' && phase === stop) return g.BREAK;
          if (name === 'remove' && phase === 'enter') return null;
        };
      }
      const enter = callback('enter');
      const leave = callback('leave');
      const visitor = {
        function: { Field: enter, leave },
        pair: { Field: { enter, leave } },
        map: { enter: { Field: enter }, leave: { Field: leave } },
        generic: { enter, leave },
      }[mode];
      const handlers = g.getEnterLeaveForKind(visitor, g.Kind.FIELD);
      observe('callbacks', [!!handlers.enter, !!handlers.leave]);
      assert.equal(handlers.enter, enter);
      assert.equal(handlers.leave, mode === 'function' ? undefined : leave);
      const root = g.parse('{ remove skip { hidden } stop tail }');
      const result = g.visit(root, visitor);
      observe('traversal', log);
      const expected = ['enter remove', 'enter skip', 'enter stop'];
      if (stop === 'leave') expected.push(mode === 'function' ? 'enter tail' : 'leave stop');
      assert.deepEqual(log, expected);
      const fields = doc => doc.definitions[0].selectionSet.selections.map(node => node.name.value);
      assert.deepEqual(fields(result), ['skip', 'stop', 'tail']);
      assert.deepEqual(fields(root), ['remove', 'skip', 'stop', 'tail']);
    },
  });

  property({
    name: 'shim language parser entry points',
    states: ['definitions', 'constant', 'rejected'],
    ...matrix({ leading: [true, false], value: ['true', 'null', 'RED', '-1.5', '"hi"'] }),
    draws: 0,
    predicate({ leading, value }, observe) {
      const source = new g.Source(
        [
          'directive @tag(x: Int) repeatable on FIELD | OBJECT',
          'interface A { a: Int } interface B { b: Int }',
          'type T implements ' + (leading ? '& ' : '') + 'A & B @tag(x: 1) { a: Int b: Int }',
          'union U = ' + (leading ? '| ' : '') + 'T | Other',
          'extend type T { c: String }',
        ].join('\n'),
      );
      const custom = g.parse(source, { lexer: new g.Lexer(source) });
      observe(
        'definitions',
        custom.definitions.map(node => node.kind),
      );
      assert.equal(g.print(custom), g.print(g.parse(source)));
      const literal = '{ key: [' + value + '] }';
      const parser = new Parser('arg: ' + literal);
      parser.expectToken(g.TokenKind.SOF);
      const argument = parser.parseConstArgument();
      parser.expectToken(g.TokenKind.EOF);
      observe('constant', g.print(argument.value));
      assert.equal(argument.name.value, 'arg');
      assert.equal(g.print(argument.value), g.print(g.parseConstValue(literal)));
      const bad = new g.Source(leading ? 'unknown T' : '{ key: }');
      const parse = leading ? g.parse : g.parseConstValue;
      assert.throws(
        () => parse(bad, { lexer: new g.Lexer(bad) }),
        error => {
          observe('rejected', error.positions);
          assert.ok(error instanceof g.GraphQLError);
          assert.equal(error.source, bad);
          assert.deepEqual(error.positions, [leading ? 0 : bad.body.length - 1]);
          return true;
        },
      );
    },
  });

  // @ref LLP 0011#scope-decided
  property({
    name: 'shim parser nesting ceiling',
    states: ['atCeiling', 'overCeiling'],
    ...matrix({ kind: ['value', 'type'], customLexer: [false, true] }),
    draws: 0,
    predicate({ kind, customLexer }, observe) {
      const make = depth =>
        kind === 'value'
          ? '['.repeat(depth) + '1' + ']'.repeat(depth)
          : '['.repeat(depth) + 'Int' + ']'.repeat(depth);
      const parseFn = kind === 'value' ? g.parseValue : g.parseType;
      const atSrc = new g.Source(make(256));
      const atOpts = customLexer ? { lexer: new g.Lexer(atSrc) } : undefined;
      let ok;
      let atError = null;
      try {
        ok = parseFn(atSrc, atOpts);
      } catch (err) {
        atError = err;
      }
      assert.equal(atError, null, 'Expected depth 256 to succeed: ' + atError?.message);
      assert.ok(ok);
      observe('atCeiling', kind);

      const overSrc = new g.Source(make(257));
      const overOpts = customLexer ? { lexer: new g.Lexer(overSrc) } : undefined;
      assert.throws(
        () => parseFn(overSrc, overOpts),
        err => err instanceof g.GraphQLError && /maxSyntaxNesting/.test(err.message),
      );
      observe('overCeiling', kind);
    },
  });

  // @ref LLP 0011#lexer-comment-limits
  property({
    name: 'shim parser comment ceiling',
    states: ['atCeiling', 'overCeiling', 'trailing'],
    ...matrix({
      entry: ['parse', 'parseValue', 'parseConstValue', 'parseType'],
      mode: ['native', 'fresh', 'peeked'],
      limit: [0, 1, 2],
    }),
    draws: 0,
    predicate({ entry, mode, limit }, observe) {
      const body = {
        parse: '{ a }',
        parseValue: '[1]',
        parseConstValue: '[1]',
        parseType: '[Int!]',
      }[entry];
      const makeOptions = source => {
        if (mode === 'native') return { maxComments: limit };
        const lexer = new g.Lexer(source);
        if (mode === 'peeked') lexer.lookahead();
        return { lexer, maxComments: limit };
      };
      const leading = Array.from({ length: limit }, (_, i) => '# c' + i + '\n').join('');
      const atSrc = new g.Source(leading + body);
      assert.ok(g[entry](atSrc, makeOptions(atSrc)));
      observe('atCeiling', [entry, mode, limit]);

      const overSrc = new g.Source(leading + '# extra\n' + body);
      const expectedOffset = leading.length;
      assert.throws(
        () => g[entry](overSrc, makeOptions(overSrc)),
        error => {
          assert.ok(error instanceof g.GraphQLError);
          assert.equal(error.source, overSrc);
          assert.match(error.message, /too many comments/);
          assert.deepEqual(error.positions, [expectedOffset]);
          return true;
        },
      );
      observe('overCeiling', [entry, mode, limit]);

      const trailSrc = new g.Source(leading + body + ' # tail');
      const tailOffset = trailSrc.body.lastIndexOf('#');
      assert.throws(
        () => g[entry](trailSrc, makeOptions(trailSrc)),
        error => {
          assert.ok(error instanceof g.GraphQLError);
          assert.equal(error.source, trailSrc);
          assert.match(error.message, /too many comments/);
          assert.deepEqual(error.positions, [tailOffset]);
          return true;
        },
      );
      observe('trailing', [entry, mode, limit]);
    },
  });
}
