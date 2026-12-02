import { describe, expect, it } from 'vitest';
import { fakeClock } from '@cassidys/testing';
import { OutboxPump, type PumpLogger } from '../src/outbox/worker';

/** Wave 24 review: the pump backs off through a database outage and logs sparingly. */
function harness() {
  const clock = fakeClock('2026-11-15T19:00:00.000Z');
  const lines: { level: 'error' | 'info'; obj: Record<string, unknown>; msg: string }[] = [];
  const log: PumpLogger = {
    error: (obj, msg) => lines.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
    info: (obj, msg) => lines.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
  };
  const poll = { fail: false, claimed: 0 };
  const outage = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
    code: 'ECONNREFUSED',
  });
  const pump = new OutboxPump({
    worker: {
      runOnce: () => (poll.fail ? Promise.reject(outage) : Promise.resolve(poll.claimed)),
      register: () => {
        throw new Error('not used');
      },
    },
    clock,
    log,
    pollMs: 250,
  });
  /** One poll, then let the fake time pass that the pump asked to wait. */
  const step = async () => {
    const wait = await pump.step();
    clock.advance(wait);
    return wait;
  };
  return { clock, lines, poll, pump, step, outage };
}

describe('OutboxPump', () => {
  it('polls at the idle interval, and at once after a busy batch', async () => {
    const h = harness();
    expect(await h.step()).toBe(250);
    h.poll.claimed = 3;
    expect(await h.step()).toBe(0);
    expect(h.lines).toEqual([]);
  });

  it('backs off up to 10 s while polls fail, logs the first failure, then once a minute, then recovery', async () => {
    const h = harness();
    h.poll.fail = true;
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) waits.push(await h.step());
    expect(waits).toEqual([250, 500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
    // One line so far, carrying the error itself for the logger's safe serializer.
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatchObject({ level: 'error', obj: { err: h.outage } });

    // Ten minutes of outage at one poll every 10 s: about one line a minute, not 2,400.
    while (h.clock.nowMs() < Date.parse('2026-11-15T19:10:00.000Z')) {
      expect(await h.step()).toBe(10_000);
    }
    const errors = h.lines.filter((l) => l.level === 'error');
    expect(errors.length).toBeGreaterThanOrEqual(9);
    expect(errors.length).toBeLessThanOrEqual(11);
    expect(errors.slice(1).every((l) => l.msg === 'outbox poll still failing')).toBe(true);

    h.poll.fail = false;
    const outageSeconds = Math.floor(
      (h.clock.nowMs() - Date.parse('2026-11-15T19:00:00.000Z')) / 1000,
    );
    expect(await h.step()).toBe(250);
    const last = h.lines.at(-1);
    expect(last).toMatchObject({ level: 'info', obj: { seconds: outageSeconds } });
    expect(last?.msg).toBe(`outbox poll recovered after ${String(outageSeconds)} seconds`);
    // Healthy again: no more lines, normal interval, and a new outage starts from the bottom.
    const count = h.lines.length;
    expect(await h.step()).toBe(250);
    expect(h.lines).toHaveLength(count);
    h.poll.fail = true;
    expect(await h.step()).toBe(250);
    expect(h.lines).toHaveLength(count + 1);
  });

  it('runs and stops as a loop, and a poke wakes it from a back-off', async () => {
    const h = harness();
    const timers: { fn: () => void; ms: number }[] = [];
    let runs = 0;
    const pump = new OutboxPump({
      worker: {
        runOnce: () => {
          runs++;
          return Promise.reject(h.outage);
        },
        register: () => {
          throw new Error('not used');
        },
      },
      clock: h.clock,
      log: { error: () => undefined, info: () => undefined },
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    const loop = pump.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(1);
    expect(timers.at(-1)?.ms).toBe(250);
    pump.poke();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(2);
    expect(timers.at(-1)?.ms).toBe(500);
    await pump.stop();
    await loop;
  });
});
