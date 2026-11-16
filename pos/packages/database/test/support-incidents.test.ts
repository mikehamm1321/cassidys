import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { ClientErrorReport } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { StaffStore, newToken, tokenHash } from '../src/staff/index';
import {
  SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR,
  SUPPORT_OPEN_INCIDENTS_MAX,
  SUPPORT_OVERFLOW_FINGERPRINT,
  SUPPORT_OVERFLOW_TITLE,
  SupportIncidentStore,
} from '../src/support/index';

const base = testDatabaseBaseUrl();
const T0 = new Date('2026-11-16T18:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'price')",
  '    at lineTotal (http://192.168.1.10:4000/pos/assets/index-DYkf516u.js:1234:5678)',
  '    at OrderTotals (http://192.168.1.10:4000/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
].join('\n');

const crash = (extra: Partial<ClientErrorReport> = {}): ClientErrorReport => ({
  app: 'POS',
  appVersion: '0.0.1',
  kind: 'CRASH',
  message: "Cannot read properties of undefined (reading 'price')",
  stack: STACK,
  occurredAt: T0.toISOString(),
  count: 1,
  ...extra,
});

/** A different bug each time: letters, since the fingerprint ignores digits. */
const bug = (i: number) =>
  crash({
    kind: 'ERROR',
    message: `Bug ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}${String.fromCharCode(97 + Math.floor(i / 676))}`,
    stack: undefined,
  });

