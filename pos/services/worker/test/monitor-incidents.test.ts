import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, SupportIncidentStore, type Db } from '@cassidys/database';
import { systemIdGen, type AlertNotification, type CheckResult } from '@cassidys/domain';
import {
  hubLocation,
  incidentSeverityFor,
  IncidentNotifier,
  locationIdOnce,
  type MonitorIncidentSink,
} from '../src/monitor/incidents';
import type { Notifier } from '../src/monitor/notify';
import { runMonitor } from '../src/monitor/run';
import { freshTestDatabase, insertLocation, testBaseUrl } from './helpers/test-database';

/**
 * Support S0: the monitor's alerts feed the back office's Support list (one incident per
 * check, opened when the alert fires and cleared when the check comes back).
 */
const AT = '2026-11-16T19:00:00.000Z';
const alert = (o: Partial<AlertNotification>): AlertNotification => ({
  kind: 'FIRING',
  checkId: 'outbox',
  severity: 'warning',
  summary: '3 updates waiting 4 minutes',
  since: AT,
  at: AT,
  ...o,
});

function recordingSink() {
  const calls: unknown[][] = [];
  const sink: MonitorIncidentSink = {
    openFromMonitor: (...args) => {
      calls.push(['open', ...args]);
      return Promise.resolve({ id: 'x', opened: true, reopened: false });
    },
    resolveFromMonitor: (...args) => {
      calls.push(['resolve', ...args]);
      return Promise.resolve(true);
    },
  };
  return { sink, calls };
}

