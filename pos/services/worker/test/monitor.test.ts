import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckResult } from '@cassidys/domain';
import {
  backupCheck,
  diskCheck,
  drillCheck,
  drillCheckFromLog,
  hubCheck,
  RETENTION_STATUS_FILE,
} from '../src/monitor/checks';
import { LogNotifier, newNtfyTopicUrl, NtfyNotifier } from '../src/monitor/notify';
import { runMonitor, sendTestAlert } from '../src/monitor/run';

/**
 * M10-T07 "alert test fires": the monitor, a fake hub and a fake phone service (ntfy) on
 * this machine. Nothing leaves the PC.
 */
interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{
  server: Server;
  url: string;
}> {
  const server = createServer(handler);
  await new Promise<void>((done) => {
    server.listen(0, '127.0.0.1', () => {
      done();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { server, url: `http://127.0.0.1:${String(address.port)}` };
}
const close = (server: Server) =>
  new Promise<void>((done) => {
    server.close(() => {
      done();
    });
  });

describe('hub monitor (M10-T07)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassidys-monitor-'));
  const stateFile = join(dir, 'state.json');
  const logFile = join(dir, 'alerts.jsonl');
  const phone: Received[] = [];
  let phoneUp = true;
  let ntfy: { server: Server; url: string };
  let hub: { server: Server; url: string };
  let hubDatabase = 'ok';

  beforeAll(async () => {
    ntfy = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (!phoneUp) {
          res.statusCode = 503;
          res.end();
          return;
        }
        phone.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.end('{}');
      });
    });
    hub = await listen((req, res) => {
      res.setHeader('content-type', 'application/json');
      // Wave 24: a hub whose database is down answers 503 `degraded`.
      if (hubDatabase !== 'ok') res.statusCode = 503;
      res.end(
        JSON.stringify({
          status: hubDatabase === 'ok' ? 'ok' : 'degraded',
          checks: { database: hubDatabase },
        }),
      );
    });
  });
  afterAll(async () => {
    await close(ntfy.server);
    await close(hub.server);
    rmSync(dir, { recursive: true, force: true });
  });

  const notifiers = () => [new LogNotifier(logFile), new NtfyNotifier(`${ntfy.url}/cassidys-test`)];
  let minute = 0;
  const tick = (collect: () => Promise<CheckResult[]>) =>
    runMonitor({
      collect,
      notifiers: notifiers(),
      stateFile,
      now: new Date(Date.UTC(2026, 10, 9, 19, minute++)),
    });

  it('tells the phone when the hub stops answering (on the second run), and when it is back', async () => {
    const down = 'http://127.0.0.1:1'; // nothing listens there
    expect((await tick(async () => [await hubCheck(down, { timeoutMs: 1000 })])).sent).toEqual([]);
    expect(phone).toHaveLength(0);
    const second = await tick(async () => [await hubCheck(down, { timeoutMs: 1000 })]);
    expect(second.sent.map((s) => s.kind)).toEqual(['FIRING']);
    expect(phone).toHaveLength(1);
    expect(phone[0]?.headers['title']).toBe("Cassidy's POS: Problem");
    expect(phone[0]?.headers['priority']).toBe('urgent');
    expect(phone[0]?.body).toMatch(/^The hub does not answer: terminals cannot send orders/);

    await tick(async () => [await hubCheck(hub.url)]);
    expect(phone).toHaveLength(2);
    expect(phone[1]?.headers['title']).toBe("Cassidy's POS: Fixed");
    expect(phone[1]?.body).toBe('The hub is answering');

    const logged = readFileSync(logFile, 'utf8').trim().split('\n');
    expect(logged.map((l) => (JSON.parse(l) as { kind: string }).kind)).toEqual([
      'FIRING',
      'RESOLVED',
    ]);
  });

  // Suggested by the local model (reworked): the hub accepts the connection but is frozen.
  it('treats a hub that accepts but never answers as down, within the time limit', async () => {
    const frozen = await listen(() => {
      // never answers
    });
    try {
      const started = Date.now();
      const result = await hubCheck(frozen.url, { timeoutMs: 300 });
      expect(result.severity).toBe('critical');
      expect(result.summary).toMatch(/^The hub does not answer/);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      frozen.server.closeAllConnections();
      await close(frozen.server);
    }
  });

  it('says when the hub runs but cannot reach its database', async () => {
    hubDatabase = 'down';
    try {
      const result = await hubCheck(hub.url);
      expect(result.severity).toBe('critical');
      expect(result.summary).toMatch(/cannot reach its database/);
    } finally {
      hubDatabase = 'ok';
    }
  });

  it('sends an alert the phone missed again on the next run (no internet at the time)', async () => {
    phone.length = 0;
    const bad = (): Promise<CheckResult[]> =>
      Promise.resolve([{ id: 'disk', severity: 'critical', summary: 'Disk nearly full' }]);
    phoneUp = false;
    await tick(bad);
    const missed = await tick(bad);
    expect(missed.sent.map((s) => s.kind)).toEqual(['FIRING']);
    expect(missed.failures).toEqual([{ notifier: 'ntfy', error: 'ntfy answered 503' }]);
    phoneUp = true;
    const retried = await tick(bad);
    expect(retried.sent.map((s) => s.kind)).toEqual(['FIRING']);
    expect(phone.map((p) => p.body)).toEqual(['Disk nearly full']);
    expect((await tick(bad)).sent).toEqual([]); // told once, not every minute
    await tick(() =>
      Promise.resolve([{ id: 'disk', severity: 'ok', summary: 'Disk space is fine' } as const]),
    );
  });

  // Q-48: an outside service expects a ping every minute and texts the owner when they stop
  // (the hub PC lost power, or the monitor itself stopped).
  it('pings the heartbeat every run, and reports a ping that failed without stopping', async () => {
    let pings = 0;
    let beat = true;
    const ok = (): Promise<CheckResult[]> =>
      Promise.resolve([{ id: 'hub', severity: 'ok', summary: 'The hub is answering' } as const]);
    const heartbeat = () => {
      pings += 1;
      return beat ? Promise.resolve() : Promise.reject(new Error('offline'));
    };
    const first = await runMonitor({
      collect: ok,
      notifiers: notifiers(),
      stateFile,
      now: new Date(),
      heartbeat,
    });
    expect(first.failures).toEqual([]);
    beat = false;
    const second = await runMonitor({
      collect: ok,
      notifiers: notifiers(),
      stateFile,
      now: new Date(),
      heartbeat,
    });
    expect(second.failures).toEqual([{ notifier: 'heartbeat', error: 'offline' }]);
    expect(pings).toBe(2);
  });

  it('makes a long random private topic for the phone', () => {
    const a = newNtfyTopicUrl();
    expect(a).toMatch(/^https:\/\/ntfy\.sh\/cassidys-[0-9a-f]{32}$/);
    expect(newNtfyTopicUrl()).not.toBe(a);
  });

  it('a test alert reaches every channel', async () => {
    phone.length = 0;
    expect(await sendTestAlert(notifiers(), new Date())).toEqual([]);
    expect(phone[0]?.headers['title']).toBe("Cassidy's POS: Test alert");
    expect(phone[0]?.body).toMatch(/hub alerts reach this phone/);
  });

  it('watches free disk space: warning under 10% or 5 GB, critical under 5% or 2 GB', () => {
    const gib = 1024 ** 3;
    const disk = (freeGib: number, totalGib: number) => () => ({
      bsize: 4096,
      blocks: (totalGib * gib) / 4096,
      bavail: (freeGib * gib) / 4096,
    });
    expect(diskCheck(['C:\\'], disk(100, 256)).severity).toBe('ok');
    expect(diskCheck(['C:\\'], disk(20, 256)).severity).toBe('warning'); // 7.8%
    expect(diskCheck(['C:\\'], disk(4, 40)).severity).toBe('warning'); // 10% but under 5 GB
    // Several drives (suggested by the local model): the worst one is reported, by name.
    const drives = (path: string) =>
      path === 'C:\\' ? disk(20, 256)() : path === 'D:\\' ? disk(10, 256)() : disk(100, 256)();
    for (const order of [
      ['C:\\', 'D:\\', 'E:\\'],
      ['D:\\', 'C:\\', 'E:\\'],
      ['E:\\', 'C:\\', 'D:\\'],
    ]) {
      const worst = diskCheck(order, drives);
      expect(worst.severity).toBe('critical');
      expect(worst.summary).toMatch(/ on D:\\/);
    }
    expect(diskCheck(['E:\\', 'C:\\'], drives).summary).toMatch(/ on C:\\/); // warning
    const low = diskCheck(['C:\\'], disk(10, 256));
    expect(low.severity).toBe('critical'); // 3.9%
    expect(low.summary).toMatch(/^Only 10\.0 GB \(4%\) free on C:\\/);
    expect(
      diskCheck(['C:\\'], () => {
        throw new Error('no such drive');
      }).severity,
    ).toBe('warning');
  });

  it('says when backups have stopped, ignoring a dump still being written', () => {
    const backups = mkdtempSync(join(tmpdir(), 'cassidys-monitor-backups-'));
    try {
      const now = new Date();
      expect(backupCheck(backups, 'cassidys', now)).toMatchObject({
        severity: 'critical',
        summary: 'There is no backup of the hub database',
      });
      const dump = (name: string, minutesOld: number, finished: boolean) => {
        const file = join(backups, name);
        writeFileSync(file, 'PGDMP');
        if (finished) writeFileSync(`${file}.sha256`, 'x');
        const at = new Date(now.getTime() - minutesOld * 60_000);
        utimesSync(file, at, at);
      };
      dump('cassidys_old.dump', 25, true);
      dump('cassidys_new.dump', 0, false); // no checksum yet: not finished
      const stale = backupCheck(backups, 'cassidys', now);
      expect(stale.severity).toBe('critical');
      expect(stale.summary).toMatch(/^The newest backup is 25 minutes old: backups have stopped/);
      dump('cassidys_fresh.dump', 4, true);
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('ok');
      expect(backupCheck(join(backups, 'missing'), 'cassidys', now).severity).toBe('critical');
    } finally {
      rmSync(backups, { recursive: true, force: true });
    }
  });

  // Follow-up to A8-04: clean-up held because of the clock is only printed by the backup run;
  // unnoticed, old backups are deleted 48 hours later. The monitor says so while it lasts.
  it('warns while backup clean-up is on hold because of the clock', () => {
    const backups = mkdtempSync(join(tmpdir(), 'cassidys-monitor-backups-'));
    try {
      const now = new Date();
      const file = join(backups, 'cassidys_fresh.dump');
      writeFileSync(file, 'PGDMP');
      writeFileSync(`${file}.sha256`, 'x');
      const status = (value: object | string) => {
        writeFileSync(
          join(backups, RETENTION_STATUS_FILE),
          typeof value === 'string' ? value : JSON.stringify(value),
        );
      };
      const why = 'backups jumped 960 hours; old backups are deleted from 2026-12-31T12:00:00.000Z';
      const held = {
        held: true,
        kind: 'clock',
        why,
        since: now.toISOString(),
        checkedAt: now.toISOString(),
      };
      status(held);
      expect(backupCheck(backups, 'cassidys', now)).toEqual({
        id: 'backups',
        severity: 'warning',
        summary: `Backup clean-up is on hold: the clock looks wrong (${why}). Check the PC's date and time.`,
      });
      // Not a clock hold, released, left over from long ago, or damaged: nothing to say.
      status({ ...held, kind: 'stopped' });
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('ok');
      status({ held: false, checkedAt: now.toISOString() });
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('ok');
      status({ ...held, checkedAt: new Date(now.getTime() - 25 * 3_600_000).toISOString() });
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('ok');
      status('{"held":tr');
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('ok');
      // Backups stopping is worse than a hold, and is what is said.
      status(held);
      const old = new Date(now.getTime() - 30 * 60_000);
      utimesSync(file, old, old);
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('critical');
    } finally {
      rmSync(backups, { recursive: true, force: true });
    }
  });

  // A8-10: the clock was set back, so the newest backup is dated in the future.
  it('says the clock moved when the newest backup is over 5 minutes in the future', () => {
    const backups = mkdtempSync(join(tmpdir(), 'cassidys-monitor-backups-'));
    try {
      const now = new Date();
      const file = join(backups, 'cassidys_future.dump');
      writeFileSync(file, 'PGDMP');
      writeFileSync(`${file}.sha256`, 'x');
      const set = (minutesAhead: number) => {
        const at = new Date(now.getTime() + minutesAhead * 60_000);
        utimesSync(file, at, at);
      };
      set(90);
      const moved = backupCheck(backups, 'cassidys', now);
      expect(moved.severity).toBe('warning');
      expect(moved.summary).toMatch(/90 minutes in the future: the clock moved/);
      set(4); // within 5 minutes: a clock a little out is not an alarm
      expect(backupCheck(backups, 'cassidys', now).severity).toBe('ok');
    } finally {
      rmSync(backups, { recursive: true, force: true });
    }
  });

  // The hub answers 503 "degraded" when its database is down: that is the database alert,
  // not "the hub does not answer".
  it('reads a 503 health answer as the database being down', async () => {
    const degraded = await listen((_req, res) => {
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'degraded', checks: { database: 'down' } }));
    });
    const broken = await listen((_req, res) => {
      res.statusCode = 503;
      res.end('Service Unavailable');
    });
    try {
      expect((await hubCheck(degraded.url)).summary).toMatch(/cannot reach its database/);
      expect((await hubCheck(broken.url)).summary).toMatch(/^The hub does not answer/);
    } finally {
      await close(degraded.server);
      await close(broken.server);
    }
  });
});

