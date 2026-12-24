import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { entries } from './entries.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
const upstream = JSON.parse(readFileSync(root + 'packages/runtime/package.json', 'utf8'));

assert.deepEqual(
  manifest.exports,
  Object.fromEntries(
    entries.map(({ name }) => [
      './' + name,
      { types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` },
    ]),
  ),
  'fork/package.json must export every entry',
);
assert.match(manifest.version, new RegExp(`^${upstream.version.replaceAll('.', '\\.')}-fork\\.\\d+$`));

const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: 'inherit' });
run(process.execPath, ['scripts/build.mjs']);
run('pnpm', ['exec', 'rollup', '--silent', '-c', 'fork/rollup.config.mjs']);
copyFileSync(root + 'LICENSE.md', new URL('LICENSE.md', import.meta.url));
