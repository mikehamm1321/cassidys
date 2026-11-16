import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientErrorBatchSchema, type ClientErrorReport } from '@cassidys/contracts';
import {
  FREEZE_AFTER_MS,
  FROZEN_MS_MAX,
  initialFreezeState,
  stepFreeze,
  type FreezeAction,
  type FreezeEvent,
  type FreezeState,
} from '../src/support/freezeWatch';
import { runFreezeWorker, type FromWorker, type ToWorker } from '../src/support/freezeWorker';
import { createFreezeWorker, startWatchdog, type WorkerLike } from '../src/support/watchdog';

/** Drives the pure machine: the worker's 1 s check from `from` to `to`, page ticks as given. */
function run(
  events: FreezeEvent[],
  state: FreezeState = initialFreezeState(),
): { state: FreezeState; actions: FreezeAction[] } {
  const actions: FreezeAction[] = [];
  let s = state;
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const r = stepFreeze(s, e);
    s = r.state;
    if (r.action) actions.push(r.action);
  }
  return { state: s, actions };
}
const checks = (from: number, to: number, every = 1_000): FreezeEvent[] => {
  const out: FreezeEvent[] = [];
  for (let t = from; t <= to; t += every) out.push({ type: 'check', at: t });
  return out;
};
const ticks = (from: number, to: number, every = 1_000): FreezeEvent[] => {
  const out: FreezeEvent[] = [];
  for (let t = from; t <= to; t += every) out.push({ type: 'tick', at: t + 1 });
  return out;
};

describe('freeze state machine', () => {
  it('a page that keeps ticking is never frozen', () => {
    expect(run([...checks(0, 120_000), ...ticks(0, 120_000)]).actions).toEqual([]);
  });

  it('a 9-second gap is not a freeze; a 10-second one is', () => {
    expect(
      run([...checks(0, 30_000), ...ticks(0, 5_000), ...ticks(14_000, 30_000)]).actions,
    ).toEqual([]);
    const { actions } = run([...checks(0, 40_000), ...ticks(0, 5_000), ...ticks(20_000, 40_000)]);
    expect(actions.map((a) => a.phase)).toEqual(['start', 'end']);
    expect(actions[0]?.frozenMs).toBeGreaterThanOrEqual(FREEZE_AFTER_MS);
    // 5 001 -> 20 001: the whole freeze.
    expect(actions[1]).toEqual({ phase: 'end', since: 5_001, frozenMs: 15_000 });
  });

  it('one freeze gives exactly one start and one end, however long it lasts', () => {
    const { actions } = run([
      ...checks(0, 400_000),
      ...ticks(0, 1_000),
      ...ticks(300_000, 400_000),
    ]);
    expect(actions.map((a) => a.phase)).toEqual(['start', 'end']);
    expect(actions[1]?.frozenMs).toBe(299_000);
  });

  it('two freezes give two pairs', () => {
    const { actions } = run([
      ...checks(0, 100_000),
      ...ticks(0, 10_000),
      ...ticks(30_000, 50_000),
      ...ticks(70_000, 100_000),
    ]);
    expect(actions.map((a) => a.phase)).toEqual(['start', 'end', 'start', 'end']);
  });

  it('a hidden tab is not frozen, and showing it again starts counting afresh', () => {
    const { actions } = run([
      ...checks(0, 200_000),
      ...ticks(0, 5_000),
      { type: 'hidden', at: 5_500, hidden: true },
      // throttled: one tick a minute while hidden
      { type: 'tick', at: 65_000 },
      { type: 'hidden', at: 150_000, hidden: false },
      ...ticks(150_000, 200_000),
    ]);
    expect(actions).toEqual([]);
  });

  it('a page being closed is not frozen', () => {
    const { actions } = run([
      ...checks(0, 100_000),
      ...ticks(0, 5_000),
      { type: 'closing', at: 5_500, closing: true },
    ]);
    expect(actions).toEqual([]);
  });

  it('a device that slept (the worker timer late too) is not frozen', () => {
    // Ticks and checks stop together at 10 s; the machine wakes at 3 610 s.
    const { actions } = run([
      ...checks(0, 10_000),
      ...ticks(0, 10_000),
      ...checks(3_610_000, 3_700_000),
      ...ticks(3_610_500, 3_700_000),
    ]);
    expect(actions).toEqual([]);
  });

  it('a page that wakes slowly after sleep still counts from the wake', () => {
    // The first page tick comes 3 s after the worker wakes: not 3 600 s of freeze.
    const { actions } = run([
      ...checks(0, 10_000),
      ...ticks(0, 10_000),
      ...checks(3_610_000, 3_700_000),
      ...ticks(3_613_000, 3_700_000),
    ]);
    expect(actions).toEqual([]);
  });

  it('a sleep inside a freeze is left out of its length', () => {
    const { actions } = run([
      ...checks(0, 20_000),
      ...ticks(0, 1_000),
      // frozen from 1 001, reported at ~11 s, machine sleeps at 20 s for 100 s
      ...checks(120_000, 125_000),
      { type: 'tick', at: 125_500 },
    ]);
    expect(actions.map((a) => a.phase)).toEqual(['start', 'end']);
    // 1 001 -> 125 500 is 124 499 ms, minus the 100 000 ms of sleep.
    expect(actions[1]?.frozenMs).toBe(24_499);
  });

  it('a freeze longer than the contract allows is reported at the limit', () => {
    const { actions } = run([
      ...checks(0, 5_000_000, 1_000),
      ...ticks(0, 1_000),
      { type: 'tick', at: 5_000_000 },
    ]);
    expect(actions[1]?.frozenMs).toBe(FROZEN_MS_MAX);
  });

  it('nothing before the first tick', () => {
    expect(run(checks(0, 60_000)).actions).toEqual([]);
  });
});

