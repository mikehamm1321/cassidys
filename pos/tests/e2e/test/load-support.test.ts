import { describe, expect, it } from 'vitest';
import {
  CLIENT_ERROR_BATCH_MAX,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERRORS_PER_MINUTE,
  ClientErrorBatchSchema,
  ClientErrorReportSchema,
  ScreenCheckInSchema,
} from '@cassidys/contracts';
import { DEVICES } from '../src/load/seed';
import type { MeasureRow } from '../src/load/stats';
import {
  ADVERSARIAL,
  allowed,
  checkInAt,
  checkInBody,
  checkInPhases,
  emptyTally,
  ERRORS,
  errorReport,
  highest,
  FLOOD_DEVICE,
  floodBatch,
  floodReport,
  letters,
  marginChecks,
  MARGIN,
  maxInWindow,
  parseSupportMode,
  realisticStack,
  reportBytes,
  SUPPORT_DEVICE_NAMES,
  SUPPORT_DEVICES,
  supportSchedule,
  tallyAnswer,
} from '../src/load/support-traffic';

/** apps/api/src/routes/support.ts CLIENT_ERROR_BYTES_PER_MINUTE (not importable from here). */
const BYTES_PER_MINUTE = 200_000;
const START = Date.UTC(2026, 10, 20, 23, 30);

describe('the support traffic switch', () => {
  it('is off unless asked, and takes both spellings', () => {
    expect(parseSupportMode(['node', 'run.ts', '--seed', '1'])).toBeUndefined();
    expect(parseSupportMode(['--support=flood'])).toBe('flood');
    expect(parseSupportMode(['--support', 'normal'])).toBe('normal');
    expect(parseSupportMode(['--support', 'off'])).toBe('off');
    expect(parseSupportMode(['--support=stop-midway'])).toBe('stop-midway');
    expect(() => parseSupportMode(['--support=loud'])).toThrow(/must be one of/);
    expect(() => parseSupportMode(['--support'])).toThrow(/must be one of/);
  });

  it('covers every paired device of the rush', () => {
    expect([...SUPPORT_DEVICE_NAMES].sort()).toEqual(Object.keys(DEVICES).sort());
    expect(SUPPORT_DEVICES.KDS).toBe('KDS');
    expect(SUPPORT_DEVICES.PHONE1).toBe('DRIVER');
    expect(SUPPORT_DEVICES[FLOOD_DEVICE]).toBe('POS');
  });
});

describe('the schedule', () => {
  it('checks in every 30 shop seconds from each screen own phase', () => {
    expect(checkInAt(1_000, 7_000, 0)).toBe(8_000);
    expect(checkInAt(1_000, 7_000, 1)).toBe(38_000);
    expect(checkInAt(1_000, 7_000, 120)).toBe(3_608_000);
    const phases = checkInPhases(20261115);
    expect(checkInPhases(20261115)).toEqual(phases);
    for (const d of SUPPORT_DEVICE_NAMES) {
      expect(phases[d]).toBeGreaterThanOrEqual(0);
      expect(phases[d]).toBeLessThan(30_000);
    }
    expect(new Set(Object.values(phases)).size).toBeGreaterThan(1);
  });

  it('is a few error batches and one freeze pair per screen, valid, inside the rush', () => {
    const plan = supportSchedule(20261115, START, 90);
    expect(supportSchedule(20261115, START, 90)).toEqual(plan);
    expect(supportSchedule(424242, START, 90)).not.toEqual(plan);
    for (let i = 1; i < plan.length; i++)
      expect(plan[i]!.atMinute).toBeGreaterThanOrEqual(plan[i - 1]!.atMinute);
    for (const d of SUPPORT_DEVICE_NAMES) {
      const mine = plan.filter((p) => p.device === d);
      const errors = mine.filter((p) => p.what === 'errors');
      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(errors.length).toBeLessThanOrEqual(4);
      for (const e of errors) {
        expect(e.batch.reports.length).toBeGreaterThanOrEqual(1);
        expect(e.batch.reports.length).toBeLessThanOrEqual(3);
        for (const r of e.batch.reports) {
          expect(r.app).toBe(SUPPORT_DEVICES[d]);
          expect(r.kind).not.toBe('FREEZE');
        }
      }
      const start = mine.filter((p) => p.what === 'freeze-start');
      const end = mine.filter((p) => p.what === 'freeze-end');
      expect(start).toHaveLength(1);
      expect(end).toHaveLength(1);
      const a = start[0]!.batch.reports[0]!;
      const b = end[0]!.batch.reports[0]!;
      expect(a.kind).toBe('FREEZE');
      expect(b.kind).toBe('FREEZE');
      expect(b.occurredAt).toBe(a.occurredAt);
      expect(a.frozenMs).toBeGreaterThanOrEqual(10_000);
      expect(b.frozenMs).toBeGreaterThan(a.frozenMs!);
      expect(end[0]!.atMinute).toBeGreaterThan(start[0]!.atMinute);
      for (const p of mine) {
        expect(ClientErrorBatchSchema.parse(p.batch)).toEqual(p.batch);
        expect(p.atMinute).toBeGreaterThan(0);
        expect(p.atMinute).toBeLessThan(90);
      }
    }
  });

  it('leaves the flooding terminal out of the normal schedule when asked', () => {
    const plan = supportSchedule(7, START, 90, [FLOOD_DEVICE]);
    expect(plan.some((p) => p.device === FLOOD_DEVICE)).toBe(false);
    // The other screens get the same schedule as without the skip.
    const all = supportSchedule(7, START, 90).filter((p) => p.device !== FLOOD_DEVICE);
    expect(plan).toEqual(all);
  });
});

