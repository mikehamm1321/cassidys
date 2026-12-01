import { describe, expect, it } from 'vitest';
import {
  integrityProblems,
  percentile,
  printSamples,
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

  it('times a ticket the printer could take from its job, and one held by the printer being off from the printer coming back', () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 23, 50, s));
    // The printer is off from 10 s to 70 s (shop time); the clock runs 15 times the wall.
    const off = { from: at(10), to: at(70) };
    const jobs = [
      { createdAt: at(0), sentAt: at(3) }, // printed before: 3 s shop = 200 ms wall
      { createdAt: at(20), sentAt: at(100) }, // held: 30 s after the printer was back
      { createdAt: at(69), sentAt: at(101) }, // held: 31 s after
      { createdAt: at(71), sentAt: at(101) }, // made after it was back: waited 30 s shop
    ];
    const out = printSamples(jobs, [off], 15);
    expect(out.dispatch).toEqual([200, 2000]);
    expect(out.held).toEqual([2000, 31000 / 15]);
    // Held for longer than the spooler's longest retry wait (60 s) plus 5 s after it was back.
    expect(out.late).toEqual([]);
    const slow = printSamples([{ createdAt: at(20), sentAt: at(136) }], [off], 15);
    expect(slow.late).toHaveLength(1);
    // No outage: every job is a dispatch sample.
    expect(printSamples(jobs, [], 15).dispatch).toHaveLength(4);
  });
});
