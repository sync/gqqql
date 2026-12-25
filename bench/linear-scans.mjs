// @ref LLP 0013#timing-boundaries
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const load = async (name, entry = 'index') => {
  const url = new URL('../packages/' + name + '/dist/' + entry + '.js', import.meta.url);
  assert.equal(realpathSync(url), fileURLToPath(url));
  return import(url);
};
const { parse } = await load('query-parser');
const { parseSchema } = await load('schema-parser');
const { schemaFromSDL, validateSchema, typesOverlap } = await load('schema', 'internal');
const { compileVariableArguments } = await load('values', 'internal');
const { validate, specifiedRules } = await load('validation');
const { execute } = await load('execution');
const { createBuilder } = await load('builder');
const shim = await load('graphql-js');
const build = text => schemaFromSDL(parseSchema(text));
const sequence = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const filter = new RegExp(process.argv[2] ?? '.');
const windows = Number(process.env.GQQQL_SCAN_WINDOWS ?? 100);
const duration = Number(process.env.GQQQL_SCAN_MS ?? 5);
assert(Number.isInteger(windows) && windows > 0 && Number.isFinite(duration) && duration > 0);
let sink;
function measure(name, run, check, prepare) {
  if (!filter.test(name)) return;
  prepare?.(1);
  check(run());
  if (process.env.GQQQL_SCAN_CHECK) return;
  const samples = [];
  for (let i = -10; i < windows; i++) {
    let count = 0, elapsed = 0;
    do {
      const batch = name.startsWith('ancestors/128') || name.startsWith('cold-overlap/256')
        ? 1 : prepare ? 32 : 64;
      prepare?.(batch);
      const start = performance.now();
      for (let j = 0; j < batch; j++) sink = run();
      elapsed += performance.now() - start;
      count += batch;
    } while (elapsed < duration);
    if (i >= 0) samples.push(elapsed * 1e6 / count);
  }
  samples.sort((a, b) => a - b);
  const at = p => samples[Math.ceil(p * samples.length) - 1];
  console.log(JSON.stringify({ name, windows, median: at(.5), p75: at(.75), p99: at(.99), samples }));
}
for (const n of [1, 4, 128]) {
  const names = sequence(n, i => 'a' + i);
  const schema = build('type Query { echo(' + names.map(k => k + ':Int').join(' ') + '):Int }');
  const definitions = schema.types.get('Query').fields[0].arguments;
  for (const order of ['ordered', 'reverse', 'missing']) {
    const keys = order === 'ordered' ? names : [...names].reverse();
    if (order === 'missing') keys[0] = 'unknown';
    const text = 'query($v:Int){' + (n > 4 ? '__typename '.repeat(20) : '') + 'echo(' + keys.map(k => k + ':$v').join(' ') + ')}';
    const args = parse(text).definitions[0].selectionSet.selections.at(-1).arguments;
    measure('arguments/' + n + '/' + order, () => compileVariableArguments(schema, definitions, args),
      slots => assert.deepEqual(slots?.map(slot => slot.slice(0, 2)), order === 'missing' ? undefined : names.map(k => [k, 'v'])));
    if (order !== 'ordered') continue;
    const options = { schema, variables: { v: 7 }, plainResolvers: { 'Query.echo': (_, args) => args.a0 } };
    const request = () => ({ ...options, document: parse(text) });
    const check = result => assert.equal(result.data?.echo, 7);
    let pool;
    measure('admission/' + n, () => execute(pool.pop()), check, count => {
      pool = sequence(count, request);
      for (const input of pool) execute(input);
    });
    const hot = request();
    execute(hot);
    execute(hot);
    measure('reuse/' + n, () => execute(hot), check);
  }
}
for (const n of [0, 1, 31, 32, 33, 256]) {
  for (const position of n ? ['first', 'last', 'miss'] : ['miss']) {
    const members = sequence(n, i => 'T' + i);
    if (position !== 'miss') members[position === 'first' ? 0 : n - 1] = 'Subscription';
    const text = 'type Query { x:Int } type Subscription { x:Int } union U' +
      (n ? ' = ' + members.join(' | ') : '') + ' ' +
      members.filter(x => x !== 'Subscription').map(x => 'type ' + x + ' { x:Int }').join(' ');
    const schema = build(text);
    const document = parse('subscription { ... on U { x } }');
    const rules = [specifiedRules.singleRootField];
    measure('subscription/' + n + '/' + position, () => validate(schema, { ...document }, { rules }),
      errors => assert.equal(errors.length, Number(position === 'miss')));
    const source = '{ ... on U { x } }';
    const run = document => shim.executeSync({ ...input, document });
    const check = result => assert.deepEqual(Object.keys(result.data), position === 'miss' ? [] : ['x']);
    const routed = shim.buildSchema(text.replace('type Query', 'type Other').replaceAll('Subscription', 'Query'));
    const input = { schema: routed, rootValue: { x: 1 } };
    let pool;
    measure('routing/' + n + '/' + position, () => run(pool.pop()), check,
      count => { pool = sequence(count, () => shim.parse(source)); });
    if (position === 'last') {
      const cached = shim.parse(source);
      measure('cached/' + n, () => run(cached), check);
      measure('parse-route/' + n, () => run(shim.parse(source)), check);
    }
  }
}
for (const n of [4, 256]) {
  const names = sequence(n, i => 'T' + i);
  const other = sequence(n, i => 'O' + i);
  const types = [...names, ...other].map(k => 'type ' + k + ' { x:Int }').join(' ');
  for (const hit of ['early', 'late', 'absent']) {
    const right = [...other];
    if (hit !== 'absent') right[n - 1] = names[hit === 'early' ? 0 : n - 1];
    const schema = build('type Query { x:Int } union A = ' + names.join('|') + ' union B = ' + right.join('|') + ' ' + types);
    const wrapper = shim.wrapSchema(schema);
    const overlap = s => shim.doTypesOverlap(s, s.getType('A'), s.getType('B'));
    const check = result => assert.equal(result, hit !== 'absent');
    measure('warm-overlap/' + n + '/' + hit, () => overlap(wrapper), check);
    let cold;
    measure('cold-overlap/' + n + '/' + hit, () => overlap(shim.wrapSchema(cold.pop())), check,
      count => { cold = sequence(count, () => ({ ...schema })); });
    const foreign = { ...schema, possibleTypes: new Map([...schema.possibleTypes].map(([k, v]) => [k, [...v]])) };
    measure('external-overlap/' + n + '/' + hit, () => typesOverlap(foreign, schema.types.get('A'), schema.types.get('B')), check);
  }
}
for (const n of [2, 128]) {
  const t = createBuilder();
  const query = t.queryType(t.objectRef()('Query'), { fields: f => ({ x: f.int() }) });
  const ref = t.objectRef()('User');
  const fragments = sequence(n, i => t.object(ref, { fields: f => ({ ['x' + i]: f.int() }) }));
  for (const copies of [1, 4]) {
    const types = sequence(copies, () => fragments).flat();
    measure('fragments/' + n + '/' + copies, () => t.schema({ query, types }),
      bundle => assert.equal(bundle.schema.types.get('User').fields.length, n));
  }
  const refs = sequence(n, i => t.interfaceRef()('I' + i));
  const types = refs.map((r, i) => t.interface(r, { interfaces: refs.slice(0, i), fields: f => ({ x: f.int() }), resolveType: () => 'User' }));
  measure('ancestors/' + n, () => t.schema({ query, types }), bundle => assert(bundle.schema.types.has('I0')));
  for (const extensions of [false, true]) {
    const directives = sequence(n, i => new shim.GraphQLDirective({ name: 'd' + i, locations: ['FIELD'], extensionASTNodes: extensions ? [{ directives: [] }] : [] }));
    measure('directives/' + n + '/' + extensions, () => shim.toNativeSchema(new shim.GraphQLSchema({ directives })),
      schema => assert(schema.directives.has('d0')));
  }
  const invalid = build('type Query { x:Int } ' + 'scalar String '.repeat(n));
  measure('reserved/' + n, () => validateSchema(invalid, ['typeNameNotBuiltin']),
    issues => assert.equal(issues.length, 1));
}