describe('the payloads', () => {
  it('check-ins and realistic reports are valid against the contract', () => {
    expect(ScreenCheckInSchema.parse(checkInBody('KDS'))).toEqual(checkInBody('KDS'));
    for (const [app, pool] of Object.entries(ERRORS) as [keyof typeof ERRORS, typeof ERRORS.POS][])
      for (const t of pool) {
        const r = errorReport(app, t, new Date(START).toISOString(), 2);
        expect(ClientErrorReportSchema.parse(r)).toEqual(r);
        // A stack of realistic size: the message, 15 frames or so, about 1 to 2 kB.
        const stack = realisticStack(app, t);
        expect(stack.length).toBeGreaterThan(800);
        expect(stack.length).toBeLessThan(2_500);
        expect(stack.split('\n').length).toBe(1 + t.frames.length + 12);
      }
  });

  it('a flood batch is full and at every maximum the contract allows, and still valid', () => {
    const batch = floodBatch(3, new Date(START).toISOString());
    expect(ClientErrorBatchSchema.parse(batch)).toEqual(batch);
    expect(batch.reports).toHaveLength(CLIENT_ERROR_BATCH_MAX);
    for (const r of batch.reports) {
      expect(r.message).toHaveLength(CLIENT_ERROR_MESSAGE_MAX);
      expect(r.stack).toHaveLength(CLIENT_ERROR_STACK_MAX);
      expect(r.componentStack).toHaveLength(CLIENT_ERROR_STACK_MAX);
      expect(r.count).toBe(1_000);
      expect(['ERROR', 'REJECTION']).toContain(r.kind);
    }
    // 20 x (500 + 4000 + 4000) ASCII bytes: inside one minute's byte budget, so exactly one
    // flood batch a minute can be taken; the second in the same minute is refused.
    expect(reportBytes(batch)).toBe(170_000);
    expect(reportBytes(batch)).toBeLessThanOrEqual(BYTES_PER_MINUTE);
    expect(2 * reportBytes(batch)).toBeGreaterThan(BYTES_PER_MINUTE);
    expect(batch.reports.length).toBeLessThanOrEqual(CLIENT_ERRORS_PER_MINUTE);
    // The JSON body stays well inside Fastify's default 1 MiB body limit.
    expect(JSON.stringify(batch).length).toBeLessThan(1_048_576);
  });

  it('carries each adversarial text in long runs', () => {
    const texts = Array.from({ length: 5 }, (_, n) => floodReport(n, 'x'));
    const all = texts.map((r) => `${r.message}\n${r.stack ?? ''}\n${r.componentStack ?? ''}`);
    const joined = all.join('\n');
    // thousands of short digit groups in one stack
    const digitStack = texts.map((r) => r.stack ?? '').find((s) => s.startsWith('12 345'));
    expect((digitStack ?? '').match(/\d+/g)?.length).toBeGreaterThan(1_000);
    expect(joined).toContain(ADVERSARIAL.at.repeat(500));
    expect(joined).toContain(ADVERSARIAL.percent.repeat(500));
    expect(joined).toContain(ADVERSARIAL.keys.repeat(200));
  });

  it('every flood message is new, even after digits are folded as the fingerprint does', () => {
    const messages = new Set<string>();
    for (let k = 0; k < 50; k++)
      for (const r of floodBatch(k, 'x').reports)
        messages.add(r.message.replace(/\d+/g, '#').replace(/\s+/g, ' '));
    expect(messages.size).toBe(50 * CLIENT_ERROR_BATCH_MAX);
  });

  it('letters numbers every report distinctly', () => {
    expect(letters(0)).toBe('a');
    expect(letters(25)).toBe('z');
    expect(letters(26)).toBe('aa');
    expect(letters(27)).toBe('ab');
    expect(letters(701)).toBe('zz');
    expect(letters(702)).toBe('aaa');
    const seen = new Set<string>();
    for (let n = 0; n < 20_000; n++) seen.add(letters(n));
    expect(seen.size).toBe(20_000);
  });
});

