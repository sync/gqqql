// @ref LLP 0022#report-coverage
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildSchema, executeSubscriptionEvent, parse, validateSubscriptionArgs } from '@gqqql/graphql-js';
import { kitRoot } from './kit-metadata.mjs';

export async function checkSubscriptionPropagation() {
  const { loadFixtures } = await import(new URL('kit/fixtures.mjs', kitRoot));
  const { choicesFor } = await import(new URL('kit/execution/drive.mjs', kitRoot));
  const { normalize, caseToTla, evaluate, leafValue } = await import(new URL('kit/execution/check.mjs', kitRoot));
  const fixture = loadFixtures(fileURLToPath(new URL('fixtures/', kitRoot))).find(f => f.id === 'noPropagation');
  assert.equal(fixture?.errorPropagation, false);
  const schema = buildSchema(`${fixture.sdl}
    directive @experimental_disableErrorPropagation on SUBSCRIPTION
    type Subscription { event: Query! }
  `);
  const document = parse(`subscription @experimental_disableErrorPropagation { event ${fixture.document} }`);
  const args = validateSubscriptionArgs({ schema, document });
  assert.equal(args.errorPropagation, false);

  const cases = [];
  const pending = [[]];
  while (pending.length) {
    const choices = pending.pop();
    const trace = [];
    const result = await executeSubscriptionEvent({
      ...args,
      rootValue: {},
      fieldResolver(_parent, _args, _context, info) {
        const path = [];
        for (let node = info.path; node; node = node.prev) path.unshift(node.key);
        assert.equal(path.shift(), 'event');
        if (!path.length) return {};
        const parent = fixture.schema.getType(info.parentType.name);
        const type = parent.getFields()[info.fieldName].type;
        const index = trace.length / 2;
        if (index === choices.length) {
          const [first, ...rest] = choicesFor(fixture, type, fixture.invalidResults);
          for (const other of rest) pending.push([...choices, other]);
          choices.push(first);
        }
        const outcome = choices[index];
        trace.push({ call: path, type: String(info.returnType) }, { settle: path, outcome });
        switch (outcome.kind) {
          case 'error': throw new Error('fixture failure');
          case 'null': return null;
          case 'object': return {};
          case 'leaf': return leafValue(type);
          default: throw new Error('Unexpected fixture outcome ' + outcome.kind);
        }
      },
    });
    assert.deepEqual(Object.keys(result.data), ['event']);
    const response = { data: result.data.event };
    if (result.errors) response.errors = result.errors.map(error => {
      assert.equal(error.path[0], 'event');
      return { ...error.toJSON(), path: error.path.slice(1) };
    });
    const normalized = normalize(fixture, { fixture: fixture.id, trace, response });
    assert.deepEqual(normalized.problems ?? [], []);
    assert.deepEqual(normalized.warningIds.filter(id => id !== 'errorLocationsPresent'), []);
    cases.push(normalized.case);
  }
  assert.equal(cases.length, 51);
  const failed = cases.find(c => c.errors.some(path => path[0] === 'version'));
  assert.ok(failed);
  const control = { ...failed, data: null };
  const verdicts = await evaluate([...cases, control].map(c => caseToTla(fixture, c)));
  assert.equal(verdicts.length, cases.length + 1);
  const rejected = verdicts.pop();
  assert.ok(rejected.failures.includes('dataMatches'), JSON.stringify(rejected));
  for (const [index, verdict] of verdicts.entries()) {
    assert.deepEqual(verdict.failures, [], JSON.stringify({ case: cases[index], verdict }));
  }
  return cases.length;
}
