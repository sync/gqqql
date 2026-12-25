// @ref LLP 0022#conformance-runner
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const args = process.argv.slice(2);
if (args.length > 1 || args.length === 1 && args[0] !== '--trusted') {
  console.error('Usage: node kit.mjs [--trusted]');
  process.exit(1);
}
const [{ capabilities }, { runCoordinateParse }, { coordinate }, { AREAS }, { acceptsKitReport }] = await Promise.all([
  import('./adapter.mjs'), import('./coordinate-parse.mjs'), import('./parser-binding.mjs'),
  import('./kit-metadata.mjs'), import('./report-gate.mjs'),
]);

const directory = fileURLToPath(new URL('.', import.meta.url));
const trusted = args[0] === '--trusted';
const areas = trusted ? ['introspect', 'coerce', 'execution'] : [...AREAS.filter(area => area !== 'execution'), 'execution'];
const adapter = trusted ? 'trusted-adapter.mjs' : 'adapter.mjs';
for (const area of areas) {
  if (!capabilities.includes(area)) throw new Error(`The adapter must claim graphql-tla ${area}.`);
}

function run(area, report) {
  const args = ['exec', 'graphql-tla', 'run', area, '--adapter', 'node ' + adapter, '--strict'];
  if (report) args.push('--report', report);
  const result = spawnSync('pnpm', args, { cwd: directory, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`graphql-tla ${area} terminated with ${result.signal}.`);
  return result.status;
}

const reports = resolve(directory, 'reports');
mkdirSync(reports, { recursive: true });
const scratch = mkdtempSync(resolve(reports, '.kit-'));
const completed = [];
try {
  for (const area of areas) {
    const reportPath = resolve(scratch, `${area}.json`);
    const status = run(area, reportPath);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (!acceptsKitReport(area, status, report)) {
      throw new Error(`graphql-tla failed the strict gate for ${area}.`);
    }
    if (trusted) {
      const ordinary = JSON.parse(readFileSync(resolve(reports, `${area}.json`), 'utf8'));
      ordinary.provenance.date = report.provenance.date;
      if (!isDeepStrictEqual(ordinary, report)) {
        throw new Error(`The trusted runner changed the ${area} kit report.`);
      }
      console.log(`Trusted runner matched the ordinary ${area} report.`);
    }
    completed.push(area);
  }
  if (!trusted) {
    const { checkSubscriptionPropagation } = await import('./subscription-propagation.mjs');
    console.log(`Subscription propagation: ${await checkSubscriptionPropagation()} cases passed.`);
    const syntax = runCoordinateParse(coordinate);
    console.log(`Coordinate syntax: ${syntax.passed}/${syntax.submitted} vectors passed.`);
    if (!syntax.ok) {
      for (const failure of syntax.failures) console.error(JSON.stringify(failure));
      throw new Error('Coordinate syntax verification failed.');
    }
    writeFileSync(resolve(scratch, 'coordinate-parse.json'), JSON.stringify(syntax, null, 2) + '\n');
    completed.push('coordinate-parse');
    for (const area of completed) {
      renameSync(resolve(scratch, `${area}.json`), resolve(reports, `${area}.json`));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
