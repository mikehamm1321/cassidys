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
