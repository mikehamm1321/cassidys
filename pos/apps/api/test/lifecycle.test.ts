import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import {
  closeAndExit,
  CLOSE_LIMIT_MS,
  migrationDecision,
  watchStopFile,
  type LifecycleLog,
} from '../src/lifecycle';

/** Wave 24 review: the hub refuses a schema behind its code, and stops cleanly for upgrades. */
function recorder() {
  const lines: string[] = [];
  const log: LifecycleLog = {
    info: (msg) => lines.push(msg),
    error: (_obj, msg) => lines.push(msg),
  };
  return { lines, log };
}

/** A hand-wound timer: `fire(ms)` runs every timer due by then. */
function fakeTimers() {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (handle: unknown) => {
      (handle as { live: boolean }).live = false;
    },
    advance: (ms: number) => {
      now += ms;
      for (const t of timers)
        if (t.live && t.at <= now) {
          t.live = false;
          t.fn();
        }
    },
  };
}

describe('migrationDecision', () => {
  it('serves with nothing pending', () => {
    expect(migrationDecision('production', [])).toEqual({ action: 'ok' });
    expect(migrationDecision('development', [])).toEqual({ action: 'ok' });
  });

  it('refuses in production with one line naming the migrations and the command', () => {
    const d = migrationDecision('production', ['2026111501_a', '2026111502_b']);
    expect(d.action).toBe('refuse');
    if (d.action === 'ok') return;
    expect(d.message).not.toContain('\n');
    expect(d.message).toContain('2026111501_a, 2026111502_b');
    expect(d.message).toContain('pnpm db:migrate');
  });

  it('only warns in development and test', () => {
    expect(migrationDecision('development', ['2026111501_a']).action).toBe('warn');
    expect(migrationDecision('test', ['2026111501_a']).action).toBe('warn');
  });
});

describe('closeAndExit', () => {
  it('exits 0 once the close finishes', async () => {
    const t = fakeTimers();
    const codes: number[] = [];
    const { log } = recorder();
    await closeAndExit({ close: () => Promise.resolve(), exit: (c) => codes.push(c), log, ...t });
    t.advance(CLOSE_LIMIT_MS);
    expect(codes).toEqual([0]);
  });

  it('exits 1 when the close fails', async () => {
    const t = fakeTimers();
    const codes: number[] = [];
    const { lines, log } = recorder();
    await closeAndExit({
      close: () => Promise.reject(new Error('pool would not end')),
      exit: (c) => codes.push(c),
      log,
      ...t,
    });
    expect(codes).toEqual([1]);
    expect(lines).toEqual(['error during shutdown']);
  });

  it('exits 1 after 20 s when the close hangs, and only once', async () => {
    const t = fakeTimers();
    const codes: number[] = [];
    const { lines, log } = recorder();
    let finishClose!: () => void;
    const closing = closeAndExit({
      close: () =>
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
      exit: (c) => codes.push(c),
      log,
      ...t,
    });
    t.advance(19_999);
    expect(codes).toEqual([]);
    t.advance(1);
    expect(codes).toEqual([1]);
    expect(lines).toEqual(['graceful stop did not finish within 20 s; exiting']);
    finishClose();
    await closing;
    expect(codes).toEqual([1]);
  });
});

describe('watchStopFile', () => {
  function world(initially = false) {
    const files = new Set<string>(initially ? ['C:/hub/stop'] : []);
    let tick: (() => void) | undefined;
    let cancelled = 0;
    const stops: string[] = [];
    const { lines, log } = recorder();
    const unwatch = watchStopFile({
      path: 'C:/hub/stop',
      exists: (p) => files.has(p),
      remove: (p) => {
        files.delete(p);
      },
      onStop: () => stops.push('stop'),
      log,
      every: (fn, ms) => {
        expect(ms).toBe(1000);
        tick = fn;
        return () => {
          cancelled++;
        };
      },
    });
    return {
      files,
      stops,
      lines,
      unwatch,
      cancelled: () => cancelled,
      tick: () => tick?.(),
    };
  }

  it('does nothing until the file appears, then deletes it, logs one line and stops once', () => {
    const w = world();
    w.tick();
    w.tick();
    expect(w.stops).toEqual([]);
    w.files.add('C:/hub/stop');
    w.tick();
    expect(w.stops).toEqual(['stop']);
    expect(w.files.has('C:/hub/stop')).toBe(false);
    expect(w.lines).toEqual(['stop file found: finishing current work and stopping']);
    expect(w.cancelled()).toBe(1);
    w.files.add('C:/hub/stop');
    w.tick();
    expect(w.stops).toEqual(['stop']);
  });

  it('removes a stop file left from before this start instead of stopping on it', () => {
    const w = world(true);
    expect(w.files.size).toBe(0);
    w.tick();
    expect(w.stops).toEqual([]);
    expect(w.lines).toEqual(['removed a stop file left from an earlier stop']);
  });

  it('stops watching when asked', () => {
    const w = world();
    w.unwatch();
    w.files.add('C:/hub/stop');
    w.tick();
    expect(w.stops).toEqual([]);
  });

  it('a stop file within the 20 s close limit means an exit within about 25 s', () => {
    // The contract with the upgrade script: file appears -> hub exits within about 25 s.
    const t = fakeTimers();
    const codes: number[] = [];
    const { log } = recorder();
    const files = new Set<string>();
    let tick: (() => void) | undefined;
    watchStopFile({
      path: 'stop',
      exists: (p) => files.has(p),
      remove: (p) => files.delete(p),
      onStop: () => {
        void closeAndExit({
          close: () => new Promise<void>(() => undefined), // hangs
          exit: (c) => codes.push(c),
          log,
          ...t,
        });
      },
      log,
      every: (fn) => {
        tick = fn;
        return () => undefined;
      },
    });
    files.add('stop');
    t.advance(1000);
    tick?.(); // seen within one second
    t.advance(CLOSE_LIMIT_MS);
    expect(codes).toEqual([1]);
    expect(1000 + CLOSE_LIMIT_MS).toBeLessThanOrEqual(25_000);
  });
});

describe('HUB_STOP_FILE setting', () => {
  it('is off unless set, and takes a path', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).HUB_STOP_FILE).toBeUndefined();
    expect(loadConfig({ NODE_ENV: 'test', HUB_STOP_FILE: 'C:\\hub\\stop' }).HUB_STOP_FILE).toBe(
      'C:\\hub\\stop',
    );
  });
});
