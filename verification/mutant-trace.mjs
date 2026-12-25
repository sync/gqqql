// @ref LLP 0022#model-runner
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseModule } from 'tla-ts-artifacts';
import { actionProperties } from './model-evidence.mjs';

function textAt(source, { start, end }) {
  const lines = source.split('\n').slice(start.line - 1, end.line);
  lines[lines.length - 1] = lines.at(-1).slice(0, end.column);
  lines[0] = lines[0].slice(start.column - 1);
  return lines.join('\n');
}

export function assertHandwrittenMutation(original, changed, properties, name) {
  const before = parseModule(original);
  const after = parseModule(changed);
  const protectedNames = new Set(['Init', 'Spec', 'Vars', 'vars', ...properties]);
  for (const def of before.definitions) {
    if (protectedNames.has(def.name)) continue;
    const replacement = after.definitions.find(other => other.name === def.name);
    if (!replacement) continue;
    const body = textAt(original, def.bodyRange);
    const updated = textAt(changed, replacement.bodyRange);
    if (body === updated) continue;
    const { line, column } = def.bodyRange.start;
    const offset = original.split('\n').slice(0, line - 1).join('\n').length + column;
    if (original.slice(0, offset) + updated + original.slice(offset + body.length) === changed) return;
  }
  throw new Error(`${name}: expected a single operator mutation preserving declarations, settings and properties`);
}

function replayModel(directory, module) {
  const variables = [];
  const modules = new Set();
  let fairness;
  function visit(file) {
    if (modules.has(file) || !existsSync(join(directory, file))) return;
    const source = readFileSync(join(directory, file), 'utf8');
    const model = parseModule(source);
    modules.add(file);
    for (const base of model.extends) visit(base + '.tla');
    for (const variable of model.variables) variables.push(variable.name);
    const spec = model.definitions.find(def => def.name === 'Spec');
    if (spec) {
      const expression = textAt(source, spec.bodyRange).replace(/\s+/g, '');
      const match = /^(?:\/\\)?Init\/\\\[\]\[Next\]_([vV]ars)(\/\\WF_\1\(Next\))?$/.exec(expression);
      if (!match || fairness !== undefined) throw new Error(`${file}: unsupported replay specification`);
      fairness = match[2] ? ` /\\ WF_${match[1]}(Next)` : '';
    }
  }
  visit(module);
  if (!variables.length || fairness === undefined) throw new Error(`${module}: missing replay specification`);
  return { modules, variables, fairness };
}

function importedAction(directory) {
  const source = readFileSync(join(directory, 'GraphQLResponse.tla'), 'utf8');
  const spec = parseModule(source).definitions.find(def => def.name === 'Spec');
  const action = spec.body.operands.find(node => node.kind === 'Always' && node.expression.action?.name === 'Next');
  const { start, end } = action.location.range;
  return `line ${start.line}, col ${start.column} to line ${end.line}, col ${end.column} of module GraphQLResponse`;
}

