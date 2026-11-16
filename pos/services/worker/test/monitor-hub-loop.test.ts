import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HUB_LOOP_CRITICAL_MS,
  HUB_LOOP_STALL_MS,
  HUB_LOOP_WARN_MS,
  hubCheck,
  hubChecks,
  hubLoopCheck,
} from '../src/monitor/checks';
import { LogNotifier } from '../src/monitor/notify';
import { runMonitor } from '../src/monitor/run';

/**
 * Support S0 "hub hanging": the hub reports how late its own loop runs (eventLoopDelayMs in
 * GET /v1/health); the monitor turns it into `hub-loop`, from the same answer the `hub`
 * check reads.
 */
describe('hub-loop check', () => {
  const body = (p99: number, max = p99) => ({
    checks: { database: 'ok' },
    eventLoopDelayMs: { p50: 1, p99, max },
  });

  it('warns from a quarter second (p99), critical from a second', () => {
    expect(HUB_LOOP_WARN_MS).toBe(250);
    expect(HUB_LOOP_CRITICAL_MS).toBe(1000);
    expect(hubLoopCheck(body(249, 4000))).toEqual({
      id: 'hub-loop',
      severity: 'ok',
      summary: 'The hub is keeping up',
    });
    expect(hubLoopCheck(body(250))).toEqual({
      id: 'hub-loop',
      severity: 'warning',
      summary:
        'The hub is running slowly: it was held up for 0.3 seconds. Orders may feel slow at the counter.',
    });
    expect(hubLoopCheck(body(999, 1234)).severity).toBe('warning');
    expect(hubLoopCheck(body(999, 1234)).summary).toMatch(/held up for 1\.2 seconds/);
    expect(hubLoopCheck(body(1000, 2500))).toEqual({
      id: 'hub-loop',
      severity: 'critical',
      summary:
        'The hub is running slowly: it was held up for 2.5 seconds. Orders may feel slow at the counter. Restart the hub if it does not clear.',
    });
  });

  it('one long hold-up is told even when the rest of the minute was fine', () => {
    expect(HUB_LOOP_STALL_MS).toBe(5000);
    expect(hubLoopCheck(body(10, 4999)).severity).toBe('ok');
    expect(hubLoopCheck(body(10, 5000))).toEqual({
      id: 'hub-loop',
      severity: 'warning',
      summary:
        'The hub stopped answering for 5.0 seconds, then carried on. Orders may have paused at the counter.',
    });
  });

  it('an older hub without the number, or a damaged one, is not an alert', () => {
    for (const answer of [
      { checks: { database: 'ok' } },
      { eventLoopDelayMs: null },
      { eventLoopDelayMs: { p50: 1, p99: 'slow', max: 2 } },
      { eventLoopDelayMs: { p50: 1, p99: Number.NaN, max: 2 } },
      null,
      'not json',
    ])
      expect(hubLoopCheck(answer)).toEqual({
        id: 'hub-loop',
        severity: 'ok',
        summary: 'The hub does not report how late it runs (an older version)',
      });
  });
});

describe('hub and hub-loop from one health answer', () => {
  let hub: { server: Server; url: string };
  let requests = 0;
  let answer: Record<string, unknown> = {};
  let status = 200;
  const dir = mkdtempSync(join(tmpdir(), 'cassidys-hub-loop-'));

  beforeAll(async () => {
    const server = createServer((_req, res) => {
      requests++;
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    hub = { server, url: `http://127.0.0.1:${String(address.port)}` };
  });
  afterAll(async () => {
    await new Promise<void>((done) => {
      hub.server.close(() => {
        done();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('asks the hub once for both checks', async () => {
    answer = { checks: { database: 'ok' }, eventLoopDelayMs: { p50: 2, p99: 1500, max: 1800 } };
    requests = 0;
    const results = await hubChecks(hub.url);
    expect(requests).toBe(1);
    expect(results.map((r) => [r.id, r.severity])).toEqual([
      ['hub', 'ok'],
      ['hub-loop', 'critical'],
    ]);
    // hubCheck on its own still answers just the hub.
    expect(await hubCheck(hub.url)).toEqual(results[0]);
  });

  it('still reads the loop when the hub answers degraded (503)', async () => {
    status = 503;
    answer = { checks: { database: 'down' }, eventLoopDelayMs: { p50: 0, p99: 300, max: 300 } };
    try {
      const [main, loop] = await hubChecks(hub.url);
      expect(main?.severity).toBe('critical');
      expect(loop?.severity).toBe('warning');
    } finally {
      status = 200;
    }
  });

  it('a hub that does not answer gives no hub-loop result (its alert stays as it was)', async () => {
    const results = await hubChecks('http://127.0.0.1:1', { timeoutMs: 500 });
    expect(results.map((r) => r.id)).toEqual(['hub']);
    expect(results[0]?.severity).toBe('critical');
  });

  it('alerts through the usual rules and is kept in the monitor state', async () => {
    answer = { checks: { database: 'ok' }, eventLoopDelayMs: { p50: 2, p99: 400, max: 700 } };
    const stateFile = join(dir, 'monitor-state.json');
    const logFile = join(dir, 'alerts.jsonl');
    const run = (minute: number) =>
      runMonitor({
        collect: () => hubChecks(hub.url),
        notifiers: [new LogNotifier(logFile)],
        stateFile,
        now: new Date(Date.UTC(2026, 10, 16, 19, minute)),
      });
    expect((await run(0)).sent).toEqual([]);
    const second = await run(1);
    expect(second.sent.map((s) => [s.kind, s.checkId])).toEqual([['FIRING', 'hub-loop']]);
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      alerts: Record<string, { severity: string; summary: string }>;
    };
    expect(state.alerts['hub-loop']?.severity).toBe('warning');
    expect(state.alerts['hub-loop']?.summary).toMatch(
      /^The hub is running slowly: it was held up for 0\.7 seconds/,
    );
    answer = { checks: { database: 'ok' }, eventLoopDelayMs: { p50: 0, p99: 3, max: 20 } };
    expect((await run(2)).sent.map((s) => [s.kind, s.checkId])).toEqual([['RESOLVED', 'hub-loop']]);
  });
});
