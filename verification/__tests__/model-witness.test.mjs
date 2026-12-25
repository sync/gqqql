// @ref LLP 0022#inspecting-a-streambatch-trace
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { runChecker } from '@0no-co/graphql-tla/checker';
import mutants from '../../packages/execution/tla/stream-batch.mutants.mjs';
import { assertPass } from '../model-evidence.mjs';
import { witnessCases } from '../model-witness-cases.mjs';
import { inspectTrace, runWitnesses } from '../model-witness.mjs';

const cli = fileURLToPath(new URL('../model-witness-cli.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../../.scratch/', import.meta.url));
let root;
let evidence;

beforeAll(async () => {
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, 'test-witness-'));
  evidence = await runWitnesses(root);
}, 60_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function fixture(module, scenario, name) {
  const entry = witnessCases.find(item => item.module === module && item.scenario === scenario);
  const probe = entry.probes.find(item => item.name === name);
  const output = readFileSync(join(root, module + '-' + scenario, name, 'output.txt'), 'utf8');
  const status = probe.disabled ? 0 : probe.type === 'state' ? 12 : 13;
  return { probe, result: { status, output } };
}

test('checks both stream scenarios, the HTTP limit domain and the two installed properties', () => {
  expect(evidence.map(({ module, scenario, kind, property, name, control }) =>
    [module, scenario, kind, property, name, control ? 'control' : 'witness'].join(' '),
  )).toEqual([
    'StreamBatch.tla nonNull INVARIANT LoaderNullEnforcesBoundary LoaderNull witness',
    'StreamBatch.tla nonNull INVARIANT ValidBatchEmission StagedPrefix witness',
    'StreamBatch.tla nullable INVARIANT LoaderNullEnforcesBoundary LoaderNull control',
    'StreamBatch.tla nullable INVARIANT ValidBatchEmission StagedPrefix witness',
    'HttpBatch.tla default INVARIANT Bounded Limit1 witness',
    'HttpBatch.tla default INVARIANT Bounded Limit2 witness',
    'HttpBatch.tla default INVARIANT Bounded Limit3 witness',
    'Mutation.tla default PROPERTY effectsInDocumentOrder SecondWrite witness',
    'Subscription.tla default PROPERTY sourceIsCleanedUp PendingForever control',
    'Subscription.tla default PROPERTY sourceIsCleanedUp Cleanup witness',
  ]);
});

test('the nullable control disables the required premise while still reaching a null loader', () => {
  const required = fixture('StreamBatch.tla', 'nonNull', 'LoaderNull');
  const disabled = fixture('StreamBatch.tla', 'nullable', 'LoaderNull');
  expect(disabled.probe.trigger).toBe(required.probe.trigger);
  expect(() => inspectTrace(required.probe, disabled.result)).toThrow('Expected a probe violation');
  expect(() => inspectTrace(disabled.probe, required.result)).toThrow('excluded control');
  const nullable = fixture('StreamBatch.tla', 'nullable', 'StagedPrefix');
  expect(nullable.result.output).toContain('FailNonNull(2,TRUE)');
  const staged = fixture('StreamBatch.tla', 'nonNull', 'StagedPrefix');
  expect(() => inspectTrace(staged.probe, nullable.result)).toThrow();
});

function alteredProbe(module, scenario, name, find, replace) {
  const original = join(root, module + '-' + scenario, name);
  const cwd = mkdtempSync(join(root, 'altered-'));
  const cfg = module.replace(/\.tla$/, '.cfg');
  const source = readFileSync(join(original, module), 'utf8');
  expect(source).toContain(find);
  writeFileSync(join(cwd, module), source.replace(find, replace));
  writeFileSync(join(cwd, cfg), readFileSync(join(original, cfg)));
  return runChecker(['-workers', '1', module], { cwd });
}

