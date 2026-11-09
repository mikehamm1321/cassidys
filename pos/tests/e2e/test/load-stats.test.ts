import { describe, expect, it } from 'vitest';
import {
  integrityProblems,
  percentile,
  reportMarkdown,
  verdicts,
  type PhaseResult,
} from '../src/load/stats';

const phase = (over: Partial<PhaseResult> = {}): PhaseResult => ({
  name: 'Peak',
  terminals: 12,
  orders: 10,
  seconds: 60,
  samples: { quote: [10, 20, 30, 40, 50, 60, 70, 80, 90, 120], submit: [100, 200] },
  integrity: {
    ordersInDb: 10,
    duplicateNumbers: 0,
    ticketsExpected: 10,
    ticketsPrinted: 10,
    duplicatePrints: 0,
    failedRequests: 0,
  },
  ...over,
});

describe('load test numbers (M10-T06)', () => {
  it('takes nearest-rank percentiles', () => {
    const s = [5, 1, 4, 2, 3];
    expect(percentile(s, 50)).toBe(3);
    expect(percentile(s, 95)).toBe(5);
    expect(percentile(s, 100)).toBe(5);
    expect(percentile([], 95)).toBeUndefined();
    expect(() => percentile(s, 0)).toThrow();
  });

  it('judges each measured metric against its §15.3 target, skipping unmeasured ones', () => {
    const rows = verdicts(phase());
    expect(rows.map((r) => r.metric)).toEqual(['quote', 'submit']);
    expect(rows.find((r) => r.metric === 'quote')).toMatchObject({
      p95: 120,
      target: 100,
      pass: false,
    });
    expect(rows.find((r) => r.metric === 'submit')).toMatchObject({ p95: 200, pass: true });
  });

  it('reports any lost order, duplicate number, missing or double print, or failed request', () => {
    expect(integrityProblems(phase())).toEqual([]);
    const bad = integrityProblems(
      phase({
        integrity: {
          ordersInDb: 9,
          duplicateNumbers: 1,
          ticketsExpected: 10,
          ticketsPrinted: 11,
          duplicatePrints: 1,
          failedRequests: 2,
        },
      }),
    );
    expect(bad).toHaveLength(5);
  });

  it('writes a report that says PASS only when every target and check passes', () => {
    const failing = reportMarkdown({ when: 'now', machine: 'test', phases: [phase()], notes: [] });
    expect(failing).toContain('## Peak: FAIL');
    const passing = reportMarkdown({
      when: 'now',
      machine: 'test',
      phases: [phase({ samples: { quote: [10, 20] } })],
      notes: ['a note'],
    });
    expect(passing).toContain('## Peak: PASS');
    expect(passing).toContain('- a note');
  });
});
