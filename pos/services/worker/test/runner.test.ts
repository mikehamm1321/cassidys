import { describe, expect, it } from 'vitest';
import type { Db } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import { workerLogger } from '../src/log';
import { createOutboxRunner } from '../src/runner';

/**
 * Backlog 7: the worker service polled with OutboxWorker's own loop, which wrote one raw
 * console.error line per failed poll (twice a second through a database outage). It now runs
 * the hub's OutboxPump and logs through the hub's redaction rules.
 */
function manualClock(iso: string): Clock & { advance(ms: number): void } {
  let ms = Date.parse(iso);
  return {
    now: () => new Date(ms),
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
    advance: (by: number) => {
      ms += by;
    },
  };
}

// A database error of the kind that quotes the offending value (fake number, never real).
const outage = Object.assign(new Error('invalid input syntax for type uuid: "+18315550100"'), {
  code: '22P02',
  detail: 'Key (phone)=(+18315550100) is not valid.',
  where: 'parameter $1 = +18315550100',
});

function harness() {
  const clock = manualClock('2026-11-15T19:00:00.000Z');
  const lines: string[] = [];
  const db = { failing: true };
  // The queue's claim runs in a transaction; this stands in for a database that is away.
  const fakeDb = {
    transaction: () => ({
      execute: () => (db.failing ? Promise.reject(outage) : Promise.resolve([])),
    }),
  } as unknown as Db;
  const pump = createOutboxRunner({
    db: fakeDb,
    clock,
    log: workerLogger(
      (line) => lines.push(line),
      () => clock.now(),
    ),
    workerId: 'worker-test',
    pollMs: 500,
    batchSize: 50,
  });
  const step = async () => {
    const wait = await pump.step();
    clock.advance(wait);
    return wait;
  };
  return { clock, lines, db, step };
}

describe('worker service outbox loop', () => {
  it('backs off to 10 s through an outage, logs a few cleaned lines, then one recovery line', async () => {
    const h = harness();
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) waits.push(await h.step());
    expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]);
    expect(h.lines).toHaveLength(1);
    const first = JSON.parse(h.lines[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({
      level: 50,
      service: 'cassidys-worker',
      msg: 'outbox poll failed; background jobs wait until it recovers',
      err: { code: '22P02', type: 'Error' },
    });
    // The value the database quoted is gone from the message, the stack and the dropped fields.
    expect(h.lines[0]).not.toContain('5550100');
    expect(first['err']).not.toHaveProperty('detail');
    expect(first['err']).not.toHaveProperty('where');

    // Ten minutes of outage: about one line a minute, not 1,200.
    while (h.clock.nowMs() < Date.parse('2026-11-15T19:10:00.000Z')) await h.step();
    expect(h.lines.length).toBeGreaterThanOrEqual(9);
    expect(h.lines.length).toBeLessThanOrEqual(11);
    expect(h.lines.slice(1).every((l) => l.includes('"msg":"outbox poll still failing"'))).toBe(
      true,
    );
    expect(h.lines.join('\n')).not.toContain('5550100');

    h.db.failing = false;
    const outageSeconds = Math.floor(
      (h.clock.nowMs() - Date.parse('2026-11-15T19:00:00.000Z')) / 1000,
    );
    expect(await h.step()).toBe(500);
    const last = JSON.parse(h.lines.at(-1)!) as { level: number; msg: string; seconds: number };
    expect(last.level).toBe(30);
    expect(last.seconds).toBe(outageSeconds);
    expect(last.msg).toBe(`outbox poll recovered after ${String(outageSeconds)} seconds`);
    const count = h.lines.length;
    expect(await h.step()).toBe(500);
    expect(h.lines).toHaveLength(count);
  });
});

describe('worker service logger', () => {
  it("censors the hub's sensitive keys at any depth and keeps the rest", () => {
    const lines: string[] = [];
    const log = workerLogger(
      (l) => lines.push(l),
      () => new Date('2026-11-15T19:00:00.000Z'),
    );
    log.warn(
      {
        name: 'Large pepperoni',
        customer: { name: 'someone' },
        order: { deliveryAddress: 'somewhere', lines: [{ note: 'typed', qty: 2 }] },
        a: { b: { c: { d: { phone: 'deep' } } } },
        token: 'not-a-real-token', // secret-scan: allow (fake value to prove redaction)
      },
      'checking',
    );
    const out = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(out).toMatchObject({
      level: 40,
      time: Date.parse('2026-11-15T19:00:00.000Z'),
      msg: 'checking',
      name: 'Large pepperoni',
      customer: '[redacted]',
      order: { deliveryAddress: '[redacted]', lines: [{ note: '[redacted]', qty: 2 }] },
      a: { b: { c: { d: { phone: '[redacted]' } } } },
      token: '[redacted]', // secret-scan: allow (the redacted placeholder, not a secret)
    });
    expect(lines[0]).not.toMatch(/someone|somewhere|typed|deep|not-a-real-token/);
  });

  it('cleans an error logged under err or error, its cause included', () => {
    const lines: string[] = [];
    const log = workerLogger((l) => lines.push(l));
    const cause = Object.assign(new Error('duplicate key value "x@example.test"'), {
      code: '23505',
      detail: 'Key (email)=(x@example.test) already exists.',
    });
    log.error({ err: new Error('save failed', { cause }) }, 'one');
    log.error({ error: cause }, 'two');
    expect(lines).toHaveLength(2);
    expect(lines.join('')).not.toContain('example.test');
    expect(JSON.parse(lines[0]!)).toMatchObject({
      err: { message: 'save failed', cause: { code: '23505' } },
    });
  });
});