describe('the counting and the verdict', () => {
  it('tallies answers by kind', () => {
    const t = emptyTally();
    tallyAnswer(t, 200, 20);
    tallyAnswer(t, 429);
    tallyAnswer(t, 429);
    tallyAnswer(t, 204);
    tallyAnswer(t, 503);
    expect(t).toEqual({
      sent: 5,
      accepted: 2,
      refused: 2,
      other: 1,
      entriesAccepted: 20,
      otherStatuses: { '503': 1 },
    });
  });

  it('finds the largest of very many timings (the flood has tens of thousands)', () => {
    expect(highest([])).toBeUndefined();
    expect(highest([3, 9, 1])).toBe(9);
    const many = Array.from({ length: 300_000 }, (_, i) => i % 1_000);
    expect(highest(many)).toBe(999);
  });

  it('counts the most events in any hour', () => {
    expect(maxInWindow([], 3_600_000)).toBe(0);
    expect(maxInWindow([0, 10, 3_599_999, 3_600_000, 3_600_010], 3_600_000)).toBe(3);
    expect(maxInWindow([5, 1, 3], 10)).toBe(3);
    expect(maxInWindow([0, 10, 20], 10)).toBe(1);
  });

  const row = (metric: string, p50: number, p95: number, p99: number): MeasureRow => ({
    metric,
    label: metric,
    n: 100,
    p50,
    p95,
    p99,
    max: p99,
    target: undefined,
    pass: undefined,
    baseline: undefined,
  });

  it('holds latency to 1.5x or +20 ms at p50/p95 and 2x or +50 ms at p99 of the off run', () => {
    expect(allowed(10, MARGIN.p95)).toBe(30);
    expect(allowed(100, MARGIN.p95)).toBe(150);
    expect(allowed(30, MARGIN.p99)).toBe(80);
    expect(allowed(100, MARGIN.p99)).toBe(200);
    const off = [row('create', 18, 27, 37), row('menu', 3, 4, 4)];
    const ok = marginChecks([row('create', 30, 47, 87), row('menu', 23, 24, 54)], off);
    expect(ok.map((c) => c.pass)).toEqual([true, true]);
    const slow = marginChecks([row('create', 18, 48, 37), row('menu', 3, 4, 55)], off);
    expect(slow.map((c) => c.pass)).toEqual([false, false]);
    expect(slow.find((c) => c.name.includes('create'))?.detail).toContain('p95 48 (off 27, ≤ 47)');
  });

  it('fails without a baseline to compare with', () => {
    const [c] = marginChecks([row('create', 1, 1, 1)], undefined);
    expect(c?.pass).toBe(false);
    expect(c?.detail).toMatch(/--support off/);
  });
});
