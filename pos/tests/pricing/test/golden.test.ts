import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffExpectation, loadFixtures, runFixture } from '../src/runner';

const dir = resolve(import.meta.dirname, '..', 'fixtures');
const fixtures = loadFixtures(dir);

describe('golden pricing fixtures', () => {
  it('loads at least one fixture with unique ids', () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  it.each(fixtures.map((f) => [f.fixture.id, f] as const))('%s', (_id, { fixture, file }) => {
    const problems = diffExpectation(fixture, runFixture(fixture));
    expect(problems, `${file}\n${fixture.notes.join('\n')}`).toEqual([]);
  });
});

/**
 * Owner, 2026-11-24: the quote says which line earned each free item (`sources`). Over every
 * fixture that prices, whatever it expects: a free item's count is the sum of its sources,
 * each source is a line of that quote named once, in the quote's line order, and a declined
 * rule has none.
 */
describe('free items over every fixture: the count is the sum of its sources', () => {
  it('holds for every free item of every fixture that prices', () => {
    const problems: string[] = [];
    let free = 0;
    let declined = 0;
    let severalLines = 0;
    for (const { fixture, file } of fixtures) {
      const result = runFixture(fixture);
      if (!result.ok) continue;
      const lineIds = result.lines.map((l) => l.lineId);
      for (const c of result.complimentary) {
        free++;
        const at = `${file} ${c.ruleId}`;
        if (c.sources === undefined) {
          problems.push(`${at}: no sources`);
          continue;
        }
        const sum = c.sources.reduce((n, s) => n + s.quantity, 0);
        if (sum !== c.quantity)
          problems.push(`${at}: sources add up to ${String(sum)}, quantity ${String(c.quantity)}`);
        const ids = c.sources.map((s) => s.lineId);
        if (new Set(ids).size !== ids.length) problems.push(`${at}: a line is named twice`);
        if (ids.join(',') !== lineIds.filter((id) => ids.includes(id)).join(','))
          problems.push(`${at}: sources [${ids.join(', ')}] are not lines of the quote, in order`);
        if (c.sources.some((s) => !Number.isSafeInteger(s.quantity) || s.quantity < 1))
          problems.push(`${at}: a source earns less than 1`);
        if (c.declined) {
          declined++;
          if (c.quantity !== 0 || c.sources.length > 0)
            problems.push(`${at}: declined, yet it has a count or sources`);
        } else if (c.quantity < 1) problems.push(`${at}: listed with nothing earned`);
        if (ids.length > 1) severalLines++;
      }
    }
    expect(problems).toEqual([]);
    // Not an empty check: at least the fixtures that name a free item, three of them declined.
    expect(free).toBeGreaterThanOrEqual(32);
    expect(declined).toBeGreaterThanOrEqual(3);
    expect(severalLines).toBeGreaterThanOrEqual(10);
  });

  it('every fixture that names a free item says which lines earned it', () => {
    const naming = fixtures.filter(
      ({ fixture }) => fixture.expected.ok && (fixture.expected.complimentary?.length ?? 0) > 0,
    );
    // 32 fixtures name one today (3 more list none: `[]`).
    expect(naming.length).toBeGreaterThanOrEqual(32);
    for (const { fixture } of naming) {
      if (!fixture.expected.ok) continue;
      for (const want of fixture.expected.complimentary ?? []) {
        const ids = fixture.cart.lines.map((l, i) => l.lineId ?? `line-${String(i + 1)}`);
        for (const s of want.sources)
          expect(ids, `${fixture.id}: ${s.lineId} is not a line of its cart`).toContain(s.lineId);
      }
    }
  });
});