for (const count of [1, 128]) {
  const int = shim.GraphQLInt;
  const list = type => new shim.GraphQLList(type);
  const part = new shim.GraphQLInputObjectType({ name: 'Part', fields: { a: { type: int }, b: { type: int } } });
  const box = new shim.GraphQLInputObjectType({ name: 'Box', fields: { ids: { type: list(int) }, inner: { type: part } } });
  const parts = sequence(32, i => ({ a: i, b: i + 1 }));
  const value = { ids: sequence(32, i => i), inner: parts[0] };
  const source = '{ids:[' + value.ids.join(',') + '],inner:{a:0,b:1}}';
  const parents = sequence(count, () => ({}));
  const read = x => x.ids[31] + x.inner.b;
  for (const [name, arg, result] of [
    ['explicit', { type: box }, read],
    ['external', { type: box, default: { value } }, read],
    ['literal', { type: box, default: { literal: shim.parseConstValue(source) } }, read],
    ['list', { type: list(part), default: { value: parts } }, x => x[31].b],
  ]) {
    const f = { type: int, args: { x: arg }, resolve: (_, args) => result(args.x) };
    const host = new shim.GraphQLObjectType({ name: 'Host', fields: { f } });
    const hosts = { type: list(host), resolve: () => parents };
    const query = new shim.GraphQLObjectType({ name: 'Query', fields: { hosts } });
    const schema = new shim.GraphQLSchema({ query });
    const document = shim.parse(name === 'explicit' ? '{hosts{f(x:' + source + ')}}' : '{hosts{f}}');
    measure('defaults/' + count + '/' + name, () => shim.executeSync({ schema, document }), response => {
      assert.equal(response.errors, undefined);
      assert.equal(response.data.hosts.length, count);
      assert(response.data.hosts.every(row => row.f === 32));
    });
  }
}