describe.skipIf(!base)('support incidents store (S0)', () => {
  let db: Db, store: SupportIncidentStore, staff: StaffStore;

  async function shop(devices = 2) {
    const location = systemIdGen.next();
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const list: { id: string; name: string }[] = [];
    for (let i = 0; i < devices; i++) {
      const id = systemIdGen.next();
      const name = `Terminal ${String(i + 1)}`;
      await staff.registerDevice({
        id,
        locationId: location,
        kind: 'TERMINAL',
        name,
        tokenHash: tokenHash(newToken()),
        now: T0,
      });
      list.push({ id, name });
    }
    return { location, devices: list };
  }

  const events = async (incidentId: string) =>
    (
      await db
        .selectFrom('support_incident_events')
        .select(['type', 'device_id', 'count', 'by'])
        .where('incident_id', '=', incidentId)
        .orderBy('seq')
        .execute()
    ).map((e) => e.type);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_support'),
      max: 20,
    });
    await resetAndMigrate(db);
    store = new SupportIncidentStore(db, systemIdGen);
    staff = new StaffStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('keeps one incident for one problem across devices and repeated reports', async () => {
    const { location, devices } = await shop(2);
    const [a, b] = devices as [{ id: string; name: string }, { id: string; name: string }];
    expect(await store.report(location, a, [crash(), crash({ count: 3 })], at(0))).toEqual({
      accepted: 2,
    });
    await store.report(location, a, [crash({ appVersion: '0.0.2' })], at(5));
    await store.report(location, b, [crash({ appVersion: '0.0.2' })], at(6));
    const list = await store.list(location, 'open');
    expect(list.incidents).toHaveLength(1);
    const [incident] = list.incidents;
    expect(incident).toMatchObject({
      count: 6,
      deviceCount: 2,
      status: 'OPEN',
      severity: 'critical',
      title: 'The order screen crashed',
      appVersion: '0.0.2',
      firstAt: at(0).toISOString(),
      lastAt: at(6).toISOString(),
    });
    expect(incident?.devices.map((d) => d.name).sort()).toEqual(['Terminal 1', 'Terminal 2']);
    expect(list.openCount).toBe(1);
    // OPENED by the first device, SEEN once for the second; A's repeats are only counted.
    expect(await events(incident?.id ?? '')).toEqual(['OPENED', 'SEEN']);
  });

  it('makes one incident with the summed count when terminals report at the same instant', async () => {
    const { location, devices } = await shop(4);
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        store.report(location, devices[i % 4]!, [crash({ count: i + 1 })], at(0)),
      ),
    );
    expect(results.every((r) => r.accepted === 1)).toBe(true);
    const rows = await db
      .selectFrom('support_incidents')
      .select(['id', 'count'])
      .where('location_id', '=', location)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe((16 * 17) / 2);
    const perDevice = await db
      .selectFrom('support_incident_devices')
      .select(['device_id', 'count'])
      .where('incident_id', '=', rows[0]!.id)
      .execute();
    expect(perDevice).toHaveLength(4);
    expect(perDevice.reduce((n, d) => n + d.count, 0)).toBe(136);
    expect((await events(rows[0]!.id)).filter((t) => t === 'OPENED')).toHaveLength(1);
  });

  it('reopens a resolved incident when it happens again; an acknowledged one stays acknowledged', async () => {
    const { location, devices } = await shop(1);
    const device = devices[0]!;
    await store.report(location, device, [crash()], at(0));
    const id = (await store.list(location, 'open')).incidents[0]!.id;
    const acked = await store.acknowledge(location, id, 'Manager Mo', 'looking', at(10));
    expect(acked).toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedBy: 'Manager Mo' });
    await store.report(location, device, [crash()], at(20));
    expect(await store.detail(location, id)).toMatchObject({ status: 'ACKNOWLEDGED', count: 2 });

    const resolved = await store.resolve(location, id, 'Owner Oz', 'reloaded', at(30));
    expect(resolved).toMatchObject({ status: 'RESOLVED', resolvedBy: 'Owner Oz' });
    // Idempotent: again changes nothing and writes no second event.
    await store.resolve(location, id, 'Owner Oz', undefined, at(31));
    await store.acknowledge(location, id, 'Manager Mo', undefined, at(32));
    expect((await store.list(location, 'open')).incidents).toEqual([]);

    await store.report(location, device, [crash()], at(40));
    const back = await store.detail(location, id);
    expect(back).toMatchObject({
      status: 'OPEN',
      count: 3,
      resolvedAt: null,
      resolvedBy: null,
      acknowledgedAt: null,
    });
    expect(back?.history.map((h) => h.type)).toEqual([
      'REOPENED',
      'RESOLVED',
      'ACKNOWLEDGED',
      'OPENED',
    ]);
    expect(back?.history.find((h) => h.type === 'RESOLVED')).toMatchObject({
      by: 'Owner Oz',
      note: 'reloaded',
    });
    expect(back?.history.find((h) => h.type === 'OPENED')).toMatchObject({
      by: 'Terminal 1',
      count: 1,
    });
  });

  it('only raises severity', async () => {
    const { location, devices } = await shop(1);
    // Three separate freezes (each began at another time).
    let began = 0;
    const freeze = (frozenMs: number) =>
      crash({
        app: 'KDS',
        kind: 'FREEZE',
        message: '',
        stack: undefined,
        frozenMs,
        occurredAt: at(began++).toISOString(),
      });
    await store.report(location, devices[0]!, [freeze(12_000)], at(0));
    const first = (await store.list(location, 'open')).incidents[0]!;
    expect(first).toMatchObject({
      severity: 'warning',
      title: 'The kitchen screen stopped responding for 12 seconds',
    });
    await store.report(location, devices[0]!, [freeze(45_000)], at(1));
    await store.report(location, devices[0]!, [freeze(5_000)], at(2));
    const after = await store.detail(location, first.id);
    expect(after).toMatchObject({ severity: 'critical', count: 3, frozenMs: 5_000 });
  });

  it('counts a freeze once: its start and end reports share the start time', async () => {
    const { location, devices } = await shop(2);
    const [a, b] = devices as [{ id: string; name: string }, { id: string; name: string }];
    const freeze = (began: Date, frozenMs: number) =>
      crash({
        app: 'KDS',
        kind: 'FREEZE',
        message: '',
        stack: undefined,
        frozenMs,
        occurredAt: began.toISOString(),
      });
    // Sent while still frozen, then on recovery with the full length.
    await store.report(location, a, [freeze(at(0), 10_000)], at(10));
    const id = (await store.list(location, 'open')).incidents[0]!.id;
    expect(await store.detail(location, id)).toMatchObject({ count: 1, severity: 'warning' });
    await store.report(location, a, [freeze(at(0), 42_000)], at(42));
    expect(await store.detail(location, id)).toMatchObject({
      count: 1,
      frozenMs: 42_000,
      severity: 'critical',
      title: 'The kitchen screen stopped responding for 42 seconds',
    });
    // An end report shorter than what was seen (out of order) never shortens it.
    await store.report(location, a, [freeze(at(0), 20_000)], at(43));
    expect(await store.detail(location, id)).toMatchObject({ count: 1, frozenMs: 42_000 });
    expect(await events(id)).toEqual(['OPENED']);
    // Another freeze later is a second occurrence; start and end in one batch count once.
    await store.report(location, a, [freeze(at(100), 10_000), freeze(at(100), 15_000)], at(115));
    expect(await store.detail(location, id)).toMatchObject({ count: 2, frozenMs: 15_000 });
    // The same start time on another device is that device's own freeze.
    await store.report(location, b, [freeze(at(100), 11_000)], at(111));
    const after = await store.detail(location, id);
    expect(after).toMatchObject({ count: 3, deviceCount: 2, severity: 'critical' });
  });

  it('writes at most one SEEN event per device per 10 minutes while counting everything', async () => {
    const { location, devices } = await shop(1);
    const device = devices[0]!;
    await store.report(location, device, [crash()], at(0));
    for (let s = 10; s < 600; s += 10) await store.report(location, device, [crash()], at(s));
    const id = (await store.list(location, 'open')).incidents[0]!.id;
    expect(await events(id)).toEqual(['OPENED']);
    await store.report(location, device, [crash({ count: 5 })], at(600));
    await store.report(location, device, [crash()], at(610));
    await store.report(location, device, [crash()], at(1200));
    expect(await events(id)).toEqual(['OPENED', 'SEEN', 'SEEN']);
    expect((await store.detail(location, id))?.count).toBe(1 + 59 + 5 + 1 + 1);
  });

  it('stores no planted personal data, yet keeps file names and line:column numbers', async () => {
    const { location, devices } = await shop(1);
    const planted = crash({
      message: 'Lookup failed for (831) 555-0188, dana.q@example.com, 42 Oak Street',
      stack: `${STACK}\n    at pay (http://hub/pos/assets/pay-Ab12Cd34.js:9:9) card 4111 1111 1111 1111`,
      componentStack: '\n    at OrderTotals (http://hub/pos/x.js?phone=8315550188:3:4)\n    at div',
    });
    await store.report(location, devices[0]!, [planted], at(0));
    const rows = JSON.stringify(
      await sql`SELECT i.*, e.* FROM support_incidents i JOIN support_incident_events e ON e.incident_id = i.id WHERE i.location_id = ${location}`.execute(
        db,
      ),
    );
    for (const secret of ['555-0188', '5550188', 'dana.q', 'example.com', '42 Oak', '4111 1111'])
      expect(rows, secret).not.toContain(secret);
    const id = (await store.list(location, 'open')).incidents[0]!.id;
    const detail = await store.detail(location, id);
    expect(detail?.stack).toContain('/pos/assets/index-DYkf516u.js:1234:5678');
    expect(detail?.stack).toContain('/pos/assets/OrderScreen-D4f5a1b2.js:88:12');
    expect(detail?.componentStack).toContain('    at OrderTotals (/pos/x.js:3:4)');
  });

  it('scopes every read and action to its location', async () => {
    const one = await shop(1);
    const two = await shop(1);
    await store.report(one.location, one.devices[0]!, [crash()], at(0));
    const id = (await store.list(one.location, 'open')).incidents[0]!.id;
    expect(await store.detail(two.location, id)).toBeUndefined();
    expect(await store.acknowledge(two.location, id, 'X', undefined, at(1))).toBeUndefined();
    expect(await store.resolve(two.location, id, 'X', undefined, at(1))).toBeUndefined();
    expect(await store.detail(one.location, systemIdGen.next())).toBeUndefined();
    expect((await store.detail(one.location, id))?.status).toBe('OPEN');
    expect((await store.list(two.location, 'all')).incidents).toEqual([]);
  });

  it('lists open and acknowledged first (critical, then newest), resolved last', async () => {
    const { location, devices } = await shop(1);
    const d = devices[0]!;
    await store.report(location, d, [bug(0)], at(0)); // warning, oldest
    await store.report(location, d, [bug(1)], at(1)); // warning, will be resolved
    await store.report(location, d, [crash()], at(2)); // critical
    await store.report(location, d, [bug(2)], at(3)); // warning, newest, acknowledged
    const all = await store.list(location, 'all');
    const byDetail = (detail: string) => all.incidents.find((i) => i.detail === detail)!.id;
    await store.resolve(location, byDetail('Bug baa'), 'M', undefined, at(4));
    await store.acknowledge(location, byDetail('Bug caa'), 'M', undefined, at(4));
    const sorted = await store.list(location, 'all');
    expect(sorted.incidents.map((i) => i.detail)).toEqual([
      "Cannot read properties of undefined (reading 'price')",
      'Bug caa',
      'Bug aaa',
      'Bug baa',
    ]);
    expect(sorted.openCount).toBe(2);
    expect((await store.list(location, 'open')).incidents).toHaveLength(3);
  });

  it('caps new incidents per device per hour; known problems are always counted', async () => {
    const { location, devices } = await shop(2);
    const [a, b] = devices as [{ id: string; name: string }, { id: string; name: string }];
    const reports = Array.from({ length: SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR + 5 }, (_, i) =>
      bug(i),
    );
    await store.report(location, a, reports.slice(0, 20), at(0));
    await store.report(location, a, reports.slice(20), at(60));
    const list = await store.list(location, 'all');
    expect(list.incidents).toHaveLength(SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR + 1);
    const overflow = list.incidents.find((i) => i.kind === 'OVERFLOW');
    expect(overflow).toMatchObject({
      title: SUPPORT_OVERFLOW_TITLE,
      severity: 'warning',
      count: 5,
      source: 'SCREEN',
      app: null,
    });
    expect(overflow?.detail).toContain('Terminal 1');
    expect(overflow?.detail).toContain('5 reports');
    expect(overflow?.detail).not.toContain('Bug');
    const detail = await store.detail(location, overflow!.id);
    expect(detail).toMatchObject({ stack: null, componentStack: null });
    // A known problem from the capped device is still counted on its own incident.
    await store.report(location, a, [bug(0)], at(120));
    expect(
      (await store.list(location, 'all')).incidents.find((i) => i.detail === 'Bug aaa')?.count,
    ).toBe(2);
    // Another device is not capped by the first; an hour later the first may open again.
    await store.report(location, b, [bug(100)], at(130));
    await store.report(location, a, [bug(101)], at(3_700));
    const after = await store.list(location, 'all');
    expect(after.incidents).toHaveLength(SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR + 3);
    const fp = await db
      .selectFrom('support_incidents')
      .select('fingerprint')
      .where('id', '=', overflow!.id)
      .executeTakeFirstOrThrow();
    expect(fp.fingerprint).toBe(SUPPORT_OVERFLOW_FINGERPRINT);
  });

  it('caps open incidents per location', async () => {
    const { location, devices } = await shop(1);
    await sql`
      INSERT INTO support_incidents (id, location_id, fingerprint, source, kind, severity, status,
        title, detail, first_at, last_at, count)
      SELECT gen_random_uuid(), ${location}, 'monitor:check-' || n, 'MONITOR', 'check-' || n,
        'warning', 'OPEN', 'A check failed', '', ${T0}, ${T0}, 1
      FROM generate_series(1, ${SUPPORT_OPEN_INCIDENTS_MAX}) AS n
    `.execute(db);
    // An error past the cap is set aside (a crash never is: support-review.test.ts).
    await store.report(location, devices[0]!, [bug(0)], at(0));
    const rows = await db
      .selectFrom('support_incidents')
      .select(['kind', 'count'])
      .where('location_id', '=', location)
      .where('source', '=', 'SCREEN')
      .execute();
    expect(rows).toEqual([{ kind: 'OVERFLOW', count: 1 }]);
    // One resolved: room again.
    await sql`UPDATE support_incidents SET status = 'RESOLVED', resolved_at = ${T0} WHERE location_id = ${location} AND fingerprint = 'monitor:check-1'`.execute(
      db,
    );
    await store.report(location, devices[0]!, [bug(0)], at(1));
    const list = await store.list(location, 'all');
    expect(list.incidents.find((i) => i.detail === 'Bug aaa')?.count).toBe(1);
    expect(list.truncated).toBe(true);
  });

  it('records check-ins and finds screens gone quiet, not those closed on purpose', async () => {
    const { location, devices } = await shop(3);
    const [a, b, c] = devices as [
      { id: string; name: string },
      { id: string; name: string },
      { id: string; name: string },
    ];
    await store.checkIn(location, a.id, 'POS', '0.0.1', false, at(0));
    await store.checkIn(location, b.id, 'KDS', '0.0.1', false, at(0));
    await store.checkIn(location, b.id, 'KDS', '0.0.1', true, at(10)); // closed for the night
    await store.checkIn(location, c.id, 'POS', '0.0.1', false, at(0));
    await staff.revokeDevice(c.id, at(5));
    expect(await store.quietScreens(location, at(100), 120)).toEqual([]);
    expect(await store.quietScreens(location, at(121), 120)).toEqual([
      {
        deviceId: a.id,
        name: 'Terminal 1',
        app: 'POS',
        appVersion: '0.0.1',
        lastAt: at(0).toISOString(),
      },
    ]);
    await store.checkIn(location, a.id, 'POS', '0.0.2', false, at(130));
    expect(await store.quietScreens(location, at(140), 120)).toEqual([]);
    // A closed screen that comes back is watched again.
    await store.checkIn(location, b.id, 'KDS', '0.0.1', false, at(150));
    expect((await store.quietScreens(location, at(400), 120)).map((q) => q.deviceId)).toEqual([
      a.id,
      b.id,
    ]);
  });

  it('opens, counts, resolves and reopens monitor incidents', async () => {
    const { location } = await shop(0);
    const first = await store.openFromMonitor(
      location,
      'outbox',
      'warning',
      'Print jobs are waiting',
      at(0),
    );
    expect(first).toMatchObject({ opened: true, reopened: false });
    const again = await store.openFromMonitor(
      location,
      'outbox',
      'critical',
      'Still waiting',
      at(60),
    );
    expect(again).toEqual({ id: first.id, opened: false, reopened: false });
    expect(await store.detail(location, first.id)).toMatchObject({
      source: 'MONITOR',
      kind: 'outbox',
      count: 2,
      severity: 'critical',
      title: 'Changes are waiting to be sent',
      detail: 'Still waiting',
      app: null,
    });
    expect(await store.resolveFromMonitor(location, 'outbox', at(120))).toBe(true);
    expect(await store.resolveFromMonitor(location, 'outbox', at(130))).toBe(false);
    expect(await store.resolveFromMonitor(location, 'disk', at(130))).toBe(false);
    expect(await store.detail(location, first.id)).toMatchObject({
      status: 'RESOLVED',
      resolvedBy: null,
    });
    const back = await store.openFromMonitor(
      location,
      'outbox',
      'warning',
      'Waiting again',
      at(200),
    );
    expect(back).toEqual({ id: first.id, opened: false, reopened: true });
    const detail = await store.detail(location, first.id);
    expect(detail?.history.map((h) => [h.type, h.by])).toEqual([
      ['REOPENED', 'monitor'],
      ['RESOLVED', 'monitor'],
      ['OPENED', 'monitor'],
    ]);
  });

  it('keeps the history append-only outside the retention prune', async () => {
    const { location, devices } = await shop(1);
    await store.report(location, devices[0]!, [crash()], at(0));
    const id = (await store.list(location, 'open')).incidents[0]!.id;
    await expect(
      sql`UPDATE support_incident_events SET note = 'x' WHERE incident_id = ${id}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`DELETE FROM support_incident_events WHERE incident_id = ${id}`.execute(db),
    ).rejects.toThrow(/not allowed/);
    await expect(sql`DELETE FROM support_incidents WHERE id = ${id}`.execute(db)).rejects.toThrow(
      /not allowed/,
    );
  });

  it('prunes resolved incidents older than the retention with their history', async () => {
    const { location, devices } = await shop(1);
    const d = devices[0]!;
    await store.report(location, d, [bug(0), bug(1), bug(2)], at(0));
    const ids = Object.fromEntries(
      (await store.list(location, 'all')).incidents.map((i) => [i.detail, i.id]),
    );
    const day = 86_400;
    await store.resolve(location, ids['Bug aaa']!, 'M', undefined, at(0)); // old
    await store.resolve(location, ids['Bug baa']!, 'M', undefined, at(80 * day)); // recent
    const now = at(91 * day);
    // Every location is swept (other tests' old resolved incidents go too).
    const swept = await store.pruneSupport(now, { resolvedOlderThanDays: 90 });
    expect(swept.incidents).toBeGreaterThanOrEqual(1);
    expect(await store.pruneSupport(now)).toEqual({ incidents: 0 });
    const left = (await store.list(location, 'all')).incidents.map((i) => i.detail).sort();
    expect(left).toEqual(['Bug baa', 'Bug caa']);
    const orphans = await db
      .selectFrom('support_incident_events')
      .select('id')
      .where('incident_id', '=', ids['Bug aaa']!)
      .execute();
    expect(orphans).toEqual([]);
    // The prune switch does not outlive its transaction.
    await expect(
      sql`DELETE FROM support_incident_events WHERE incident_id = ${ids['Bug baa']!}`.execute(db),
    ).rejects.toThrow(/not allowed/);
    await expect(store.pruneSupport(now, { resolvedOlderThanDays: 0 })).rejects.toThrow();
  });
});