describe('incident channel (rules)', () => {
  it('maps severities: critical and warning open, ok never does', () => {
    expect(incidentSeverityFor('critical')).toBe('critical');
    expect(incidentSeverityFor('warning')).toBe('warning');
    expect(incidentSeverityFor('ok')).toBeUndefined();
  });

  it('opens on FIRING, ESCALATED and REMINDER, resolves on RESOLVED, ignores TEST', async () => {
    const { sink, calls } = recordingSink();
    const notifier = new IncidentNotifier({ store: sink, locationId: () => Promise.resolve('L') });
    expect(notifier.name).toBe('incidents');
    await notifier.send(alert({ kind: 'FIRING' }));
    await notifier.send(alert({ kind: 'ESCALATED', severity: 'critical' }));
    await notifier.send(alert({ kind: 'REMINDER', severity: 'critical', checkId: 'kitchen:abc' }));
    await notifier.send(
      alert({ kind: 'RESOLVED', severity: 'ok', summary: 'Updates are flowing' }),
    );
    await notifier.send(alert({ kind: 'TEST', checkId: 'test', severity: 'ok' }));
    await notifier.send(alert({ kind: 'TEST', checkId: 'test', severity: 'critical' }));
    // A FIRING alert that says "ok" (never sent by the rules) opens nothing.
    await notifier.send(alert({ kind: 'FIRING', severity: 'ok' }));
    const at = new Date(AT);
    expect(calls).toEqual([
      ['open', 'L', 'outbox', 'warning', '3 updates waiting 4 minutes', at],
      ['open', 'L', 'outbox', 'critical', '3 updates waiting 4 minutes', at],
      ['open', 'L', 'kitchen:abc', 'critical', '3 updates waiting 4 minutes', at],
      ['resolve', 'L', 'outbox', at],
    ]);
  });

  it('fails at once, without calling the store, when this run found the database down', async () => {
    const { sink, calls } = recordingSink();
    let asked = 0;
    const notifier = new IncidentNotifier({
      store: sink,
      locationId: () => {
        asked += 1;
        return Promise.resolve('L');
      },
      databaseUp: () => false,
    });
    await expect(notifier.send(alert({}))).rejects.toThrow(/database does not answer/);
    await expect(notifier.send(alert({ kind: 'RESOLVED', severity: 'ok' }))).rejects.toThrow();
    // A test is still ignored, not failed.
    await notifier.send(alert({ kind: 'TEST', checkId: 'test', severity: 'ok' }));
    expect(calls).toEqual([]);
    expect(asked).toBe(0);
  });

  it('in a run: a failing Support list is a reported failure, the phone still gets the alert', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-incidents-'));
    try {
      const phone: AlertNotification[] = [];
      const notifiers: Notifier[] = [
        {
          name: 'ntfy',
          send: (a) => {
            phone.push(a);
            return Promise.resolve();
          },
        },
        new IncidentNotifier({
          store: recordingSink().sink,
          locationId: () => Promise.reject(new Error('boom')),
        }),
      ];
      const bad: CheckResult[] = [{ id: 'disk', severity: 'critical', summary: 'Disk full' }];
      const stateFile = join(dir, 'state.json');
      const run = (now: string) =>
        runMonitor({
          collect: () => Promise.resolve(bad),
          notifiers,
          stateFile,
          now: new Date(now),
        });
      await run('2026-11-16T19:00:00Z');
      const second = await run('2026-11-16T19:01:00Z');
      expect(second.sent.map((a) => a.kind)).toEqual(['FIRING']);
      expect(second.failures).toEqual([{ notifier: 'incidents', error: 'boom' }]);
      expect(phone.map((a) => a.kind)).toEqual(['FIRING']);
      // The phone got it: not sent again on the next run.
      expect((await run('2026-11-16T19:02:00Z')).sent).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('in a run: an alert only the Support list took is sent to the phone again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-incidents-'));
    try {
      const { sink, calls } = recordingSink();
      const notifiers: Notifier[] = [
        { name: 'ntfy', send: () => Promise.reject(new Error('no internet')) },
        new IncidentNotifier({ store: sink, locationId: () => Promise.resolve('L') }),
      ];
      const stateFile = join(dir, 'state.json');
      const run = (now: string) =>
        runMonitor({
          collect: () =>
            Promise.resolve([{ id: 'disk', severity: 'warning', summary: 'Disk low' }]),
          notifiers,
          stateFile,
          now: new Date(now),
        });
      await run('2026-11-16T19:00:00Z');
      expect((await run('2026-11-16T19:01:00Z')).sent.map((a) => a.kind)).toEqual(['FIRING']);
      expect((await run('2026-11-16T19:02:00Z')).sent.map((a) => a.kind)).toEqual(['FIRING']);
      expect(calls.filter((c) => c[0] === 'open')).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!testBaseUrl)('incident channel against the hub database', () => {
  let db: Db, store: SupportIncidentStore;
  const loc = systemIdGen.next();
  const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

  beforeAll(async () => {
    ({ db } = await freshTestDatabase('cassidys_test_worker_incidents'));
    await insertLocation(db, { id: loc, slug: 'monitor_shop', timeZone: 'America/New_York' });
    store = new SupportIncidentStore(db, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('finds the location by LOCATION_ID’s slug, once', async () => {
    expect(await hubLocation(db, 'monitor_shop')).toEqual({
      id: loc,
      name: 'Test shop',
      timeZone: 'America/New_York',
    });
    expect(await hubLocation(db, 'nowhere')).toBeUndefined();
    await expect(locationIdOnce(db, 'nowhere')()).rejects.toThrow(
      /no location with slug "nowhere"/,
    );
    const id = locationIdOnce(db, 'monitor_shop');
    expect(await id()).toBe(loc);
    expect(await id()).toBe(loc);
  });

  it('opens one incident per check, clears it when the check is back, and REMINDER reopens a hand-resolved one', async () => {
    const notifier = new IncidentNotifier({
      store,
      locationId: locationIdOnce(db, 'monitor_shop'),
    });
    const list = async () => (await store.list(loc, 'all')).incidents;
    await notifier.send(
      alert({ checkId: 'disk', severity: 'warning', summary: 'Disk low', at: at(0) }),
    );
    await notifier.send(
      alert({
        kind: 'ESCALATED',
        checkId: 'disk',
        severity: 'critical',
        summary: 'Disk full',
        at: at(1),
      }),
    );
    let incidents = await list();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      source: 'MONITOR',
      kind: 'disk',
      severity: 'critical',
      status: 'OPEN',
      title: 'Disk full',
    });
    const id = incidents[0]?.id ?? '';
    // Resolved by hand while the check still fails: the next reminder brings it back.
    await store.resolve(loc, id, 'Sam', undefined, new Date(at(2)));
    await notifier.send(
      alert({
        kind: 'REMINDER',
        checkId: 'disk',
        severity: 'critical',
        summary: 'Disk full',
        at: at(62),
      }),
    );
    expect((await store.detail(loc, id))?.status).toBe('OPEN');
    await notifier.send(
      alert({
        kind: 'RESOLVED',
        checkId: 'disk',
        severity: 'ok',
        summary: 'Disk fine',
        at: at(70),
      }),
    );
    const resolved = await store.detail(loc, id);
    expect(resolved).toMatchObject({ status: 'RESOLVED', resolvedBy: null });
    expect(resolved?.history.map((h) => h.type)).toEqual([
      'RESOLVED',
      'REOPENED',
      'RESOLVED',
      'OPENED',
    ]);
    // A test alert never makes an incident.
    await notifier.send(alert({ kind: 'TEST', checkId: 'test', severity: 'ok', at: at(80) }));
    incidents = await list();
    expect(incidents.map((i) => i.kind)).toEqual(['disk']);
  });

  it('a check already firing before the Support list existed is opened by its REMINDER', async () => {
    const notifier = new IncidentNotifier({
      store,
      locationId: locationIdOnce(db, 'monitor_shop'),
    });
    await notifier.send(
      alert({
        kind: 'REMINDER',
        checkId: `kitchen:${loc}`,
        severity: 'critical',
        summary: 'Printer off',
        at: at(0),
      }),
    );
    const open = (await store.list(loc, 'open')).incidents;
    expect(open.map((i) => i.kind)).toEqual([`kitchen:${loc}`]);
  });

  it('with the database unreachable the channel fails and the run goes on', async () => {
    const dead = createDb({ connectionString: 'postgres://nobody:x@127.0.0.1:1/none', max: 1 });
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-incidents-'));
    try {
      const phone: string[] = [];
      const notifiers: Notifier[] = [
        new IncidentNotifier({
          store: new SupportIncidentStore(dead, systemIdGen),
          locationId: locationIdOnce(dead, 'monitor_shop'),
        }),
        {
          name: 'ntfy',
          send: (a) => {
            phone.push(a.kind);
            return Promise.resolve();
          },
        },
      ];
      const stateFile = join(dir, 'state.json');
      const run = (now: string) =>
        runMonitor({
          collect: () =>
            Promise.resolve([{ id: 'hub', severity: 'critical', summary: 'Hub down' }]),
          notifiers,
          stateFile,
          now: new Date(now),
        });
      await run('2026-11-16T19:00:00Z');
      const second = await run('2026-11-16T19:01:00Z');
      expect(second.failures.map((f) => f.notifier)).toEqual(['incidents']);
      expect(phone).toEqual(['FIRING']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await dead.destroy();
    }
  });
});
