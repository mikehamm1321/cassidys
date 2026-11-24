import { describe, expect, it } from 'vitest';
import {
  asksStatus,
  hardwareConfig,
  createHardwareSender,
  runWorkerLoop,
  runHardwareTurn,
} from '../src/runtime';
import { fakeClock } from '@cassidys/testing';
import type { ClaimedPrintJob } from '@cassidys/database';
const printer = {
  id: 'p1',
  transport: 'TCP',
  profile: 'escpos',
  host: '127.0.0.1',
  port: 9100,
} as ClaimedPrintJob['printer'];
describe('hardware runtime', () => {
  it('a drawer deadline is checked again after the health probe', async () => {
    const clock = fakeClock('2026-11-10T20:00:00Z');
    let sends = 0;
    const send = createHardwareSender({
      escposStatusIds: new Set(['p1']),
      probe: () => {
        clock.advance(1000);
        return Promise.resolve('READY');
      },
      tcp: () => {
        sends++;
        return Promise.resolve();
      },
    });
    await expect(
      send(printer, new Uint8Array([1]), 'drawer', {
        atMs: clock.nowMs() + 1000,
        nowMs: () => clock.nowMs(),
      }),
    ).rejects.toMatchObject({ phase: 'before-write', code: 'NOT_SENT_IN_TIME' });
    expect(sends).toBe(0);
  });
  it.each([false, true, 'error'] as const)(
    'always runs tickets after the drawer step (%s)',
    async (drawerResult) => {
      const steps: string[] = [];
      const result = await runHardwareTurn({
        drawer: () => {
          steps.push('drawer');
          return drawerResult === 'error'
            ? Promise.reject(new Error('drawer db failed'))
            : Promise.resolve(drawerResult);
        },
        tickets: () => {
          steps.push('ticket');
          return Promise.resolve(true);
        },
        onDrawerError: () => {
          steps.push('drawer-error');
        },
      });
      expect(steps).toEqual(
        drawerResult === 'error' ? ['drawer', 'drawer-error', 'ticket'] : ['drawer', 'ticket'],
      );
      expect(result).toBe(true);
    },
  );
  it.each([false, true])(
    'reports drawer work even when no ticket is waiting (%s)',
    async (worked) => {
      expect(
        await runHardwareTurn({
          drawer: () => Promise.resolve(worked),
          tickets: () => Promise.resolve(false),
          onDrawerError: () => undefined,
        }),
      ).toBe(worked);
    },
  );
  it('still reports a ticket spooler error to the worker loop', async () => {
    await expect(
      runHardwareTurn({
        drawer: () => Promise.resolve(false),
        tickets: () => Promise.reject(new Error('ticket db failed')),
        onDrawerError: () => undefined,
      }),
    ).rejects.toThrow('ticket db failed');
  });
  it('requires a database and location and validates opt-in status IDs', () => {
    expect(() => hardwareConfig({})).toThrow();
    expect(() =>
      hardwareConfig({
        DATABASE_URL: 'postgres://localhost/test',
        LOCATION_ID: 'test',
        HARDWARE_ESCPOS_STATUS_IDS: 'oops',
      }),
    ).toThrow();
    expect(
      hardwareConfig({ DATABASE_URL: 'postgres://localhost/test', LOCATION_ID: 'test' })
        .escposStatusIds.size,
    ).toBe(0);
  });
  it('holds paper-out jobs before sending and sends once after recovery', async () => {
    let health = 'PAPER_OUT' as 'PAPER_OUT' | 'READY',
      sends = 0;
    const send = createHardwareSender({
      escposStatusIds: new Set(['p1']),
      probe: () => Promise.resolve(health),
      tcp: () => {
        sends++;
        return Promise.resolve();
      },
    });
    await expect(send(printer, new Uint8Array([1]), 'job')).rejects.toMatchObject({
      phase: 'before-write',
      code: 'PRINTER_PAPER_OUT',
    });
    expect(sends).toBe(0);
    health = 'READY';
    await send(printer, new Uint8Array([1]), 'job');
    expect(sends).toBe(1);
  });
  it('a printer whose own entry says statusCheck is asked first, with no id on the list', async () => {
    const mine = {
      ...printer,
      settings: { statusCheck: true },
    } as unknown as ClaimedPrintJob['printer'];
    let state: 'PAPER_OUT' | 'READY' = 'PAPER_OUT';
    let asked = 0;
    let sends = 0;
    const send = createHardwareSender({
      escposStatusIds: new Set(),
      probe: () => {
        asked++;
        return Promise.resolve(state);
      },
      tcp: () => {
        sends++;
        return Promise.resolve();
      },
    });
    await expect(send(mine, new Uint8Array([1]), 'job')).rejects.toMatchObject({
      phase: 'before-write',
      code: 'PRINTER_PAPER_OUT',
    });
    expect(sends).toBe(0);
    state = 'READY';
    await send(mine, new Uint8Array([1]), 'job');
    expect([asked, sends]).toEqual([2, 1]);
    // Without the setting (and off the list) the same printer is sent to unasked, as before.
    asked = 0;
    await send(printer, new Uint8Array([1]), 'job');
    expect(asked).toBe(0);
    expect(asksStatus(mine, new Set())).toBe(true);
    expect(asksStatus(printer, new Set())).toBe(false);
    expect(asksStatus(printer, new Set(['p1']))).toBe(true);
    expect(asksStatus({ id: 'x', settings: { statusCheck: 'yes' } }, new Set())).toBe(false);
  });

  it('does not send unconfirmed status commands to Star printers', async () => {
    let probes = 0,
      sends = 0;
    const send = createHardwareSender({
      escposStatusIds: new Set(),
      probe: () => {
        probes++;
        return Promise.resolve('UNKNOWN');
      },
      tcp: () => {
        sends++;
        return Promise.resolve();
      },
    });
    await send({ ...printer, profile: 'star-graphic' }, new Uint8Array([1]), 'job');
    expect([probes, sends]).toEqual([0, 1]);
  });
  it('rejects a status allowlist/profile mismatch instead of querying it', async () => {
    let probes = 0;
    const send = createHardwareSender({
      escposStatusIds: new Set(['p1']),
      probe: () => {
        probes++;
        return Promise.resolve('READY');
      },
    });
    await expect(
      send({ ...printer, profile: 'star-line' }, new Uint8Array([1]), 'job'),
    ).rejects.toMatchObject({ phase: 'before-write', code: 'STATUS_PROFILE_MISMATCH' });
    expect(probes).toBe(0);
  });
  // M10-T06 load test: a burst of 12 tickets took about 3 s to drain because the loop paused
  // after every job. It pauses only when there was nothing to print.
  it('prints queued jobs back to back, pausing only when the queue is empty', async () => {
    const clock = fakeClock('2026-11-07T19:00:00Z');
    const controller = new AbortController();
    const steps: string[] = [];
    let queued = 3;
    await runWorkerLoop({
      signal: controller.signal,
      clock,
      runOnce: () => {
        if (queued === 0) {
          steps.push('empty');
          return Promise.resolve(false);
        }
        queued -= 1;
        steps.push('printed');
        return Promise.resolve(true);
      },
      poll: () => Promise.resolve(),
      onError: () => undefined,
      pause: () => {
        steps.push('pause');
        if (steps.filter((x) => x === 'pause').length === 2) controller.abort();
        return Promise.resolve();
      },
    });
    expect(steps).toEqual(['printed', 'printed', 'printed', 'empty', 'pause', 'empty', 'pause']);
  });

  it('keeps polling after a worker error and waits for in-flight work on shutdown', async () => {
    const clock = fakeClock('2026-11-07T19:00:00Z');
    const controller = new AbortController();
    let runs = 0,
      polls = 0,
      failures = 0,
      completed = false;
    await runWorkerLoop({
      signal: controller.signal,
      clock,
      runOnce: async () => {
        runs++;
        if (runs === 1) throw new Error('db lost');
        controller.abort();
        await Promise.resolve();
        completed = true;
        return true;
      },
      poll: () => {
        polls++;
        return Promise.resolve();
      },
      onError: () => {
        failures++;
      },
      pause: () => {
        clock.advance(10000);
        return Promise.resolve();
      },
    });
    expect({ runs, polls, failures, completed }).toEqual({
      runs: 2,
      polls: 2,
      failures: 1,
      completed: true,
    });
  });
});