test.each([
  ['StreamBatch.tla', 'nonNull', 'LoaderNull', 'StartLoader(i) ==', 'StartLoader(i) ==\n  /\\ i # 2'],
  ['HttpBatch.tla', 'default', 'Limit2', 'Cardinality(active) < limit', 'Cardinality(active) < 1'],
])('disabling the trigger in %s leaves the probe without a counterexample', async (
  module, scenario, name, find, replace,
) => {
  const result = await alteredProbe(module, scenario, name, find, replace);
  assertPass(result, name, module, []);
  const { probe } = fixture(module, scenario, name);
  expect(() => inspectTrace(probe, result)).toThrow('Expected a probe violation');
});

test('dropping weak fairness for returnSource permits stuttering with cleanup pending', async () => {
  const { status, output } = await alteredProbe(
    'Subscription.tla', 'default', 'PendingForever', '  /\\ WF_vars(returnSource)\n', '',
  );
  expect(status).toBe(13);
  expect(output).toContain('Error: Temporal property NoPendingForever was violated.');
  const [last, cycle] = output.split(/^State /m).slice(-2);
  expect(last).toContain('returnRequested = TRUE');
  expect(last).toContain('sourceReturned = FALSE');
  expect(cycle).toMatch(/^\d+: Stuttering/);
});

test('checks the selected copy and rejects a replay, changed scenario or mutant', async () => {
  const mutant = mutants.find(item => item.property === 'LoaderNullEnforcesBoundary');
  for (const fault of ['Wrong model copy', 'Changed scenario configuration', 'Changed model copy']) {
    const directory = mkdtempSync(join(root, 'negative-'));
    await expect(runWitnesses(directory, async (args, { cwd }) => {
      if (cwd.endsWith('clean')) return runChecker(args, { cwd });
      if (fault === 'Wrong model copy') return fixture('StreamBatch.tla', 'nonNull', 'LoaderNull').result;
      const file = join(cwd, fault === 'Changed model copy' ? 'StreamBatch.tla' : 'StreamBatch.cfg');
      const source = readFileSync(file, 'utf8');
      const changed = fault === 'Changed model copy'
        ? source.replace(mutant.find, mutant.replace)
        : source.replace('Required = TRUE', 'Required = FALSE');
      writeFileSync(file, changed);
      return runChecker(args, { cwd });
    })).rejects.toThrow(fault);
  }
}, 30_000);

test('requires both sides of the action and the exact named violation', () => {
  const { probe, result } = fixture('Mutation.tla', 'default', 'SecondWrite');
  for (const output of [
    result.output.replaceAll('effected = {"first"}', 'effected = {}'),
    result.output.replace('writeEffect("second",FALSE)', 'writeEffect("first",FALSE)'),
    result.output.replace('NoSecondWrite', 'Other'),
    result.output + '\nError: unexpected failure',
    result.output.split('State 1:')[0],
  ]) {
    expect(() => inspectTrace(probe, { ...result, output })).toThrow();
  }
});

test('a pending prefix or a missing fair continuation cannot establish cleanup', () => {
  const { probe, result } = fixture('Subscription.tla', 'default', 'Cleanup');
  const pending = fixture('Subscription.tla', 'default', 'PendingForever');
  expect(() => inspectTrace(probe, pending.result)).toThrow('Expected a probe violation');
  for (const output of [
    result.output.split('State 4:')[0],
    result.output.replace('State 6: Stuttering', ''),
    result.output.replace('State 6: Stuttering', 'State 6: Back to state 3'),
    result.output.replaceAll('sourceReturned = TRUE', 'sourceReturned = FALSE'),
    result.output.replace('Finished checking temporal properties', ''),
  ]) {
    expect(() => inspectTrace(probe, { ...result, output })).toThrow();
  }
});

test('rejects unrecognized arguments before loading the checker', () => {
  const child = spawnSync(process.execPath, [cli, '--checker', 'other'], { encoding: 'utf8' });
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('Usage:');
});
