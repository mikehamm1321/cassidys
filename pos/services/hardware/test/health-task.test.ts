import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeClock } from '@cassidys/testing';
import type { ClaimedPrintJob } from '@cassidys/database';
import {
  createHardwareSender,
  createHealthProbe,
  runHealthLoop,
  runWorkerLoop,
} from '../src/runtime';
import { PrinterStateCache, PROBE_TIMEOUT_MS } from '../src/printer-state';
import type { PrinterHealth } from '../src/status';
import { WINDOWS_STATUS_TIMEOUT_MS, type WindowsRunner } from '../src/windows';

/** Audit 2026-11-19 A3-04: printer health must never hold up tickets or the cash drawer. */
type Printer = ClaimedPrintJob['printer'];
const windows = (id: string) =>
  ({ id, transport: 'WINDOWS', profile: 'escpos', host: null, queue_name: `Q-${id}` }) as Printer;
const tcp = {
  id: 'tcp',
  transport: 'TCP',
  profile: 'escpos',
  host: '10.0.0.5',
  port: 9100,
} as Printer;
const never = () => new Promise<PrinterHealth>(() => undefined);

describe('printer state cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('gives up a hung probe after about 3 s and backs off instead of hanging every cycle', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    let probes = 0;
    const cache = new PrinterStateCache({
      clock,
      probe: () => {
        probes++;
        return never();
      },
    });
    // Short enough not to matter to anyone waiting, longer than the Windows helper's own
    // limit so a slow spooler answers for itself.
    expect(PROBE_TIMEOUT_MS).toBeLessThanOrEqual(6000);
    expect(PROBE_TIMEOUT_MS).toBeGreaterThan(WINDOWS_STATUS_TIMEOUT_MS);
    const first = cache.poll(windows('w1'));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(await first).toBe('UNKNOWN');
    // Back-off: the next cycles skip it rather than waiting another 3 s each.
    clock.advance(10_000);
    expect(await cache.poll(windows('w1'))).toBeUndefined();
    clock.advance(19_999);
    expect(await cache.poll(windows('w1'))).toBeUndefined();
    expect(probes).toBe(1);
    clock.advance(1);
    const second = cache.poll(windows('w1'));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(await second).toBe('UNKNOWN');
    expect(probes).toBe(2);
    // The pause doubles after a second timeout.
    clock.advance(59_999);
    expect(await cache.poll(windows('w1'))).toBeUndefined();
    expect(probes).toBe(2);
  });
  it('a send reuses a fresh ready reading instead of probing again', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    let probes = 0;
    const cache = new PrinterStateCache({
      clock,
      probe: () => {
        probes++;
        return Promise.resolve('QUEUE_READY');
      },
    });
    expect(await cache.poll(windows('w1'))).toBe('QUEUE_READY');
    clock.advance(10_000);
    expect(await cache.beforeSend(windows('w1'))).toBe('QUEUE_READY');
    expect(probes).toBe(1);
    clock.advance(10_000);
    expect(await cache.beforeSend(windows('w1'))).toBe('QUEUE_READY');
    expect(probes).toBe(2);
  });
  it('a not-ready reading is checked again before a send, so a fixed printer prints at once', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    let state: PrinterHealth = 'PAPER_OUT';
    const cache = new PrinterStateCache({ clock, probe: () => Promise.resolve(state) });
    expect(await cache.poll(windows('w1'))).toBe('PAPER_OUT');
    state = 'QUEUE_READY';
    expect(await cache.beforeSend(windows('w1'))).toBe('QUEUE_READY');
  });
  it('a send to a printer whose probe timed out fails fast during the back-off', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    let probes = 0;
    const cache = new PrinterStateCache({
      clock,
      probe: () => {
        probes++;
        return never();
      },
    });
    const polled = cache.poll(windows('w1'));
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    await polled;
    expect(await cache.beforeSend(windows('w1'))).toBe('UNKNOWN');
    expect(probes).toBe(1);
  });
  it('the health poll skips a printer while a ticket is going to it, and a send uses a probe in flight', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    let probes = 0,
      answer: (state: PrinterHealth) => void = () => undefined;
    const cache = new PrinterStateCache({
      clock,
      probe: () => {
        probes++;
        return new Promise<PrinterHealth>((resolve) => {
          answer = resolve;
        });
      },
    });
    await cache.sending('w1', async () => {
      expect(await cache.poll(windows('w1'))).toBeUndefined();
    });
    expect(probes).toBe(0);
    const polled = cache.poll(windows('w1'));
    const sent = cache.sending('w1', () => cache.beforeSend(windows('w1')));
    answer('QUEUE_READY');
    expect(await polled).toBe('QUEUE_READY');
    expect(await sent).toBe('QUEUE_READY');
    expect(probes).toBe(1);
  });
});