// The known limits written in freezeWatch.ts: the behaviour as it is, recorded so a change to
// it is a decision, not an accident.
describe('freeze state machine: known limits', () => {
  it("a browser's blocking dialog left open 10 s or more is reported as a freeze", () => {
    // window.confirm opens after the tick at 5 001 and is answered at 17 001; the worker keeps
    // time throughout. Start at the first check 10 s or more after 5 001 (16 000: 10 999 ms).
    const { actions } = run([...checks(0, 30_000), ...ticks(0, 5_000), ...ticks(17_000, 30_000)]);
    expect(actions).toEqual([
      { phase: 'start', since: 5_001, frozenMs: 10_999 },
      { phase: 'end', since: 5_001, frozenMs: 12_000 },
    ]);
  });

  it('a real freeze while the worker timer also runs late is not reported', () => {
    // The page stops after 5 001 and answers at 20 001. With the worker on time that is a freeze
    // (start at 16 000, 15 000 ms in all)...
    const page = [...ticks(0, 5_000), ...ticks(20_000, 25_000)];
    expect(run([...checks(0, 25_000), ...page]).actions).toEqual([
      { phase: 'start', since: 5_001, frozenMs: 10_999 },
      { phase: 'end', since: 5_001, frozenMs: 15_000 },
    ]);
    // ...but a busy processor delays the worker's check from 9 000 to 14 000 (6 s after the one
    // at 8 000, more than 1 s + SLEEP_SLACK_MS): read as a sleep, the count restarts at 14 000.
    expect(run([...checks(0, 8_000), ...checks(14_000, 25_000), ...page]).actions).toEqual([]);
  });
});

/** A fake worker global scope wired to runFreezeWorker. */
function workerHarness(fetchStatus: () => number | 'reject' = () => 202) {
  let onMessage: ((e: { data: unknown }) => void) | undefined;
  const toPage: FromWorker[] = [];
  const fetches: { url: string; init: RequestInit }[] = [];
  runFreezeWorker(
    {
      postMessage: (m) => toPage.push(m),
      addEventListener: (_type, fn) => {
        onMessage = fn;
      },
    },
    {
      fetch: (url, init) => {
        fetches.push({ url, init });
        const s = fetchStatus();
        return s === 'reject' ? Promise.reject(new Error('down')) : Promise.resolve({ status: s });
      },
      now: () => Date.now(),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => {
        clearInterval(id as ReturnType<typeof setInterval>);
      },
    },
  );
  const send = (m: ToWorker) => onMessage?.({ data: m });
  const reports = (): ClientErrorReport[] =>
    fetches.flatMap((f) => ClientErrorBatchSchema.parse(JSON.parse(f.init.body as string)).reports);
  return { send, toPage, fetches, reports };
}

const START: ToWorker = {
  type: 'start',
  hubUrl: 'http://hub.local',
  token: 'tok_1234567890', // secret-scan: allow
  app: 'KDS',
  appVersion: '0.0.1+abc',
  screen: 'kitchen',
  hidden: false,
};

