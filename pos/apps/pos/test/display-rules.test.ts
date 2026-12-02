import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Guards for the cashier screen's look and wording rules: one way to show money, and no colour
// name that nothing defines (a typo there silently falls back to a hard-coded colour).

const SRC = join(__dirname, '..', 'src');
const TOKENS = join(__dirname, '..', '..', '..', 'packages', 'ui', 'src', 'tokens', 'tokens.css');

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path, ext);
    return ext.test(name) ? [path] : [];
  });
}

const read = (path: string) => readFileSync(path, 'utf8');
const rel = (path: string) => relative(SRC, path).replace(/\\/g, '/');

describe('money is shown one way', () => {
  const code = files(SRC, /\.(ts|tsx)$/);

  it('has no floating-point money (toFixed(2))', () => {
    const hits = code.filter((f) => /\.toFixed\(\s*2\s*\)/.test(read(f))).map(rel);
    expect(hits).toEqual([]);
  });

  it('has no second money formatter next to the shared one', () => {
    // A local function that pads cents to two digits, or builds "$" + dollars by hand.
    const patterns = [
      /`[^`\n]*\$\$\{[^}`]*\}[^`\n]*`/, // "$" glued in front of an interpolation
      /(function|const)\s+(formatCents|formatMoney|dollars|toDollars)\b/,
    ];
    const hits = code
      // the shared formatter is imported, never redefined: only the re-export in format.ts may name it
      .filter((f) => patterns.some((p) => p.test(read(f))))
      .map(rel);
    expect(hits).toEqual([]);
  });
});

describe('colour names exist', () => {
  const tokenNames = new Set([...read(TOKENS).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));
  const all = files(SRC, /\.(css|ts|tsx)$/);
  // A name counts when it is declared in a stylesheet or set from code (inline style).
  const declared = new Set<string>(tokenNames);
  for (const f of all) {
    for (const m of read(f).matchAll(/(--[\w-]+)\s*['"]?\s*:/g)) declared.add(m[1]!);
  }

  it('defines every var(--name) used in apps/pos/src stylesheets', () => {
    const missing: string[] = [];
    for (const f of files(SRC, /\.css$/)) {
      for (const m of read(f).matchAll(/var\(\s*(--[\w-]+)/g)) {
        if (!declared.has(m[1]!)) missing.push(`${rel(f)}: ${m[1]!}`);
      }
    }
    expect([...new Set(missing)]).toEqual([]);
  });

  it('keeps raw hex colours in look.css to variable declarations', () => {
    const stray = read(join(SRC, 'look.css'))
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(
        ({ line }) =>
          /#[0-9a-fA-F]{3,8}\b/.test(line) &&
          !/^\s*--[\w-]+\s*:/.test(line) &&
          !/^\s*(\/\*|\*)/.test(line),
      )
      .map(({ n }) => `look.css:${String(n)}`);
    expect(stray).toEqual([]);
  });
});
