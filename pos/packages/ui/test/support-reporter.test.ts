import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClientErrorBatchSchema,
  SCREEN_CHECK_IN_SECONDS,
  ScreenCheckInSchema,
  type ClientErrorReport,
} from '@cassidys/contracts';
import {
  CHECK_IN_PATH,
  CLIENT_ERRORS_PATH,
  createSupportReporter,
  type SupportReporterOptions,
} from '../src/support/reporter';

interface Call {
  path: string;
  body: unknown;
  keepalive: boolean;
}

/** A fake hub: records every call and answers with whatever `status` currently says. */
function fakeHub() {
  const calls: Call[] = [];
  const hub = {
    calls,
    status: 204 as number | 'throw' | 'reject',
    send: vi.fn((path: string, body: unknown, options: { keepalive: boolean }) => {
      calls.push({
        path,
        body: JSON.parse(JSON.stringify(body)) as unknown,
        keepalive: options.keepalive,
      });
      if (hub.status === 'throw') throw new Error('send blew up');
      if (hub.status === 'reject') return Promise.reject(new Error('network down'));
      return Promise.resolve({ status: hub.status });
    }),
    batches: () =>
      calls
        .filter((c) => c.path === CLIENT_ERRORS_PATH)
        .map((c) => ClientErrorBatchSchema.parse(c.body).reports),
    reports: (): ClientErrorReport[] => hub.batches().flat(),
    checkIns: () =>
      calls
        .filter((c) => c.path === CHECK_IN_PATH)
        .map((c) => ({
          ...ScreenCheckInSchema.parse(c.body),
          keepalive: c.keepalive,
        })),
  };
  return hub;
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

let hub: ReturnType<typeof fakeHub>;
let logs: string[];
let reporters: { stop: () => void }[];

function make(extra: Partial<SupportReporterOptions> = {}) {
  const r = createSupportReporter({
    app: 'POS',
    appVersion: '0.0.1+abc',
    send: hub.send,
    screen: () => 'order',
    storage: memoryStorage(),
    loadId: 'load-1',
    log: (line) => logs.push(line),
    ...extra,
  });
  reporters.push(r);
  return r;
}

function fireError(
  error: unknown,
  message = error instanceof Error ? error.message : 'x',
  filename = '',
) {
  window.dispatchEvent(new ErrorEvent('error', { error, message, filename }));
}
function fireRejection(reason: unknown) {
  const event = new Event('unhandledrejection');
  Object.defineProperty(event, 'reason', { value: reason });
  window.dispatchEvent(event);
}
function errorAt(message: string, frame = 'at render (https://hub/pos/assets/index-abc.js:1:1)') {
  const e = new Error(message);
  e.stack = `Error: ${message}\n    ${frame}\n    at other (https://hub/pos/assets/index-abc.js:2:2)`;
  return e;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 16, 18, 0, 0) });
  hub = fakeHub();
  logs = [];
  reporters = [];
});
afterEach(() => {
  for (const r of reporters) r.stop();
  vi.useRealTimers();
});

