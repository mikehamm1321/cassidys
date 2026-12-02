import { expect, it } from 'vitest';
// Plain file reads: vitest hands css imports back empty. The node modules are loaded by name
// because this package has no node type definitions.
interface Fs {
  readFileSync: (path: string, encoding: 'utf8') => string;
}
interface Url {
  fileURLToPath: (url: string) => string;
}
const fs = (await import('node:' + 'fs')) as Fs;
const url = (await import('node:' + 'url')) as Url;
const here = url.fileURLToPath(import.meta.url).replaceAll('\\', '/');
const root = here.slice(0, here.lastIndexOf('/test/'));
const css = fs.readFileSync(root + '/src/kds.css', 'utf8');
const tokens = fs.readFileSync(root + '/../../packages/ui/src/tokens/tokens.css', 'utf8');

it('has no hard-coded colour in kds.css: every colour is a token', () => {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  expect(code.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toEqual([]);
  expect(code.match(/\b(rgb|rgba|hsl|hsla)\(/g) ?? []).toEqual([]);
});

const dark = new Map<string, string>(
  [
    ...(/\[data-theme='dark'\]\s*{([^}]*)}/.exec(tokens)?.[1] ?? '').matchAll(
      /(--ui-[\w-]+):\s*(#[0-9a-f]{6});/g,
    ),
  ].map((m) => [m[1] ?? '', m[2] ?? '']),
);
const channel = (hex: string, at: number) => {
  const v = parseInt(hex.slice(at, at + 2), 16) / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string) =>
  0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(dark.get(a) ?? ''), luminance(dark.get(b) ?? '')];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// Text and background pairs the kitchen screen uses (kds.css), dark theme.
const pairs: [string, string][] = [
  ['--ui-text', '--ui-surface-sunken'],
  ['--ui-text', '--ui-surface-raised'],
  ['--ui-text-muted', '--ui-surface-sunken'],
  ['--ui-text', '--ui-danger-soft'],
  ['--ui-text', '--ui-warning-soft'],
  ['--ui-danger-text', '--ui-danger'],
  ['--ui-warning-text', '--ui-warning'],
  ['--ui-success', '--ui-surface-raised'],
  ['--ui-warning', '--ui-surface-raised'],
];
for (const [text, background] of pairs)
  it(`keeps ${text} on ${background} at 4.5:1 or better`, () => {
    expect(ratio(text, background)).toBeGreaterThanOrEqual(4.5);
  });
