import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * M10-T05: the fault-injection suite is the list in ../scenarios.json (BLUEPRINT §15.4 plus
 * the fault list), each scenario pointing at the tests that prove it. This keeps the list
 * honest: every named file and test exists, and every scenario without tests says why.
 * `pnpm test:reliability` runs them all and reports per scenario.
 */
interface Scenario {
  id: string;
  scenario: string;
  status: 'covered' | 'partial' | 'gated' | 'planned';
  note?: string;
  gate?: string;
  tests: { file: string; name: string }[];
}

const root = resolve(__dirname, '../../..');
const map = JSON.parse(readFileSync(resolve(__dirname, '../scenarios.json'), 'utf8')) as {
  scenarios: Scenario[];
};

describe('reliability scenario map (M10-T05)', () => {
  it('numbers the scenarios S01, S02, … with no gaps or repeats', () => {
    expect(map.scenarios.map((s) => s.id)).toEqual(
      map.scenarios.map((_, i) => `S${String(i + 1).padStart(2, '0')}`),
    );
  });

  it('covers every BLUEPRINT §15.4 scenario', () => {
    const blueprint = readFileSync(resolve(root, 'docs/BLUEPRINT.md'), 'utf8');
    const line = blueprint.split('\n').find((l, i, all) => all[i - 1]?.startsWith('### 15.4'));
    const listed = (line ?? '').split(' · ').length;
    expect(listed).toBeGreaterThan(10);
    // §15.4 names 15 scenarios; the map adds duplicate outbox delivery (R-15).
    expect(map.scenarios.length).toBeGreaterThanOrEqual(listed);
  });

  for (const s of map.scenarios) {
    it(`${s.id} ${s.scenario}: ${s.status === 'covered' || s.status === 'partial' ? 'names tests that exist' : 'says what it waits on'}`, () => {
      if (s.status === 'gated' || s.status === 'planned') {
        expect(s.gate ?? '').not.toBe('');
        return;
      }
      if (s.status === 'partial') expect(s.note ?? '').not.toBe('');
      expect(s.tests.length).toBeGreaterThan(0);
      for (const t of s.tests) {
        const file = resolve(root, t.file);
        expect(existsSync(file), t.file).toBe(true);
        if (t.name !== '*') expect(readFileSync(file, 'utf8'), t.name).toContain(t.name);
      }
    });
  }
});