describe('each kind gives a contract-valid report', () => {
  it('ERROR from window error', async () => {
    make().start();
    fireError(errorAt('boom'));
    await vi.advanceTimersByTimeAsync(10);
    const [r] = hub.reports();
    expect(r).toMatchObject({
      app: 'POS',
      appVersion: '0.0.1+abc',
      kind: 'ERROR',
      screen: 'order',
      count: 1,
    });
    expect(r?.message).toBe('Error: boom');
    expect(r?.stack).toContain('index-abc.js:1:1');
    expect(r?.occurredAt).toBe('2026-11-16T18:00:00.000Z');
  });

  it('ERROR without an error object uses the event message', async () => {
    make().start();
    fireError(null, 'Uncaught ReferenceError: foo is not defined');
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.reports()[0]?.message).toBe('Uncaught ReferenceError: foo is not defined');
  });

  it('REJECTION from unhandledrejection, including non-error reasons', async () => {
    make().start();
    fireRejection(errorAt('nope'));
    fireRejection({ secretOrder: 'large pepperoni for Pat' });
    await vi.advanceTimersByTimeAsync(10);
    const reports = hub.reports();
    expect(reports.map((r) => r.kind)).toEqual(['REJECTION', 'REJECTION']);
    expect(reports[1]?.message).toBe('Non-error value (Object)');
    expect(JSON.stringify(hub.calls)).not.toContain('pepperoni');
  });

  it('CRASH goes out at once, alone, with keepalive and the component stack', async () => {
    const r = make();
    r.start();
    r.crash(errorAt('render failed'), '\n    at Order\n    at App');
    await vi.advanceTimersByTimeAsync(0);
    const call = hub.calls.find((c) => c.path === CLIENT_ERRORS_PATH);
    expect(call?.keepalive).toBe(true);
    const [report] = hub.reports();
    expect(report).toMatchObject({ kind: 'CRASH', message: 'Error: render failed' });
    expect(report?.componentStack).toContain('at Order');
  });

  it('a crash works before start(), and the same error object on window.onerror is not new', async () => {
    const r = make();
    const e = errorAt('render failed');
    r.crash(e, '');
    r.start();
    fireError(e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.reports().map((x) => x.kind)).toEqual(['CRASH']);
  });

  it('a screen() that is not the contract shape, or throws, is left out', async () => {
    make({ screen: () => 'Orders/8f14e45f' }).start();
    fireError(errorAt('a'));
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.reports()[0]?.screen).toBeUndefined();
    make({
      screen: () => {
        throw new Error('screen broke');
      },
    }).crash(errorAt('b'), '');
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.reports()[1]).toMatchObject({ kind: 'CRASH', message: 'Error: b' });
    expect(hub.reports()[1]?.screen).toBeUndefined();
  });

  it('an unusable appVersion is still contract-valid', async () => {
    make({ appVersion: `  ${'v'.repeat(80)}  ` }).crash(errorAt('a'), '');
    make({ appVersion: '   ' }).crash(errorAt('b'), '');
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.reports().map((r) => r.appVersion)).toEqual(['v'.repeat(40), 'unknown']);
  });
});

describe('cutting and scrubbing', () => {
  it('cuts message and stacks to the contract limits', async () => {
    const r = make();
    const e = new Error('m'.repeat(3_000));
    e.stack = `Error\n    at a (x.js:1:1)\n${'s'.repeat(9_000)}`;
    r.crash(e, 'c'.repeat(9_000));
    await vi.advanceTimersByTimeAsync(0);
    const [report] = hub.reports();
    expect(report?.message.length).toBe(500);
    expect(report?.stack?.length).toBe(4_000);
    expect(report?.componentStack?.length).toBe(4_000);
  });

  it('a stack cannot carry an id or a phone from the address', async () => {
    make().start();
    const planted = 'http://hub/pos/orders/8f14e45f?phone=8315550100';
    const e = new Error(`failed loading ${planted}`);
    e.stack = `Error: x\n    at load (${planted}:3:9)\n    at y@${planted}`;
    fireError(e);
    await vi.advanceTimersByTimeAsync(10);
    const body = JSON.stringify(hub.calls);
    expect(body).not.toContain('8f14e45f');
    expect(body).not.toContain('8315550100');
    expect(body).not.toContain('phone=');
    expect(body).not.toContain('/orders/');
  });

  it('never sends the page address, storage contents or the device token', async () => {
    const token = 'dev_tok_7f3a9c1e5b2d'; // secret-scan: allow
    localStorage.setItem('cassidys.pos.deviceToken', token);
    localStorage.setItem('cassidys.pos.cart', '{"customer":"Pat Lee","phone":"8315550100"}');
    sessionStorage.setItem('cassidys.pos.staffToken', 'staff_tok_99887766');
    window.history.replaceState(null, '', '/pos/orders/5d41402a?phone=8315550199');
    const r = make({ deviceToken: () => token, storage: sessionStorage });
    r.start();
    const e = new Error(`request with ${token} failed`);
    e.stack = `Error\n    at f (${window.location.href}:1:1)`;
    fireError(e);
    fireRejection(errorAt(`x ${token}`));
    r.crash(errorAt('crash'), '');
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(10_000);
    const body = JSON.stringify(hub.calls);
    expect(hub.reports().length).toBeGreaterThanOrEqual(3);
    for (const planted of [
      token,
      'Pat Lee',
      '8315550100',
      'staff_tok_99887766',
      '5d41402a',
      '8315550199',
      window.location.href,
    ])
      expect(body).not.toContain(planted);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });
});

