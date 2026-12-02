#!/usr/bin/env node
// Scaffold a workspace package: scripts/scaffold-package.mjs <apps|packages|services|tests> <name> [description]
// Creates package.json, tsconfig.json, tsconfig.build.json, src/index.ts, test/index.test.ts, README.md.
// Idempotent: never overwrites an existing file.
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [kind, name, ...rest] = process.argv.slice(2);
const KINDS = new Set(['apps', 'packages', 'services', 'tests']);
if (!KINDS.has(kind) || !name) {
  console.error('usage: scaffold-package.mjs <apps|packages|services|tests> <name> [description]');
  process.exit(2);
}
const description = rest.join(' ') || `${name} (${kind})`;
const dir = join(process.cwd(), kind, name);
const pkgName = `@cassidys/${kind === 'packages' ? '' : kind.replace(/s$/, '') + '-'}${name}`;
const camel = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

const files = {
  'package.json':
    JSON.stringify(
      {
        name: pkgName,
        version: '0.0.1',
        private: true,
        description,
        type: 'module',
        exports: { '.': { types: './src/index.ts', default: './src/index.ts' } },
        scripts: {
          build: 'tsc -p tsconfig.build.json',
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
          test: 'vitest run --passWithNoTests',
        },
      },
      null,
      2,
    ) + '\n',
  'tsconfig.json':
    JSON.stringify(
      {
        extends: '../../tsconfig.base.json',
        compilerOptions: { rootDir: '.', outDir: 'dist', types: ['node'] },
        include: ['src', 'test'],
      },
      null,
      2,
    ) + '\n',
  'tsconfig.build.json':
    JSON.stringify(
      {
        extends: './tsconfig.json',
        compilerOptions: { rootDir: 'src' },
        include: ['src'],
      },
      null,
      2,
    ) + '\n',
  'src/index.ts': `/** ${description} */\nexport const PACKAGE_NAME = '${pkgName}' as const;\n`,
  'test/index.test.ts': `import { describe, expect, it } from 'vitest';\nimport { PACKAGE_NAME } from '../src/index';\n\ndescribe('${pkgName}', () => {\n  it('exports its package name', () => {\n    expect(PACKAGE_NAME).toBe('${pkgName}');\n  });\n});\n`,
  'README.md': `# ${pkgName}\n\n${description}\n\nSee \`docs/BLUEPRINT.md\` §7 for this module's role and dependency rules.\n`,
};

mkdirSync(join(dir, 'src'), { recursive: true });
mkdirSync(join(dir, 'test'), { recursive: true });
let created = 0;
for (const [rel, content] of Object.entries(files)) {
  const p = join(dir, rel);
  if (existsSync(p)) continue;
  writeFileSync(p, content);
  created++;
}
console.log(`${pkgName}: ${created} file(s) created in ${kind}/${name}`);
void camel;
