import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { entries } from './entries.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const installed = process.env.GQQQL_FORK_INSTALLED;
if (!installed) throw new Error('Set GQQQL_FORK_INSTALLED to the installed package');

const manifest = JSON.parse(readFileSync(resolve(installed, 'package.json'), 'utf8'));
const target = (name: string) => resolve(installed, manifest.exports['./' + name].default);
const bySpecifier = new Map(entries.map(entry => [entry.specifier, target(entry.name)]));
const bySource = new Map(entries.map(entry => [entry.source, target(entry.name)]));
const entryOf = (path: string) => bySource.get(path + '.ts') ?? bySource.get(path + '/index.ts');
const bundled = new Set(entries.map(entry => entry.name.split('/')[0]));

function reachesPrivateSource(file: string): boolean {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(/(?:from|import\(|import|mock\()\s*'(\.{1,2}(?:\/[^']*)?)'/g)].some(([, id]) => {
    const path = resolve(dirname(file), id);
    if (path.startsWith(root + 'verification/helpers/')) return false;
    if (path.includes('/__tests__/')) return reachesPrivateSource(path + '.ts');
    return !entryOf(path);
  });
}

const include: string[] = [];
const skipped: string[] = [];
for (const name of readdirSync(root + 'packages')) {
  if (name === 'README.md') continue;
  for (const file of readdirSync(`${root}packages/${name}/src`, { recursive: true, encoding: 'utf8' })) {
    if (!/__tests__\/.*\.test\.ts$/.test(file)) continue;
    const path = `${root}packages/${name}/src/${file}`;
    (bundled.has(name) && reachesPrivateSource(path) ? skipped : include).push(path);
  }
}
for (const file of readdirSync(root + 'bench/differential/__tests__')) {
  include.push(`${root}bench/differential/__tests__/${file}`);
}
const spiesOnEntry = [
  'admits standalone fragment grammar with token limit',
  '(?:HTTP|WebSocket) validates by default and explicitly',
  'HTTP and WebSocket both validate the active schema',
];
console.log(`${include.length} suites run against ${installed}. ${skipped.length} import private source and are left out.`);

export default defineConfig({
  root,
  plugins: [
    {
      name: 'installed-package',
      enforce: 'pre',
      resolveId(id, importer) {
        const file = bySpecifier.get(id);
        if (file) return file;
        if (importer && id.startsWith('.')) return entryOf(resolve(dirname(importer), id));
      },
    },
  ],
  ssr: { resolve: { conditions: ['gqqql-source', 'module', 'node', 'development|production'] } },
  test: {
    include,
    testNamePattern: new RegExp(`^(?!${spiesOnEntry.join('|')})`),
    server: { deps: { inline: [/@gqqql\//, /@dblechoc\//] } },
  },
});