describe('grouping and limits', () => {
  it('identical errors in one window are one report with a count', async () => {
    make().start();
    for (let i = 0; i < 7; i += 1) fireError(errorAt('loop'));
    fireError(errorAt('loop', 'at elsewhere (https://hub/pos/assets/index-abc.js:9:9)'));
    await vi.advanceTimersByTimeAsync(10);
    const reports = hub.reports();
    expect(reports).toHaveLength(2);
    expect(reports[0]?.count).toBe(7);
    expect(reports[1]?.count).toBe(1);
  });

  it('a batch goes out at most every 5 seconds, at most 20 reports', async () => {
    make().start();
    fireError(errorAt('first'));
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.batches()).toHaveLength(1);
    for (let i = 0; i < 25; i += 1) fireError(errorAt(`distinct ${i}`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(hub.batches()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hub.batches()).toHaveLength(2);
    // The queue holds 20 at most; the five beyond were dropped, not sent later.
    expect(hub.batches()[1]).toHaveLength(20);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.batches()).toHaveLength(2);
  });

  it('a render loop sends at most 30 reports a minute, then nothing until the minute is over', async () => {
    make().start();
    const sentAt: number[] = [];
    let seen = 0;
    for (let s = 0; s < 120; s += 1) {
      for (let i = 0; i < 5; i += 1) fireError(errorAt(`loop ${s}-${i}`));
      await vi.advanceTimersByTimeAsync(1_000);
      const n = hub.reports().length;
      for (; seen < n; seen += 1) sentAt.push(Date.now());
    }
    const start = Date.UTC(2026, 10, 16, 18, 0, 0);
    const minute = (m: number) =>
      sentAt.filter((t) => t - start >= m * 60_000 && t - start < (m + 1) * 60_000).length;
    expect(minute(0)).toBe(30);
    expect(minute(1)).toBe(30);
    // After the 30th, silence until the minute has passed.
    const thirtieth = sentAt[29] ?? 0;
    expect(sentAt[30]).toBeGreaterThanOrEqual(start + 60_000);
    expect(thirtieth - start).toBeLessThan(15_000);
  });

  it('crashes count toward the minute too', async () => {
    const r = make();
    r.start();
    for (let i = 0; i < 40; i += 1) r.crash(errorAt(`crash ${i}`), '');
    await vi.advanceTimersByTimeAsync(59_000);
    expect(hub.reports().length).toBe(30);
  });
});

