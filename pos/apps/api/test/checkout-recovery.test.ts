import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckoutRecoveryScheduler } from '../src/payments/recovery';

describe('checkout recovery scheduler (M6-T03a2b5b)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('advances every pending attempt once per pass and reports each outcome', async () => {
    const advance = vi.fn((id: string) =>
      Promise.resolve({ state: id === 'a' ? 'WAITING' : 'CAPTURED' }),
    );
    const seen: [string, string][] = [];
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending: () => Promise.resolve(['a', 'b']), advance },
      onAdvanced: (id, state) => seen.push([id, state]),
    });
    expect(await scheduler.runOnce()).toBe(2);
    expect(seen).toEqual([
      ['a', 'WAITING'],
      ['b', 'CAPTURED'],
    ]);
  });

  it('keeps going past an attempt that throws and skips a pass when listing fails', async () => {
    const errors: [unknown, string | null][] = [];
    const advance = vi.fn((id: string) =>
      id === 'bad' ? Promise.reject(new Error('db blip')) : Promise.resolve({ state: 'WAITING' }),
    );
    const pending = vi
      .fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(['bad', 'good'])
      .mockRejectedValueOnce(new Error('list failed'));
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending, advance },
      onError: (error, id) => errors.push([error, id]),
    });
    expect(await scheduler.runOnce()).toBe(1);
    expect(advance).toHaveBeenCalledWith('good');
    expect(await scheduler.runOnce()).toBe(0);
    expect(errors.map(([, id]) => id)).toEqual(['bad', null]);
  });

  it('backs off attempts that wait on a person, keeps live ones fast, and resets on staff action', async () => {
    let now = 0;
    const states = new Map([
      ['declined', 'DECLINED'],
      ['live', 'WAITING'],
    ]);
    const advance = vi.fn((id: string) => Promise.resolve({ state: states.get(id) ?? 'UNKNOWN' }));
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending: () => Promise.resolve(['declined', 'live']), advance },
      intervalMs: 1_000,
      maxBackoffMs: 8_000,
      now: () => now,
    });
    const calls = (id: string) => advance.mock.calls.filter(([c]) => c === id).length;
    // Doubling waits for the declined attempt: due at 2 s, then 4 s later, then capped at 8 s.
    for (let t = 0; t <= 20_000; t += 1_000) {
      now = t;
      await scheduler.runOnce();
    }
    expect(calls('live')).toBe(21);
    expect(calls('declined')).toBe(4); // t=0, 2 s, 6 s, 14 s
    // Staff retried: the attempt is polled on the very next pass.
    scheduler.reset('declined');
    now = 20_500;
    await scheduler.runOnce();
    expect(calls('declined')).toBe(5);
    // Once it is live again it stays on the fast path.
    states.set('declined', 'WAITING');
    now = 23_000;
    await scheduler.runOnce();
    now = 24_000;
    await scheduler.runOnce();
    expect(calls('declined')).toBe(7);
  });

  it('walks pending attempts a page at a time and wraps, so none is crowded out', async () => {
    const all = ['a1', 'a2', 'a3', 'a4', 'a5'];
    const pending = vi.fn((limit: number, after?: string) =>
      Promise.resolve(all.filter((id) => after === undefined || id > after).slice(0, limit)),
    );
    const advance = vi.fn((_id: string) => Promise.resolve({ state: 'WAITING' }));
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending, advance },
      pageSize: 2,
    });
    for (let pass = 0; pass < 4; pass += 1) await scheduler.runOnce();
    expect(pending.mock.calls).toEqual([
      [2, undefined],
      [2, 'a2'],
      [2, 'a4'],
      [2, undefined],
    ]);
    expect(advance.mock.calls.map(([id]) => id)).toEqual([
      'a1',
      'a2',
      'a3',
      'a4',
      'a5',
      'a1',
      'a2',
    ]);
  });

  it('caps the backoff of transient outcomes so a live checkout books quickly', async () => {
    let now = 0;
    const advance = vi.fn(() => Promise.resolve({ state: 'UNKNOWN' }));
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending: () => Promise.resolve(['blip']), advance },
      intervalMs: 1_000,
      now: () => now,
    });
    for (let t = 0; t <= 40_000; t += 1_000) {
      now = t;
      await scheduler.runOnce();
    }
    // 0, 2, 6, 14, 22, 30, 38 s: never more than 8 s apart (UNKNOWN is transient).
    expect(advance).toHaveBeenCalledTimes(7);
  });

  it('slows down on a finished payment that still holds its reader, never on a live one (M6-T10b)', async () => {
    let now = 0;
    const steps = new Map<string, { state: string; readerReleased?: boolean }>([
      ['held', { state: 'CANCELLED', readerReleased: false }],
      ['live', { state: 'WAITING' }],
    ]);
    const advance = vi.fn((id: string) => Promise.resolve(steps.get(id) ?? { state: 'UNKNOWN' }));
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending: () => Promise.resolve(['held', 'live']), advance },
      intervalMs: 1_000,
      now: () => now,
    });
    for (let t = 0; t <= 40_000; t += 1_000) {
      now = t;
      await scheduler.runOnce();
    }
    const calls = (id: string) => advance.mock.calls.filter(([c]) => c === id).length;
    // The reader is read at most every 8 s (0, 2, 6, 14, 22, 30, 38 s), not every pass.
    expect(calls('held')).toBe(7);
    expect(calls('live')).toBe(41);
    // A manager acts: looked at again at once.
    scheduler.reset('held');
    now += 1_000;
    await scheduler.runOnce();
    expect(calls('held')).toBe(8);
  });

  it('runs one pass at a time on its interval, wakes early on poke, and stops cleanly', async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let maxInFlight = 0;
    const advance = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return { state: 'WAITING' };
    });
    const pending = vi.fn(() => Promise.resolve(['a']));
    const scheduler = new CheckoutRecoveryScheduler({
      target: { pending, advance },
      intervalMs: 1_000,
    });
    const loop = scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(pending).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending).toHaveBeenCalledTimes(2);
    scheduler.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toHaveBeenCalledTimes(3);
    expect(scheduler.start()).toBe(loop); // a second start joins the same loop
    await scheduler.stop();
    await loop;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pending).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBe(1);
  });
});