describe('sender with the shared cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('two hung Windows printers do not slow a ticket to a healthy network printer', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    let tcpSends = 0;
    const cache = new PrinterStateCache({ clock, probe: never });
    const send = createHardwareSender({
      escposStatusIds: new Set(),
      states: cache,
      tcp: () => {
        tcpSends++;
        return Promise.resolve();
      },
      windows: () => Promise.resolve(),
    });
    // Polls in flight on both Windows printers; the ticket to the network printer goes now.
    const polls = [cache.poll(windows('w1')), cache.poll(windows('w2'))];
    await send(tcp, new Uint8Array([1]), 'job');
    expect(tcpSends).toBe(1);
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(await Promise.all(polls)).toEqual(['UNKNOWN', 'UNKNOWN']);
    // While backing off, a ticket to a hung Windows printer is refused before any byte, at once.
    await expect(send(windows('w1'), new Uint8Array([1]), 'job')).rejects.toMatchObject({
      phase: 'before-write',
      code: 'PRINTER_UNKNOWN',
    });
  });
  it('a Windows status check asks the helper for a short timeout, not the 15 s send timeout', async () => {
    const timeouts: (number | undefined)[] = [];
    const run: WindowsRunner = (_request, timeoutMs) => {
      timeouts.push(timeoutMs);
      return Promise.resolve({ ok: true, status: 0 });
    };
    expect(await createHealthProbe(new Set(), run)(windows('w1'))).toBe('QUEUE_READY');
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeLessThanOrEqual(5000);
  });
});

describe('health task', () => {
  it('runs on its own: a hung health poll never stops ticket printing', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    const controller = new AbortController();
    let runs = 0,
      polls = 0;
    const health = runHealthLoop({
      signal: controller.signal,
      onError: () => undefined,
      poll: () => {
        polls++;
        // Hangs until shutdown, like a stuck Windows spooler without a timeout.
        return new Promise<void>((resolve) => {
          controller.signal.addEventListener('abort', () => {
            resolve();
          });
        });
      },
    });
    await runWorkerLoop({
      signal: controller.signal,
      clock,
      onError: () => undefined,
      runOnce: () => {
        runs++;
        if (runs === 5) controller.abort();
        return Promise.resolve(true);
      },
    });
    await health;
    expect({ runs, polls }).toEqual({ runs: 5, polls: 1 });
  });
  it('schedules the next poll from when the last one finished', async () => {
    const controller = new AbortController();
    const steps: string[] = [];
    await runHealthLoop({
      signal: controller.signal,
      intervalMs: 10_000,
      onError: () => {
        steps.push('error');
      },
      poll: () => {
        steps.push('poll');
        return steps.length === 1 ? Promise.reject(new Error('db lost')) : Promise.resolve();
      },
      pause: (ms) => {
        steps.push(`wait ${String(ms)}`);
        if (steps.filter((s) => s === 'poll').length === 3) controller.abort();
        return Promise.resolve();
      },
    });
    expect(steps).toEqual([
      'poll',
      'error',
      'wait 10000',
      'poll',
      'wait 10000',
      'poll',
      'wait 10000',
    ]);
  });
  it('a slow poll inside the worker loop is not re-run straight after one ticket', async () => {
    const clock = fakeClock('2026-11-19T19:00:00Z');
    const controller = new AbortController();
    let polls = 0,
      runs = 0;
    await runWorkerLoop({
      signal: controller.signal,
      clock,
      onError: () => undefined,
      poll: () => {
        polls++;
        clock.advance(15_000); // a slow poll, as with a hung spooler
        return Promise.resolve();
      },
      runOnce: () => {
        runs++;
        if (runs === 3) controller.abort();
        return Promise.resolve(true);
      },
    });
    expect({ polls, runs }).toEqual({ polls: 1, runs: 3 });
  });
});