describe('a hub that cannot be reached', () => {
  it('keeps at most 20 pending, tries again later, and sends counts without duplicates', async () => {
    hub.status = 503;
    make().start();
    fireError(errorAt('a'));
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.batches()).toHaveLength(1);
    // While failing, more of the same and many distinct ones arrive.
    fireError(errorAt('a'));
    fireError(errorAt('a'));
    for (let i = 0; i < 30; i += 1) fireError(errorAt(`d${i}`));
    // No tight loop: nothing for the next 4 seconds.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(hub.batches()).toHaveLength(1);
    hub.status = 200;
    await vi.advanceTimersByTimeAsync(60_000);
    const sent = hub.batches().slice(1).flat();
    expect(sent).toHaveLength(20);
    const a = sent.filter((r) => r.message === 'Error: a');
    expect(a).toHaveLength(1);
    expect(a[0]?.count).toBe(3);
    // Delivered once: nothing more goes out afterwards.
    const total = hub.batches().length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hub.batches()).toHaveLength(total);
  });

  it('backs off between attempts: a handful in two minutes, not hundreds', async () => {
    hub.status = 'reject';
    make().start();
    fireError(errorAt('e'));
    await vi.advanceTimersByTimeAsync(0);
    const attempts = () => hub.batches().length;
    expect(attempts()).toBe(1);
    await vi.advanceTimersByTimeAsync(4_990);
    expect(attempts()).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    // Again after 5 s, 10 s, 20 s, 40 s, 60 s…
    expect(attempts()).toBeGreaterThanOrEqual(3);
    expect(attempts()).toBeLessThanOrEqual(6);
    hub.status = 204;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      hub
        .batches()
        .at(-1)
        ?.map((r) => [r.message, r.count]),
    ).toEqual([['Error: e', 1]]);
  });

  it.each([429, 408, 500, 503, 0, 'reject'] as const)('treats %s as try-again', async (status) => {
    hub.status = status;
    make().start();
    fireError(errorAt('e'));
    await vi.advanceTimersByTimeAsync(0);
    hub.status = 204;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.batches()).toHaveLength(2);
  });

  it('a 400 is not sent again', async () => {
    hub.status = 400;
    make().start();
    fireError(errorAt('bad'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hub.batches()).toHaveLength(1);
  });

  it('logs one console line per run of failures', async () => {
    hub.status = 'reject';
    make().start();
    for (let i = 0; i < 5; i += 1) {
      fireError(errorAt(`f${i}`));
      await vi.advanceTimersByTimeAsync(70_000);
    }
    expect(logs).toHaveLength(1);
    hub.status = 204;
    await vi.advanceTimersByTimeAsync(70_000);
    hub.status = 500;
    fireError(errorAt('again'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(logs).toHaveLength(2);
  });

  it('a failed crash is kept and sent with the next batch', async () => {
    hub.status = 'reject';
    const r = make();
    r.start();
    r.crash(errorAt('render'), 'at App');
    await vi.advanceTimersByTimeAsync(0);
    hub.status = 204;
    await vi.advanceTimersByTimeAsync(10_000);
    const crashes = hub.reports().filter((x) => x.kind === 'CRASH');
    expect(crashes).toHaveLength(2); // the failed attempt, then the delivered one
    expect(hub.calls.at(-1)?.keepalive).toBe(false);
  });
});

describe('noise that is dropped', () => {
  it('browser extensions and the cross-origin "Script error."', async () => {
    const r = make();
    r.start();
    const ext = new Error('ext');
    ext.stack = 'Error: ext\n    at x (chrome-extension://abcdef/content.js:1:1)';
    fireError(ext);
    const moz = new Error('moz');
    moz.stack = 'x@moz-extension://abcdef/content.js:1:1';
    fireRejection(moz);
    fireError(null, 'Script error.');
    fireError(null, 'oops', 'chrome-extension://abcdef/inject.js');
    r.crash(ext, '');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.reports()).toHaveLength(0);
  });
});

describe('browser notices that are not faults', () => {
  it('a postponed layout pass (ResizeObserver) is not reported; a real error still is', async () => {
    const r = make();
    r.start();
    fireError(null, 'ResizeObserver loop completed with undelivered notifications.');
    fireError(null, 'ResizeObserver loop limit exceeded');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.reports()).toHaveLength(0);
    fireError(new Error('ResizeObserver is not defined'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.reports()).toHaveLength(1);
  });
});

describe('the reporter is never the problem', () => {
  it('a send that throws is swallowed, never reported, never retried in a loop', async () => {
    hub.status = 'throw';
    const r = make();
    const seen: unknown[] = [];
    const spy = (e: ErrorEvent) => seen.push(e.error);
    window.addEventListener('error', spy);
    expect(() => {
      r.start();
    }).not.toThrow();
    expect(() => {
      r.crash(errorAt('render'), '');
    }).not.toThrow();
    fireError(errorAt('one'));
    await vi.advanceTimersByTimeAsync(120_000);
    window.removeEventListener('error', spy);
    // Only the one error the test raised reached window; the reporter raised none.
    expect(seen).toHaveLength(1);
    const messages = hub.calls
      .filter((c) => c.path === CLIENT_ERRORS_PATH)
      .flatMap((c) => (c.body as { reports: { message: string }[] }).reports.map((x) => x.message));
    expect(messages.some((m) => m.includes('send blew up'))).toBe(false);
    // Check-ins (5 in 2 min) plus a bounded number of error attempts.
    expect(hub.calls.length).toBeLessThan(20);
  });

  it('an error event raised while the reporter itself runs is not reported', async () => {
    const r = make({
      send: (path, body, o) => {
        // A badly behaved send that makes the page raise an error inside the reporter.
        if (path === CLIENT_ERRORS_PATH) fireError(new Error('raised inside send'));
        return hub.send(path, body, o);
      },
    });
    r.start();
    fireError(errorAt('real'));
    await vi.advanceTimersByTimeAsync(60_000);
    const messages = hub.reports().map((x) => x.message);
    expect(messages).toEqual(['Error: real']);
  });

  it('a rejection carrying the reporter own send error is not reported', async () => {
    hub.status = 'reject';
    const r = make();
    r.start();
    fireError(errorAt('one'));
    await vi.advanceTimersByTimeAsync(10);
    const rejected = hub.send.mock.results.find((x) => x.value instanceof Promise)?.value as
      Promise<unknown> | undefined;
    const reason = await rejected?.catch((e: unknown) => e);
    fireRejection(reason);
    hub.status = 204;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hub.reports().some((x) => x.message.includes('network down'))).toBe(false);
  });

  it('error objects with throwing getters do not escape', async () => {
    make().start();
    const evil = new Error('evil');
    Object.defineProperty(evil, 'stack', {
      get() {
        throw new Error('getter');
      },
    });
    expect(() => {
      fireError(evil);
    }).not.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.reports().some((x) => x.message.includes('getter'))).toBe(false);
  });
});