describe('worker runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 16, 18, 0, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The page ticks every second for `ms`. */
  async function pageTicks(h: ReturnType<typeof workerHarness>, ms: number) {
    for (let t = 0; t < ms; t += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      h.send({ type: 'tick', screen: 'kitchen' });
    }
  }

  it('sends one FREEZE while frozen and one when it resumes, contract-valid, with the token', async () => {
    const h = workerHarness();
    h.send(START);
    await pageTicks(h, 5_000);
    await vi.advanceTimersByTimeAsync(30_000); // the page is stuck
    expect(h.fetches).toHaveLength(1);
    expect(h.fetches[0]?.url).toBe('http://hub.local/v1/client-errors');
    expect((h.fetches[0]?.init.headers as Record<string, string>)['x-device-token']).toBe(
      'tok_1234567890',
    );
    h.send({ type: 'tick', screen: 'kitchen' });
    await pageTicks(h, 60_000);
    const reports = h.reports();
    expect(reports.map((r) => r.kind)).toEqual(['FREEZE', 'FREEZE']);
    expect(reports[0]).toMatchObject({ app: 'KDS', screen: 'kitchen', message: '', count: 1 });
    expect(reports[0]?.frozenMs).toBeGreaterThanOrEqual(10_000);
    expect(reports[1]?.frozenMs).toBe(30_000);
    expect(reports[0]?.occurredAt).toBe(reports[1]?.occurredAt);
    expect(h.toPage).toEqual([]);
  });

  it('hands an undelivered final report to the page, and drops an undelivered first one', async () => {
    const h = workerHarness(() => 'reject');
    h.send(START);
    await pageTicks(h, 3_000);
    await vi.advanceTimersByTimeAsync(20_000);
    h.send({ type: 'tick', screen: 'kitchen' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetches).toHaveLength(2);
    expect(h.toPage).toHaveLength(1);
    expect(h.toPage[0]?.report).toMatchObject({ kind: 'FREEZE', frozenMs: 20_000 });
  });

  it('without a token it sends nothing itself and hands the final report to the page', async () => {
    const h = workerHarness();
    h.send({ ...START, token: undefined });
    await pageTicks(h, 3_000);
    await vi.advanceTimersByTimeAsync(20_000);
    h.send({ type: 'tick', screen: undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetches).toHaveLength(0);
    expect(h.toPage).toHaveLength(1);
    // A token given later is used.
    h.send({ type: 'token', token: 'tok_later_123456' }); // secret-scan: allow
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.fetches).toHaveLength(1);
  });

  it('hidden and closing pages are not reported', async () => {
    const h = workerHarness();
    h.send(START);
    await pageTicks(h, 3_000);
    h.send({ type: 'hidden', hidden: true });
    await vi.advanceTimersByTimeAsync(120_000);
    h.send({ type: 'hidden', hidden: false });
    await pageTicks(h, 3_000);
    h.send({ type: 'closing', closing: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.fetches).toHaveLength(0);
  });

  it('stop ends its timer', async () => {
    const h = workerHarness();
    h.send(START);
    h.send({ type: 'stop' });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetches).toHaveLength(0);
  });

  it('garbage messages do not throw', () => {
    const h = workerHarness();
    expect(() => {
      h.send(null as unknown as ToWorker);
      h.send({ type: 'nonsense' } as unknown as ToWorker);
    }).not.toThrow();
  });
});

describe('page side of the watchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 16, 18, 0, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function fake() {
    const listeners: Record<
      string,
      ((e: { data?: unknown; preventDefault?: () => void }) => void)[]
    > = {};
    const posted: ToWorker[] = [];
    let terminated = false;
    const worker: WorkerLike = {
      postMessage: (m) => posted.push(m),
      addEventListener: (type: string, fn: (e: { data?: unknown }) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      terminate: () => {
        terminated = true;
      },
    };
    return {
      worker,
      posted,
      terminated: () => terminated,
      emit: (type: string, e: { data?: unknown; preventDefault?: () => void }) => {
        for (const fn of listeners[type] ?? []) fn(e);
      },
    };
  }

  const options = (f: ReturnType<typeof fake>, token: () => string | undefined = () => 't1') => ({
    createWorker: () => f.worker,
    hubUrl: 'http://hub',
    deviceToken: token,
    app: 'POS' as const,
    appVersion: '0.0.1',
    screen: () => 'order',
    onUnsent: vi.fn(),
  });

  it('tells the worker about visibility and pagehide, and re-reads the token', async () => {
    const f = fake();
    const paired: { token?: string } = {};
    const stop = startWatchdog(options(f, () => paired.token));
    expect(f.posted[0]).toMatchObject({ type: 'start', token: undefined, hidden: false });
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    spy.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    spy.mockRestore();
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(f.posted.slice(1)).toEqual([
      { type: 'hidden', hidden: true },
      { type: 'hidden', hidden: false },
      { type: 'closing', closing: true },
      { type: 'closing', closing: false },
    ]);
    paired.token = 'paired_later_123'; // secret-scan: allow
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.posted).toContainEqual({ type: 'token', token: 'paired_later_123' }); // secret-scan: allow
    expect(f.posted.filter((m) => m.type === 'tick')).toHaveLength(30);
    stop?.();
  });

  it('a worker that fails is stopped quietly', () => {
    const f = fake();
    startWatchdog(options(f));
    const preventDefault = vi.fn();
    f.emit('error', { preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(f.terminated()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes an unsent report to the page and ignores other messages', () => {
    const f = fake();
    const o = options(f);
    const stop = startWatchdog(o);
    f.emit('message', { data: { type: 'other' } });
    f.emit('message', { data: null });
    f.emit('message', { data: { type: 'unsent', report: { kind: 'FREEZE' } } });
    expect(o.onUnsent).toHaveBeenCalledTimes(1);
    stop?.();
  });

  it('no worker: no watchdog', () => {
    expect(startWatchdog({ ...options(fake()), createWorker: () => undefined })).toBeUndefined();
  });

  it('known limit: a browser without Worker has no freeze watcher, and nothing else breaks', () => {
    vi.stubGlobal('Worker', undefined);
    try {
      expect(createFreezeWorker()).toBeUndefined();
      expect(
        startWatchdog({ ...options(fake()), createWorker: createFreezeWorker }),
      ).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