export function readCounterexample({ status, output }, identity, model, replay = false) {
  const { module, kind, property, scenario } = identity;
  function invalid(reason) {
    throw new Error(`${module} ${kind} ${property} (${scenario}): ${reason}\n${output}`);
  }
  const errors = output.match(/^Error:.*$/gm) ?? [];
  const invariant = kind === 'INVARIANT';
  const imported = module === 'BreadthConformance.tla' && property === 'Refines';
  const action = imported || actionProperties.has(module + ':' + property);
  const temporal = !invariant && !action;
  const expected = invariant ? `Invariant ${property} is violated.`
    : action ? `Action property ${imported ? model.imported : property} is violated.`
    : `Temporal property ${property} was violated.`;
  const heading = temporal ? 'Error: The following behavior constitutes a counter-example:'
    : 'Error: The behavior up to this point is:';
  const unnamed = temporal && errors[0] === 'Error: Temporal properties were violated.';
  const loaded = 'Semantic processing of module ' + module.slice(0, -4) + '\n';
  if (status !== (invariant ? 12 : 13) || errors.length !== 2 || errors[1] !== heading ||
      (!unnamed && errors[0] !== 'Error: ' + expected) || output.includes('No error has been found') ||
      !output.includes(loaded)) {
    invalid('unexpected isolated violation');
  }

  const summary = /^(\d[\d,]*) states? generated, (\d[\d,]*) distinct states? found, (\d[\d,]*) states? left on queue\.$/gm;
  const totals = [...output.matchAll(summary)];
  const start = output.indexOf(heading) + heading.length;
  if (totals.length !== 1 || totals[0].index <= start || !/^Finished in /m.test(output.slice(totals[0].index))) {
    invalid('missing final counterexample statistics');
  }
  const [generated, distinct, queued] = totals[0].slice(1).map(value => Number(value.replaceAll(',', '')));
  if (!distinct || generated < distinct || (replay && queued !== 0)) invalid('incomplete counterexample search');

  let finish = totals[0].index;
  if (temporal) {
    const check = /^Checking (?:[\d,]+ branches of )?temporal properties for the (complete|current) state space/gm;
    const scope = [...output.slice(0, start).matchAll(check)].at(-1)?.[1];
    finish = output.indexOf('Finished checking temporal properties', start);
    if (!scope || (replay && scope !== 'complete') || finish < start || finish > totals[0].index) {
      invalid('incomplete temporal counterexample');
    }
  }
  const trace = output.slice(start, finish).trim().split(/\n\n+/);
  let loop;
  if (temporal) {
    const end = trace.pop();
    const back = /^Back to state (\d+): <.+>$/.exec(end);
    if (back && +back[1] > 0 && +back[1] <= trace.length) loop = +back[1];
    else if (end !== `State ${trace.length + 1}: Stuttering`) invalid('missing temporal cycle');
    else loop = 0;
  }
  const keys = replay ? [...model.variables, 'replayStep'] : model.variables;
  if (trace.length < 2) invalid('missing violating transition');
  if (replay && distinct !== trace.length) invalid('incomplete replay');
  const states = trace.map((block, index) => {
    const [header, ...lines] = block.split('\n');
    const step = /^State (\d+): <.+ of module (\w+)>$/.exec(header);
    if (index === 0 ? header !== 'State 1: <Initial predicate>'
      : !step || +step[1] !== index + 1 || !model.modules.has(step[2] + '.tla')) {
      invalid('unexpected trace step');
    }
    const values = new Map();
    for (const field of lines.join('\n').split(/^(?:\/\\ )/m).filter(Boolean)) {
      const entry = /^(\w+) = (?:\n *)?([\s\S]+)$/.exec(field.trim());
      if (!entry || values.has(entry[1])) invalid('invalid trace assignment');
      values.set(entry[1], entry[2]);
    }
    if (values.size !== keys.length || !keys.every(key => values.has(key)) ||
        (replay && values.get('replayStep') !== String(index + 1))) invalid('incomplete trace state');
    return model.variables.map(key => values.get(key));
  });
  return { states, loop };
}

function constrain(source, { variables, fairness }, { states, loop }) {
  const next = loop ? `IF replayStep = ${states.length} THEN ${loop} ELSE replayStep + 1` : 'replayStep + 1';
  const replay = String.raw`VARIABLE replayStep
ReplayStates == <<
${states.map(values => '<<' + values.join(', ') + '>>').join(',\n')}
>>
ReplayValues == <<${variables.join(', ')}>>
ReplayInit == Init /\ replayStep = 1 /\ ReplayValues = ReplayStates[1]
ReplayNext ==
  /\ replayStep ${loop ? '<=' : '<'} ${states.length}
  /\ replayStep' = ${next}
  /\ Next
  /\ ReplayValues' = ReplayStates[replayStep']
ReplaySpec == ReplayInit /\ [][ReplayNext]_<<replayStep, ReplayValues>>${fairness}
====
`;
  return source.replace(/^====+$/m, () => replay);
}

export async function verifyCounterexample(directory, identity, run) {
  const { module, property } = identity;
  const model = replayModel(directory, module);
  if (module === 'BreadthConformance.tla' && property === 'Refines') model.imported = importedAction(directory);
  const trace = readCounterexample(await run(false), identity, model);
  const path = join(directory, module);
  const original = readFileSync(path, 'utf8');
  try {
    writeFileSync(path, constrain(original, model, trace));
    const replay = readCounterexample(await run(true), identity, model, true);
    if (replay.states.length !== trace.states.length || replay.loop !== trace.loop) {
      throw new Error(`${module}: ${property} counterexample did not reproduce at the reported step or cycle`);
    }
  } finally {
    writeFileSync(path, original);
  }
}