describe('reload loops', () => {
  it('the same crash after a reload is reported again; twice in one load only once at once', async () => {
    const storage = memoryStorage();
    const first = make({ storage, loadId: 'load-1' });
    first.start();
    first.crash(errorAt('loop crash'), 'at App');
    first.crash(errorAt('loop crash'), 'at App');
    await vi.advanceTimersByTimeAsync(0);
    const keepalives = () =>
      hub.calls.filter((c) => c.path === CLIENT_ERRORS_PATH && c.keepalive).length;
    expect(keepalives()).toBe(1);
    expect(storage.map.get('cassidys.support.crashes')).not.toContain('loop crash');
    first.stop();
    // The page reloads 3 seconds later and crashes the same way.
    await vi.advanceTimersByTimeAsync(3_000);
    const second = make({ storage, loadId: 'load-2' });
    second.start();
    second.crash(errorAt('loop crash'), 'at App');
    await vi.advanceTimersByTimeAsync(0);
    expect(keepalives()).toBe(2);
  });

  it('the repeat within one load is grouped into the next batch with a count', async () => {
    const r = make();
    r.start();
    r.crash(errorAt('again'), '');
    r.crash(errorAt('again'), '');
    r.crash(errorAt('again'), '');
    await vi.advanceTimersByTimeAsync(10_000);
    const crashes = hub.reports().filter((x) => x.kind === 'CRASH');
    expect(crashes.map((x) => x.count)).toEqual([1, 2]);
  });

  it('works when storage refuses', async () => {
    const r = make({
      storage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
    });
    r.crash(errorAt('x'), '');
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.reports()).toHaveLength(1);
  });
});

