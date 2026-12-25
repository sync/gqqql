// @ref LLP 0001#packed-package-boundary
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const directory = mkdtempSync(join(tmpdir(), 'gqqql-export-consumers-'));
try {
  mkdirSync(join(directory, 'node_modules/@gqqql'), { recursive: true });
  const entries = [];
  const declarations = new Set();
  const roots = [];
  const readmes = [root];
  let packages = 0;
  for (const item of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const path = join(root, 'packages', item.name);
    readmes.push(path);
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    roots.push(manifest.name);
    symlinkSync(path, join(directory, 'node_modules', manifest.name));
    for (const [entry, target] of Object.entries(manifest.exports)) {
      assert(!entry.includes('*'), 'Enumerate concrete consumer imports for wildcard exports');
      entries.push(manifest.name + (entry === '.' ? '' : entry.slice(1)));
      if (!entry.startsWith('./internal')) {
        declarations.add(join(path, target.import.types));
        declarations.add(join(path, target.require.types));
      }
    }
    packages++;
  }
  symlinkSync(join(root, 'packages/graphql-js'), join(directory, 'node_modules/graphql'));
  const shimProbe = readFileSync(join(root, 'bench/compat/probe-types.mts.fixture'), 'utf8');
  for (const mode of ['mts', 'cts']) {
    writeFileSync(join(directory, 'shim.' + mode), shimProbe);
    writeFileSync(join(directory, 'consumer.' + mode), entries.map((entry, i) =>
      `import * as entry${i} from ${JSON.stringify(entry)}; void entry${i};`).join('\n'));
  }
  let examples = 0;
  for (const path of readmes) {
    const markdown = readFileSync(join(path, 'README.md'), 'utf8');
    const start = examples;
    for (const [, code] of markdown.matchAll(/^```(?:ts|typescript)\r?\n([\s\S]*?)^```/gm)) {
      if (/^import\s/m.test(code)) writeFileSync(join(directory, 'example-' + ++examples + '.mts'), code);
    }
    assert(examples > start, path + ': expected an importable README example');
  }
  writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    noEmit: true, strict: true, skipLibCheck: false, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
    types: ['node'], typeRoots: [join(root, 'node_modules/@types')],
  }, include: ['*.mts', '*.cts'] }));
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(directory, 'tsconfig.json')], { stdio: 'pipe' });
  const program = ts.createProgram([...declarations], { module: ts.ModuleKind.NodeNext, types: [] });
  const checker = program.getTypeChecker();
  for (const path of declarations) {
    const module = checker.getSymbolAtLocation(program.getSourceFile(path));
    for (const symbol of checker.getExportsOfModule(module)) {
      const owner = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      assert(owner.getDocumentationComment(checker).length, `Missing description for ${symbol.name} in ${path}`);
    }
  }
  const rootImports = roots.map((entry, i) =>
    `import * as entry${i} from ${JSON.stringify(entry)}; void entry${i};`).join('\n');
  writeFileSync(join(directory, 'node10.ts'), rootImports + `
import { execute, executeIncrementally, type ResolverRegistry, type SelectionScope } from '@gqqql/execution';
import { materializeIntrospection, type FieldPolicy, type IntrospectionOptions, type ObjectType } from '@gqqql/schema';
import { type ParserLimits } from '@gqqql/query-parser';
import { type NodeByKind } from '@gqqql/visitor';
import { specifiedRules, type RuleContext, type ValidationOptions } from '@gqqql/validation';
const options: ValidationOptions = { additionalRules: [specifiedRules.fieldSelections] };
// @ts-expect-error
type PrivateLimit = RuleContext['mergeComparisonLimit'];
// @ts-expect-error
import { resolveFeatures } from '@gqqql/ast';
// @ts-expect-error
import { introspectType } from '@gqqql/schema';
// @ts-expect-error
import { schemaProfile } from '@gqqql/schema';
// @ts-expect-error
import { safeError } from '@gqqql/errors';
// @ts-expect-error
import { coerceVariables } from '@gqqql/values';
`);
  writeFileSync(join(directory, 'node10.json'), JSON.stringify({
    extends: './tsconfig.json', compilerOptions: { module: 'CommonJS', moduleResolution: 'Node10' },
    include: ['node10.ts'],
  }));
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', join(directory, 'node10.json')], { stdio: 'pipe' });
  writeFileSync(join(directory, 'consumer.mjs'), entries.map(entry => `await import(${JSON.stringify(entry)});`).join('\n'));
  writeFileSync(join(directory, 'consumer.cjs'), entries.map(entry => `require(${JSON.stringify(entry)});`).join('\n'));
  for (const file of ['consumer.mjs', 'consumer.cjs']) execFileSync(process.execPath, [join(directory, file)], { stdio: 'pipe' });
  assert.equal(packages, 13);
  assert.equal(entries.length, 209);
  console.log(`All-export consumers passed: ${packages} packages, ${entries.length} export paths, ${entries.length * 2} runtime imports, ${examples} README examples, a strict Node10 consumer and strict NodeNext consumers for all exports and shim compatibility in both formats without source conditions.`);
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
