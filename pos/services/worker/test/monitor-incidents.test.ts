import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, SupportIncidentStore, type Db } from '@cassidys/database';
import {
  systemIdGen,
  type AlertNotification,
  type AlertState,
  type CheckResult,
} from '@cassidys/domain';
import {
  hubLocation,
  incidentSeverityFor,
  IncidentNotifier,
  locationIdOnce,
  reconcileMonitorIncidents,
  type MonitorIncidentLedger,
  type MonitorIncidentSink,
} from '../src/monitor/incidents';
import type { Notifier } from '../src/monitor/notify';
import { RECONCILE_NOTIFIER, runMonitor } from '../src/monitor/run';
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
      // The list shows a short title by check; the monitor's sentence is the detail.
      title: "The hub's disk is nearly full",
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

type SupportIncident = Awaited<ReturnType<MonitorIncidentLedger['list']>>['incidents'][number];

/** An incident as the Support list shows it (for the fake ledger). */
function listed(o: Partial<SupportIncident>): SupportIncident {
  return {
    id: systemIdGen.next(),
    source: 'MONITOR',
    kind: 'disk',
    severity: 'warning',
    status: 'OPEN',
    title: 'Disk low',
    detail: 'Disk low',
    app: null,
    appVersion: null,
    screen: null,
    firstAt: AT,
    lastAt: AT,
    count: 1,
    devices: [],
    deviceCount: 0,
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    ...o,
  };
}

function fakeLedger(incidents: SupportIncident[], truncated = false) {
  const calls: unknown[][] = [];
  const store: MonitorIncidentLedger = {
    list: () => Promise.resolve({ incidents, openCount: incidents.length, truncated }),
    openFromMonitor: (...args) => {
      calls.push(['open', ...args]);
      return Promise.resolve({ id: 'x', opened: true, reopened: false });
    },
    resolveFromMonitor: (...args) => {
      calls.push(['resolve', ...args]);
      return Promise.resolve(true);
    },
  };
  return { store, calls };
}

const told = (o: Partial<AlertState['alerts'][string]> = {}): AlertState['alerts'][string] => ({
  severity: 'warning',
  since: AT,
  notifiedAt: AT,
  summary: 'Disk low',
  runs: 5,
  ...o,
});