describe('check-ins', () => {
  it('one at start, then every 30 seconds, and a closing one with keepalive on pagehide', async () => {
    make({ app: 'KDS', appVersion: '1.2.3' }).start();
    expect(hub.checkIns()).toEqual([
      { app: 'KDS', appVersion: '1.2.3', closing: false, keepalive: false },
    ]);
    await vi.advanceTimersByTimeAsync(SCREEN_CHECK_IN_SECONDS * 1_000 - 1);
    expect(hub.checkIns()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(hub.checkIns()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SCREEN_CHECK_IN_SECONDS * 1_000 * 3);
    expect(hub.checkIns()).toHaveLength(5);
    window.dispatchEvent(new Event('pagehide'));
    expect(hub.checkIns().at(-1)).toEqual({
      app: 'KDS',
      appVersion: '1.2.3',
      closing: true,
      keepalive: true,
    });
  });

  it('keeps checking in while the tab is hidden (a kitchen screen is always on)', async () => {
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    make().start();
    await vi.advanceTimersByTimeAsync(SCREEN_CHECK_IN_SECONDS * 1_000 * 2);
    expect(hub.checkIns()).toHaveLength(3);
    spy.mockRestore();
  });

  it('pagehide also sends what is waiting, with keepalive', async () => {
    hub.status = 503;
    make().start();
    fireError(errorAt('waiting'));
    await vi.advanceTimersByTimeAsync(10);
    hub.status = 204;
    window.dispatchEvent(new Event('pagehide'));
    const last = hub.calls.filter((c) => c.path === CLIENT_ERRORS_PATH).at(-1);
    expect(last?.keepalive).toBe(true);
    expect(hub.reports().at(-1)?.message).toBe('Error: waiting');
  });

  it('a page restored from the back-forward cache checks in again', () => {
    make().start();
    const event = new Event('pageshow');
    Object.defineProperty(event, 'persisted', { value: true });
    window.dispatchEvent(event);
    expect(hub.checkIns()).toHaveLength(2);
  });
});

describe('stop()', () => {
  it('removes every listener and timer', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const docAdd = vi.spyOn(document, 'addEventListener');
    const docRemove = vi.spyOn(document, 'removeEventListener');
    const worker = fakeWorker();
    const r = make({ hubUrl: 'http://hub', createWorker: () => worker });
    r.start();
    fireError(errorAt('pending'));
    r.stop();
    const added = add.mock.calls.map((c) => [c[0], c[1]]);
    const removed = remove.mock.calls.map((c) => [c[0], c[1]]);
    expect(added.length).toBeGreaterThan(0);
    for (const pair of added) expect(removed).toContainEqual(pair);
    const docAdded = docAdd.mock.calls.map((c) => [c[0], c[1]]);
    for (const pair of docAdded)
      expect(docRemove.mock.calls.map((c) => [c[0], c[1]])).toContainEqual(pair);
    expect(worker.terminated).toBe(true);
    const calls = hub.calls.length;
    expect(vi.getTimerCount()).toBe(0);
    // Nobody listens any more; a stand-in keeps the test runner from calling it uncaught.
    const standIn = (e: Event) => {
      e.preventDefault();
    };
    window.addEventListener('error', standIn);
    fireError(errorAt('after stop'));
    window.removeEventListener('error', standIn);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hub.calls.length).toBe(calls);
    add.mockRestore();
    remove.mockRestore();
    docAdd.mockRestore();
    docRemove.mockRestore();
  });

  it('start twice installs once', () => {
    const r = make();
    r.start();
    r.start();
    expect(hub.checkIns()).toHaveLength(1);
  });
});

describe('with the freeze watchdog', () => {
  it('starts the worker with the hub and token, ticks every second, and queues an unsent FREEZE', async () => {
    const worker = fakeWorker();
    const r = make({
      hubUrl: 'http://hub',
      deviceToken: () => 'tok_1234567890',
      createWorker: () => worker,
    });
    r.start();
    expect(worker.posted[0]).toMatchObject({
      type: 'start',
      hubUrl: 'http://hub',
      token: 'tok_1234567890', // secret-scan: allow
      app: 'POS',
      screen: 'order',
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(worker.posted.filter((m) => m.type === 'tick')).toHaveLength(3);
    const freeze: ClientErrorReport = {
      app: 'POS',
      appVersion: '0.0.1+abc',
      kind: 'FREEZE',
      message: '',
      occurredAt: new Date().toISOString(),
      frozenMs: 15_000,
      count: 1,
    };
    worker.emit({ type: 'unsent', report: freeze });
    await vi.advanceTimersByTimeAsync(10);
    expect(hub.reports()).toEqual([freeze]);
  });

  it('works without the watchdog when no worker can be had or it throws', () => {
    make({ hubUrl: 'http://hub', createWorker: () => undefined }).start();
    make({
      hubUrl: 'http://hub',
      createWorker: () => {
        throw new Error('CSP refused');
      },
    }).start();
    expect(hub.checkIns()).toHaveLength(2);
  });
});

/** A fake Worker: records what the page posts and lets the test answer. */
function fakeWorker() {
  const listeners: Record<
    string,
    ((e: { data?: unknown; preventDefault?: () => void }) => void)[]
  > = {};
  const w = {
    posted: [] as { type: string; [k: string]: unknown }[],
    terminated: false,
    postMessage(m: { type: string }) {
      w.posted.push(m);
    },
    addEventListener(type: string, fn: (e: { data?: unknown }) => void) {
      (listeners[type] ??= []).push(fn);
    },
    terminate() {
      w.terminated = true;
    },
    emit(data: unknown) {
      for (const fn of listeners['message'] ?? []) fn({ data });
    },
    fail() {
      for (const fn of listeners['error'] ?? []) fn({ preventDefault: () => undefined });
    },
  };
  return w;
}
