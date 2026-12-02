import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cssVariables,
  darkCssVariables,
  radius,
  space,
  touch,
  typeScale,
} from '../src/tokens/tokens';

// vitest runs with the package as cwd; import.meta.url is not a file: URL under jsdom.
const css = readFileSync(join(process.cwd(), 'src', 'tokens', 'tokens.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

/** Custom properties declared in the first `${selector} {` block of the stylesheet. */
function declarations(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, `block "${selector}" exists`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  const out: Record<string, string> = {};
  for (const line of css.slice(open + 1, close).split(';')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    if (name.startsWith('--')) out[name] = line.slice(colon + 1).trim();
  }
  return out;
}

function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `rule "${selector}" exists`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start)).replace(/\s+/g, ' ');
}

describe('design tokens', () => {
  it('mirrors every :root custom property in tokens.ts (both directions)', () => {
    expect(declarations(':root')).toEqual(cssVariables);
  });

  it('mirrors the dark theme block', () => {
    expect(declarations("[data-theme='dark']")).toEqual(darkCssVariables);
  });

  it('keeps the touch constants from BLUEPRINT §13.1', () => {
    expect(touch).toEqual({ minTarget: 56, largeTarget: 72, gap: 8 });
    expect(cssVariables['--ui-target']).toBe('56px');
    expect(cssVariables['--ui-target-lg']).toBe('72px');
    expect(cssVariables['--ui-gap']).toBe('8px');
  });

  it('uses an 8 px spacing base and a type scale readable at arm’s length', () => {
    for (const value of Object.values(space)) expect(value % 4).toBe(0);
    expect(space.sm).toBe(8);
    expect(typeScale.md).toBeGreaterThanOrEqual(18);
    expect(radius.md).toBeGreaterThan(radius.sm);
  });

  it('defines the classes that carry the minimum size guarantee', () => {
    expect(rule('.ui-target')).toContain('min-height: var(--ui-target)');
    expect(rule('.ui-target')).toContain('min-width: var(--ui-target)');
    expect(rule('.ui-target-lg')).toContain('min-height: var(--ui-target-lg)');
    expect(rule('.ui-target-lg')).toContain('min-width: var(--ui-target-lg)');
  });

  it('gives every target a visible focus ring (no hover-only affordances)', () => {
    expect(rule('.ui-target:focus-visible,\n.ui-target-lg:focus-visible')).toContain(
      'outline: 3px solid var(--ui-focus)',
    );
  });
});