describe('restore drill check', () => {
  const now = new Date('2026-11-15T12:00:00Z');
  const line = (at: string, pass: boolean, problems: string[] = []) =>
    JSON.stringify({ at, backup: 'cassidys_x.dump', elapsedMs: 4000, pass, problems });

  it('is fine when the last drill passed within 8 days', () => {
    const log = [line('2026-11-13T03:30:05Z', false, ['x']), line('2026-11-14T03:30:04Z', true)];
    expect(drillCheckFromLog(log.join('\n'), now)).toEqual({
      id: 'restore-drill',
      severity: 'ok',
      summary: 'The last restore drill passed',
    });
  });

  it('warns when the last drill failed, with what went wrong', () => {
    const log = [
      line('2026-11-13T03:30:05Z', true),
      line('2026-11-14T03:30:04Z', false, ['the dump does not match its checksum']),
    ].join('\n');
    const r = drillCheckFromLog(`${log}\n`, now);
    expect(r.severity).toBe('warning');
    expect(r.summary).toMatch(
      /^The restore drill failed on 2026-11-14 \(the dump does not match its checksum\): a backup may not restore/,
    );
  });

  it('warns when no drill has passed in 8 days, or none has run', () => {
    const old = [line('2026-11-07T03:30:00Z', true)].join('\n'); // 8 days 8.5 hours ago
    expect(drillCheckFromLog(old, now)).toMatchObject({ severity: 'warning' });
    expect(drillCheckFromLog(old, now).summary).toMatch(
      /No restore drill has passed in 8 days \(last pass 2026-11-07\)/,
    );
    const recent = [line('2026-11-07T13:00:00Z', true)].join('\n'); // just under 8 days
    expect(drillCheckFromLog(recent, now).severity).toBe('ok');
    expect(drillCheckFromLog('', now).summary).toMatch(/No restore drill has run yet/);
  });

  it('skips damaged lines, and a missing log counts as no drill', () => {
    const log = ['{not json', line('2026-11-14T03:30:00Z', true), '{"pass":"yes"}', ''].join('\n');
    expect(drillCheckFromLog(log, now).severity).toBe('ok');
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-drill-'));
    try {
      expect(drillCheck(join(dir, 'drill-log.jsonl'), now).summary).toMatch(
        /No restore drill has run yet/,
      );
      writeFileSync(join(dir, 'drill-log.jsonl'), `${line('2026-11-15T03:30:00Z', true)}\n`);
      expect(drillCheck(join(dir, 'drill-log.jsonl'), now).severity).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
