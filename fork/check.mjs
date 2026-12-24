import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fork = fileURLToPath(new URL('./', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'gqqql-fork-')));
const run = (command, args, options) =>
  execFileSync(command, args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options });

const [packed] = JSON.parse(
  run('npm', ['pack', process.argv[2] ?? '.', '--json', '--pack-destination', directory], {
    cwd: fork,
  }),
);
const tarball = join(directory, packed.filename);
const files = packed.files.map(file => file.path);
assert(
  files.every(name => /^(?:package\.json|README\.md|LICENSE\.md|dist\/.+\.(?:js|js\.map|d\.ts))$/.test(name)),
  'unexpected packed file',
);
assert(!files.some(name => /__tests__|\.test[.-]|\.bench\./.test(name)), 'packed test');

writeFileSync(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball]);
const installed = join(directory, 'node_modules/@dblechoc/gqqql');
const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
assert.equal(manifest.name, '@dblechoc/gqqql');
assert.equal(manifest.dependencies, undefined);
assert(readFileSync(join(installed, 'LICENSE.md'), 'utf8').includes('Copyright (c) 2026 Phil Pluckthun'));
const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'));
assert.deepEqual(Object.keys(lock.packages), ['', 'node_modules/@dblechoc/gqqql']);
assert.deepEqual(
  files.filter(name => name.endsWith('.js') && /from 'node:/.test(readFileSync(join(installed, name), 'utf8'))),
  ['dist/runtime/node.js'],
  'only the Node entry may import Node modules',
);
for (const name of files.filter(name => name.endsWith('.js'))) {
  const code = readFileSync(join(installed, name), 'utf8')
    .replace(/^(?:import|export)\b[^;(]*;$/gm, '')
    .replace(/^\/\/# sourceMappingURL=.*$/m, '');
  const map = JSON.parse(readFileSync(join(installed, name + '.map'), 'utf8'));
  assert(!code.trim() || (map.mappings && map.sources.length), `${name} has an empty source map`);
  assert(map.sources.every((_, index) => map.sourcesContent?.[index]), `${name} lacks its sources`);
}

const names = Object.keys(manifest.exports).map(path => '@dblechoc/gqqql' + path.slice(1));
const quoted = names.map(name => JSON.stringify(name));
writeFileSync(
  join(directory, 'entries.ts'),
  quoted.map((name, i) => `import * as entry${i} from ${name}; void entry${i};`).join('\n'),
);
const [, example] = /^```ts\n([\s\S]*?)^```/m.exec(readFileSync(join(installed, 'README.md'), 'utf8'));
writeFileSync(join(directory, 'example.ts'), example);
writeFileSync(join(directory, 'load.mjs'), quoted.map(name => `await import(${name});`).join('\n'));
writeFileSync(join(directory, 'load.cjs'), quoted.map(name => `require(${name});`).join('\n'));
run(process.execPath, ['load.mjs']);
if (process.features.require_module) run(process.execPath, ['load.cjs']);

const typescript = join(root, 'node_modules/typescript/bin/tsc');
for (const [module, moduleResolution] of [['NodeNext', 'NodeNext'], ['ESNext', 'Bundler']]) {
  writeFileSync(
    join(directory, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module, moduleResolution, target: 'ES2022', outDir: 'out', strict: true, skipLibCheck: false,
        types: ['node'], typeRoots: [join(root, 'node_modules/@types')],
      },
      files: ['entries.ts', 'example.ts'],
    }),
  );
  run(process.execPath, [typescript, '-p', directory], { stdio: 'inherit' });
}
const payloads = run(process.execPath, ['out/example.js']).trim().split('\n').map(line => JSON.parse(line));
assert.deepEqual(payloads, [
  { data: { product: { name: 'Pen' } }, pending: [{ id: '0', path: ['product'] }], hasNext: true },
  { hasNext: false, incremental: [{ id: '0', data: { reviews: ['Writes well'] } }], completed: [{ id: '0' }] },
]);

run('pnpm', ['exec', 'vitest', 'run', '--config', 'fork/vitest.config.ts'], {
  cwd: root, stdio: 'inherit', env: { ...process.env, GQQQL_FORK_INSTALLED: installed },
});
console.log(`Checked ${names.length} entries in ${files.length} files.\nTarball: ${tarball}\nIntegrity: ${packed.integrity}`);
