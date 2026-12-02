import { expect, it } from 'vitest';
import { cents, formatCents } from '@cassidys/domain';

it('shows prices the shared way: sign before the dollar sign, a comma for thousands', () => {
  expect(formatCents(cents(1095))).toBe('$10.95');
  expect(formatCents(cents(-500))).toBe('-$5.00');
  expect(formatCents(cents(5))).toBe('$0.05');
  expect(formatCents(cents(0))).toBe('$0.00');
  expect(formatCents(cents(120450))).toBe('$1,204.50');
});

const sources = () =>
  Object.entries(
    import.meta.glob<string>('../src/*.{ts,tsx}', {
      query: '?raw',
      import: 'default',
      eager: true,
    }),
  ).map(([name, text]) => ({ name, text }));

it('has no money formatter of its own in src: it uses @cassidys/domain', () => {
  for (const { name, text } of sources()) {
    expect(text, `${name} formats money itself`).not.toMatch(/toFixed\(2\)/);
    expect(text, `${name} builds a $ amount by hand`).not.toMatch(/\$\$?\{[^}]*(\/ ?100|% ?100)/);
  }
});
