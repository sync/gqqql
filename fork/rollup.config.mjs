import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dts } from 'rollup-plugin-dts';
import { entries } from './entries.mjs';

const dir = 'fork/dist';
const bySpecifier = key => new Map(entries.map(entry => [entry.specifier, entry[key]]));
const input = key => Object.fromEntries(entries.map(entry => [entry.name, entry[key]]));
const onwarn = warning => {
  throw new Error(warning.message);
};
const external = id => id.startsWith('node:');

function builtPackages() {
  const files = bySpecifier('built');
  return {
    name: 'built-packages',
    buildStart: () => rmSync(dir, { recursive: true, force: true }),
    resolveId: id => files.get(id),
    load(id) {
      if (!existsSync(id + '.map')) return;
      const map = JSON.parse(readFileSync(id + '.map', 'utf8'));
      map.sourcesContent = map.sources.map(source =>
        readFileSync(resolve(dirname(id), map.sourceRoot ?? '', source), 'utf8'),
      );
      return { code: readFileSync(id, 'utf8'), map };
    },
  };
}

const output = extension => ({
  dir,
  format: 'es',
  entryFileNames: `[name].${extension}`,
  chunkFileNames: `_chunks/[name]-[hash].${extension}`,
});

export default [
  {
    input: input('built'),
    preserveEntrySignatures: 'strict',
    external,
    onwarn,
    plugins: [builtPackages()],
    output: { ...output('js'), sourcemap: true },
  },
  {
    input: input('source'),
    external,
    onwarn,
    plugins: [
      dts({
        tsconfig: 'tsconfig.json',
        respectExternal: true,
        includeExternal: entries.map(entry => entry.specifier),
        compilerOptions: { stripInternal: true, preserveSymlinks: false },
      }),
    ],
    output: output('d.ts'),
  },
];
