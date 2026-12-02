import { describe, expect, it } from 'vitest';

/**
 * UI review 2026-11: the back office has its own token file (apps/admin/src/tokens.css, a
 * desk density and typeface: DESIGN.md) beside the touch kit's (packages/ui). They are two
 * layers on purpose, but the shop's brand is one thing: where both name the same idea the
 * values must not drift apart. This reads both files; a change to one side fails here until
 * the other follows. What differs on purpose is listed in docs/audits/UI_REVIEW_2026-11.md.
 */
// Vitest hands CSS imports over empty (even ?raw), so both files are read from disk, as
// print.test.ts does. This app is typed for the browser, hence the local types for Node.
const FS = 'node:fs';
const URL_MODULE = 'node:url';
const fs = (await import(FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
const url = (await import(URL_MODULE)) as { fileURLToPath: (u: string) => string };
const here = url.fileURLToPath(import.meta.url).replace(/test[\\/]tokens-shared\.test\.ts$/, '');
const adminTokens = fs.readFileSync(`${here}src/tokens.css`, 'utf8');
const kitTokens = fs.readFileSync(`${here}../../packages/ui/src/tokens/tokens.css`, 'utf8');

const read = (text: string): Map<string, string> => {
  const tokens = new Map<string, string>();
  // The first block is the light theme in both files (the kit's dark theme comes after).
  for (const line of text.split('\n')) {
    const found = /^\s*(--[a-z0-9-]+):\s*([^;]+);/.exec(line);
    if (found?.[1] !== undefined && found[2] !== undefined && !tokens.has(found[1]))
      tokens.set(found[1], found[2].trim().toLowerCase());
  }
  return tokens;
};
const admin = read(adminTokens);
const kit = read(kitTokens);

describe('the brand is one thing in both token files', () => {
  it.each([
    ['--brand-maroon', '--ui-accent', 'the maroon staff act with'],
    ['--gold', '--ui-gold', 'the gold rule'],
    ['--focus', '--ui-focus', 'the focus ring'],
  ])('%s (back office) is %s (touch kit): %s', (adminName, kitName) => {
    expect(admin.get(adminName)).toBeDefined();
    expect(admin.get(adminName)).toBe(kit.get(kitName));
  });

  it('reads real files: both define their own text, line and status colours', () => {
    for (const name of ['--ink', '--line', '--ok', '--warn', '--error'])
      expect(admin.get(name)).toMatch(/^#[0-9a-f]{6}$/);
    for (const name of ['--ui-text', '--ui-line', '--ui-success', '--ui-warning', '--ui-danger'])
      expect(kit.get(name)).toMatch(/^#[0-9a-f]{6}$/);
  });
});