describe('reconcile: the Support list agrees with the monitor state (rules)', () => {
  const now = new Date('2026-11-16T20:00:00.000Z');
  const L = () => Promise.resolve('L');

  it('never touches a SCREEN incident, even one whose kind looks like a check', async () => {
    const { store, calls } = fakeLedger([
      listed({ source: 'SCREEN', kind: 'disk', status: 'OPEN' }),
      listed({ source: 'SCREEN', kind: 'outbox', status: 'ACKNOWLEDGED' }),
    ]);
    const outcome = await reconcileMonitorIncidents({
      store,
      locationId: L,
      state: { alerts: { disk: told() } },
      results: [
        { id: 'disk', severity: 'warning', summary: 'Disk low' },
        { id: 'outbox', severity: 'ok', summary: 'Updates are flowing' },
      ],
      now,
    });
    // `disk` has no MONITOR incident: one is opened; the screen's `outbox` stays as it is.
    expect(calls).toEqual([['open', 'L', 'disk', 'warning', 'Disk low', now]]);
    expect(outcome).toEqual({ opened: ['disk'], resolved: [], errors: [] });
  });

  it('opens nothing for a check not yet told to the owner, and leaves one a person resolved', async () => {
    const { store, calls } = fakeLedger([
      listed({
        kind: 'pins',
        status: 'RESOLVED',
        resolvedAt: '2026-11-16T19:30:00.000Z',
        resolvedBy: 'Sam',
      }),
      // Resolved by a person BEFORE this problem began: a new problem, opened again.
      listed({
        kind: 'backups',
        status: 'RESOLVED',
        resolvedAt: '2026-11-16T18:00:00.000Z',
        resolvedBy: 'Sam',
      }),
      // Resolved by the monitor while the check still alerts (a RESOLVED then a missed FIRING).
      listed({
        kind: 'hub',
        status: 'RESOLVED',
        resolvedAt: '2026-11-16T19:30:00.000Z',
        resolvedBy: null,
      }),
    ]);
    const results: CheckResult[] = ['disk', 'pins', 'backups', 'hub'].map((id) => ({
      id,
      severity: 'critical',
      summary: `${id} bad`,
    }));
    await reconcileMonitorIncidents({
      store,
      locationId: L,
      state: {
        alerts: {
          disk: { severity: 'warning', since: AT, summary: 'Disk low', runs: 1 }, // not told yet
          pins: told({ severity: 'critical', summary: 'pins bad' }),
          backups: told({ severity: 'critical', summary: 'backups bad' }),
          hub: told({ severity: 'critical', summary: 'hub bad' }),
        },
      },
      results,
      now,
    });
    expect(calls).toEqual([
      ['open', 'L', 'backups', 'critical', 'backups bad', now],
      ['open', 'L', 'hub', 'critical', 'hub bad', now],
    ]);
  });

  it('resolves only checks that ran and are not alerting; one that did not run keeps its incident', async () => {
    const { store, calls } = fakeLedger([
      listed({ kind: 'outbox' }), // ran, ok
      listed({ kind: 'pins', status: 'ACKNOWLEDGED' }), // ran, bad once, not in the state yet
      listed({ kind: 'database-queries' }), // did not run (its read failed), still in the state
      listed({ kind: 'kitchen:abc' }), // did not run (database down), not in the state
      listed({ kind: 'disk' }), // ran, alerting
    ]);
    await reconcileMonitorIncidents({
      store,
      locationId: L,
      state: { alerts: { 'database-queries': told(), disk: told() } },
      results: [
        { id: 'outbox', severity: 'ok', summary: 'fine' },
        { id: 'pins', severity: 'warning', summary: 'guessing?' },
        { id: 'disk', severity: 'warning', summary: 'Disk low' },
      ],
      now,
    });
    expect(calls).toEqual([
      ['resolve', 'L', 'outbox', now],
      ['resolve', 'L', 'pins', now],
    ]);
  });

  it('a list cut at its limit opens nothing (it would count an open one twice), and says so', async () => {
    const { store, calls } = fakeLedger([], true);
    const outcome = await reconcileMonitorIncidents({
      store,
      locationId: L,
      state: { alerts: { disk: told() } },
      results: [{ id: 'disk', severity: 'warning', summary: 'Disk low' }],
      now,
    });
    expect(calls).toEqual([]);
    expect(outcome.errors).toEqual([
      'the Support list is too long to check; disk was not added to it this run',
    ]);
  });

  it('never throws: a failing list or store call is an error sentence', async () => {
    const failing: MonitorIncidentLedger = {
      list: () => Promise.reject(new Error('connection refused')),
      openFromMonitor: () => Promise.reject(new Error('x')),
      resolveFromMonitor: () => Promise.reject(new Error('x')),
    };
    const args = {
      locationId: L,
      state: { alerts: { disk: told() } },
      results: [{ id: 'disk', severity: 'warning' as const, summary: 'Disk low' }],
      now,
    };
    expect(await reconcileMonitorIncidents({ store: failing, ...args })).toEqual({
      opened: [],
      resolved: [],
      errors: ['the Support list could not be read: connection refused'],
    });
    const { store } = fakeLedger([listed({ kind: 'outbox' })]);
    const half: MonitorIncidentLedger = {
      ...store,
      openFromMonitor: () => Promise.reject(new Error('timeout')),
      resolveFromMonitor: () => Promise.reject(new Error('timeout')),
    };
    const outcome = await reconcileMonitorIncidents({
      store: half,
      ...args,
      results: [...args.results, { id: 'outbox', severity: 'ok', summary: 'fine' }],
    });
    expect(outcome.errors).toEqual([
      'disk could not be added to the Support list: timeout',
      'outbox could not be cleared in the Support list: timeout',
    ]);
  });

  it('in a run: its errors and its throws are reported like a failing channel, and the run goes on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-reconcile-'));
    try {
      const stateFile = join(dir, 'state.json');
      const base = {
        collect: () => Promise.resolve<CheckResult[]>([]),
        notifiers: [],
        stateFile,
        now: new Date(AT),
      };
      const errors = await runMonitor({
        ...base,
        reconcile: () => Promise.resolve({ errors: ['the Support list could not be read: x'] }),
      });
      expect(errors.failures).toEqual([
        { notifier: RECONCILE_NOTIFIER, error: 'the Support list could not be read: x' },
      ]);
      let beat = 0;
      const thrown = await runMonitor({
        ...base,
        reconcile: () => Promise.reject(new Error('boom')),
        heartbeat: () => {
          beat += 1;
          return Promise.resolve();
        },
      });
      expect(thrown.failures).toEqual([{ notifier: RECONCILE_NOTIFIER, error: 'boom' }]);
      expect(beat).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!testBaseUrl)('reconcile against the hub database', () => {
  let db: Db, store: SupportIncidentStore;
  let dir: string;

  beforeAll(async () => {
    ({ db } = await freshTestDatabase('cassidys_test_worker_reconcile'));
    store = new SupportIncidentStore(db, systemIdGen);
    dir = mkdtempSync(join(tmpdir(), 'cassidys-reconcile-db-'));
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await db.destroy();
  });

  /** A shop of its own per test, a state file, and a run like monitor-main's. */
  async function shop(state?: AlertState) {
    const loc = systemIdGen.next();
    const slug = `shop_${loc.replace(/-/g, '').slice(0, 12)}`;
    await insertLocation(db, { id: loc, slug });
    const stateFile = join(dir, `${slug}.json`);
    if (state !== undefined) writeFileSync(stateFile, JSON.stringify(state));
    const phone: AlertNotification[] = [];
    const locationId = locationIdOnce(db, slug);
    let databaseUp = true;
    const notifiers: Notifier[] = [
      {
        name: 'ntfy',
        send: (a) => {
          phone.push(a);
          return Promise.resolve();
        },
      },
      new IncidentNotifier({ store, locationId, databaseUp: () => databaseUp }),
    ];
    const run = (now: string, results: CheckResult[]) =>
      runMonitor({
        collect: () => Promise.resolve(results),
        notifiers,
        stateFile,
        now: new Date(now),
        reconcile: async (s, r) =>
          databaseUp
            ? reconcileMonitorIncidents({
                store,
                locationId,
                state: s,
                results: r,
                now: new Date(now),
              })
            : { errors: [] },
      });
    const incidents = async () =>
      (await store.list(loc, 'all')).incidents.map((i) => ({
        kind: i.kind,
        source: i.source,
        status: i.status,
        severity: i.severity,
        title: i.title,
        count: i.count,
        resolvedBy: i.resolvedBy,
      }));
    return {
      loc,
      run,
      phone,
      incidents,
      setDatabaseUp: (up: boolean) => {
        databaseUp = up;
      },
    };
  }

  it('a warning already firing when this code was deployed appears in the list, with no alert sent', async () => {
    const s = await shop({ alerts: { disk: told({ summary: 'Disk low (8% free)' }) } });
    const disk: CheckResult = { id: 'disk', severity: 'warning', summary: 'Disk low (8% free)' };
    const first = await s.run('2026-11-16T20:00:00Z', [disk]);
    expect(first.sent).toEqual([]);
    expect(first.failures).toEqual([]);
    expect(s.phone).toEqual([]);
    expect(await s.incidents()).toEqual([
      {
        kind: 'disk',
        source: 'MONITOR',
        status: 'OPEN',
        severity: 'warning',
        title: "The hub's disk is nearly full",
        count: 1,
        resolvedBy: null,
      },
    ]);
  });

  it('an alert that fired while the database was down is opened once the database is back', async () => {
    const s = await shop();
    const hub: CheckResult = {
      id: 'hub',
      severity: 'critical',
      summary: 'The hub does not answer',
    };
    s.setDatabaseUp(false);
    await s.run('2026-11-16T20:00:00Z', [hub]);
    const fired = await s.run('2026-11-16T20:01:00Z', [hub]);
    expect(fired.sent.map((a) => a.kind)).toEqual(['FIRING']);
    expect(fired.failures.map((f) => f.notifier)).toEqual(['incidents']);
    expect(await s.incidents()).toEqual([]);
    s.setDatabaseUp(true);
    const back = await s.run('2026-11-16T20:02:00Z', [hub]);
    expect(back.sent).toEqual([]);
    expect(await s.incidents()).toMatchObject([
      { kind: 'hub', status: 'OPEN', severity: 'critical', title: 'The hub is not answering' },
    ]);
    expect(s.phone.map((a) => a.kind)).toEqual(['FIRING']);
  });

  it('an incident whose RESOLVED was missed is resolved by the monitor', async () => {
    const s = await shop();
    await store.openFromMonitor(s.loc, 'outbox', 'warning', 'Updates waiting', new Date(AT));
    // The state no longer has `outbox` (its RESOLVED went out while the list was not reachable).
    const run = await s.run('2026-11-16T20:00:00Z', [
      { id: 'outbox', severity: 'ok', summary: 'Updates are flowing' },
    ]);
    expect(run.sent).toEqual([]);
    expect(await s.incidents()).toMatchObject([
      { kind: 'outbox', status: 'RESOLVED', resolvedBy: null },
    ]);
  });

  it('a check that did not run keeps its incident open; only a later ok run clears it', async () => {
    const s = await shop({ alerts: { 'database-queries': told({ summary: 'A request waits' }) } });
    await store.openFromMonitor(
      s.loc,
      'database-queries',
      'warning',
      'A request waits',
      new Date(AT),
    );
    await store.openFromMonitor(s.loc, 'backups', 'critical', 'No backup', new Date(AT));
    // This run read nothing of either (pg_stat_activity unreadable; no backups folder here).
    await s.run('2026-11-16T20:00:00Z', [{ id: 'disk', severity: 'ok', summary: 'fine' }]);
    expect((await s.incidents()).map((i) => [i.kind, i.status])).toEqual([
      ['backups', 'OPEN'],
      ['database-queries', 'OPEN'],
    ]);
    await s.run('2026-11-16T20:01:00Z', [
      { id: 'database-queries', severity: 'ok', summary: 'No database request is stuck' },
    ]);
    expect((await s.incidents()).map((i) => [i.kind, i.status])).toEqual([
      ['backups', 'OPEN'],
      ['database-queries', 'RESOLVED'],
    ]);
  });

  it('is idempotent over three runs: one opening, nothing counted again, no alert', async () => {
    const s = await shop({ alerts: { disk: told(), pins: told() } });
    const results: CheckResult[] = [
      { id: 'disk', severity: 'warning', summary: 'Disk low' },
      { id: 'pins', severity: 'warning', summary: 'Disk low' },
      { id: 'outbox', severity: 'ok', summary: 'fine' },
    ];
    await store.openFromMonitor(s.loc, 'outbox', 'warning', 'Updates waiting', new Date(AT));
    const runs = [];
    for (const minute of ['00', '01', '02'])
      runs.push(await s.run(`2026-11-16T20:${minute}:00Z`, results));
    expect(runs.flatMap((r) => r.sent)).toEqual([]);
    expect(runs.flatMap((r) => r.failures)).toEqual([]);
    const after = await s.incidents();
    expect(after.map((i) => [i.kind, i.status, i.count]).sort()).toEqual([
      ['disk', 'OPEN', 1],
      ['outbox', 'RESOLVED', 1],
      ['pins', 'OPEN', 1],
    ]);
    const list = (await store.list(s.loc, 'all')).incidents;
    for (const incident of list) {
      const history = (await store.detail(s.loc, incident.id))?.history.map((h) => h.type);
      expect(history).toEqual(incident.kind === 'outbox' ? ['RESOLVED', 'OPENED'] : ['OPENED']);
    }
  });
});
