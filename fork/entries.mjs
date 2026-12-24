import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../packages/', import.meta.url));
const omitted = new Set(['builder', 'graphql-js']);

export const entries = readdirSync(packages, { withFileTypes: true })
  .filter(item => item.isDirectory() && !omitted.has(item.name))
  .flatMap(({ name }) => {
    const manifest = JSON.parse(readFileSync(`${packages}${name}/package.json`, 'utf8'));
    return Object.entries(manifest.exports).map(([path, target]) => ({
      name: name + path.slice(1),
      specifier: manifest.name + path.slice(1),
      source: `${packages}${name}/${target['gqqql-source'].slice(2)}`,
      built: `${packages}${name}/${target.import.default.slice(2)}`,
    }));
  });
