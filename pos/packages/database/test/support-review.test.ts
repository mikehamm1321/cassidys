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
  SupportIncidentStore,
} from '../src/support/index';

/** Review of S0 (2026-11-16), store findings 6, 7 and 8, each reproduced before the fix. */
const base = testDatabaseBaseUrl();
const T0 = new Date('2026-11-16T18:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const frames = (extra: string) =>
  [
    '    at lineTotal (/pos/assets/index-DYkf516u.js:1234:5678)',
    '    at OrderTotals (/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
    '    at renderWithHooks (/pos/assets/vendor-Cq8xZ0pL.js:4012:22)',
    '    at updateFunctionComponent (/pos/assets/vendor-Cq8xZ0pL.js:5120:20)',
    '    at beginWork (/pos/assets/vendor-Cq8xZ0pL.js:6001:3)',
    extra,
  ].join('\n');
const report = (extra: Partial<ClientErrorReport> = {}): ClientErrorReport => ({
  app: 'POS',
  appVersion: '0.0.1',
  kind: 'CRASH',
  message: "Cannot read properties of undefined (reading 'price')",
  stack: frames('    at performUnitOfWork (/pos/assets/vendor-Cq8xZ0pL.js:7001:3)'),
  occurredAt: T0.toISOString(),
  count: 1,
  ...extra,
});
const letters = (i: number) =>
  `${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}`;

describe.skipIf(!base)('support store after review (S0h)', () => {
  let db: Db, store: SupportIncidentStore, staff: StaffStore;

  async function shop(devices: number) {
    const location = systemIdGen.next();
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const list: { id: string; name: string }[] = [];
    for (let i = 0; i < devices; i++) {
      const id = systemIdGen.next();
      await staff.registerDevice({
        id,
        locationId: location,
        kind: 'TERMINAL',
        name: `Terminal ${String(i + 1)}`,
        tokenHash: tokenHash(newToken()),
        now: T0,
      });
      list.push({ id, name: `Terminal ${String(i + 1)}` });
    }
    return { location, devices: list };
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_support_review'),
      max: 20,
    });
    await resetAndMigrate(db);
    store = new SupportIncidentStore(db, systemIdGen);
    staff = new StaffStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('never sets a crash aside: past the per-device cap', async () => {
    const { location, devices } = await shop(1);
    const d = devices[0]!;
    const errors = Array.from({ length: SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR }, (_, i) =>
      report({ kind: 'ERROR', message: `Bug ${letters(i)}`, stack: undefined }),
    );
    await store.report(location, d, errors, at(0));
    await store.report(
      location,
      d,
      [report(), report({ kind: 'ERROR', message: 'Bug zzz', stack: undefined })],
      at(10),
    );
    const list = await store.list(location, 'all');
    expect(list.incidents.find((i) => i.kind === 'CRASH')).toMatchObject({ count: 1 });
    expect(list.incidents.find((i) => i.kind === 'OVERFLOW')).toMatchObject({ count: 1 });
    expect(list.incidents.some((i) => i.detail === 'Bug zzz')).toBe(false);
  });

  it('never sets a crash aside: past the per-location cap', async () => {
    const { location, devices } = await shop(1);
    await sql`
      INSERT INTO support_incidents (id, location_id, fingerprint, source, kind, severity, status,
        title, detail, first_at, last_at, count)
      SELECT gen_random_uuid(), ${location}, 'monitor:check-' || n, 'MONITOR', 'check-' || n,
        'warning', 'OPEN', 'A check failed', '', ${T0}, ${T0}, 1
      FROM generate_series(1, ${SUPPORT_OPEN_INCIDENTS_MAX}) AS n
    `.execute(db);
    await store.report(
      location,
      devices[0]!,
      [
        report(),
        report({ kind: 'FREEZE', message: '', stack: undefined, frozenMs: 12_000 }),
        report({ kind: 'REJECTION', message: 'Bug rej', stack: undefined }),
      ],
      at(0),
    );
    const kinds = (
      await db
        .selectFrom('support_incidents')
        .select('kind')
        .where('location_id', '=', location)
        .where('source', '=', 'SCREEN')
        .execute()
    )
      .map((r) => r.kind)
      .sort();
    expect(kinds).toEqual(['CRASH', 'OVERFLOW']);
  });

  it('keeps the text of the report that opened the incident, reopened or not', async () => {
    const { location, devices } = await shop(1);
    const d = devices[0]!;
    await store.report(location, d, [report({ message: 'Cannot load order 12' })], at(0));
    const id = (await store.list(location, 'open')).incidents[0]!.id;
    const first = await store.detail(location, id);
    // Same problem (same top frames, numbers aside), different trailing text and frames.
    const later = report({
      message: 'Cannot load order 99',
      stack: frames('    at somethingPlanted (/pos/assets/planted-Zz99Yy88.js:1:1)'),
      appVersion: '0.0.2',
      screen: 'menu',
    });
    await store.report(location, d, [later], at(10));
    const after = await store.detail(location, id);
    expect(after).toMatchObject({
      count: 2,
      detail: 'Cannot load order 12',
      stack: first?.stack,
      componentStack: null,
      appVersion: '0.0.2',
      screen: 'menu',
    });
    await store.resolve(location, id, 'Manager', undefined, at(20));
    await store.report(location, d, [later], at(30));
    const reopened = await store.detail(location, id);
    expect(reopened).toMatchObject({ status: 'OPEN', detail: 'Cannot load order 12' });
    expect(reopened?.stack).not.toContain('Planted');
    // Only the texts: the ids and times beside them are random and may hold any digits.
    const listed = (await store.list(location, 'all')).incidents;
    for (const incident of listed)
      expect(`${incident.title} ${incident.detail}`).not.toContain('99');
  });

  it('titles a monitor incident by its check and keeps the sentence as the detail', async () => {
    const { location } = await shop(0);
    const sentence =
      'Only 17.4 GB (7%) free on C:: the hub stops when the disk is full. Free some space or call support.';
    const disk = await store.openFromMonitor(location, 'disk', 'warning', sentence, at(0));
    expect(await store.detail(location, disk.id)).toMatchObject({
      title: "The hub's disk is nearly full",
      detail: sentence,
    });
    const kitchen = await store.openFromMonitor(
      location,
      `kitchen:${location}`,
      'critical',
      'The kitchen printer is out of paper.',
      at(0),
    );
    expect((await store.detail(location, kitchen.id))?.title).toBe(
      'A kitchen printer needs attention',
    );
    // An incident already open keeps the title it was opened with.
    await sql`UPDATE support_incidents SET title = 'An old long sentence' WHERE id = ${disk.id}`.execute(
      db,
    );
    await store.openFromMonitor(location, 'disk', 'warning', 'Only 10 GB free', at(60));
    expect(await store.detail(location, disk.id)).toMatchObject({
      title: 'An old long sentence',
      detail: 'Only 10 GB free',
      count: 2,
    });
  });

  it("counts a device's first-ever freeze once when its start and end arrive together", async () => {
    const { location, devices } = await shop(6);
    const freeze = (frozenMs: number) =>
      report({ app: 'KDS', kind: 'FREEZE', message: '', stack: undefined, frozenMs });
    // Each device's start and end reports, all at once, on separate connections.
    await Promise.all(
      devices.flatMap((d) => [
        store.report(location, d, [freeze(10_000)], at(10)),
        store.report(location, d, [freeze(35_000)], at(35)),
      ]),
    );
    const [incident] = (await store.list(location, 'all')).incidents;
    expect(incident).toMatchObject({ count: 6, deviceCount: 6, severity: 'critical' });
    const perDevice = await db
      .selectFrom('support_incident_devices')
      .select(['count', 'last_freeze_ms'])
      .where('incident_id', '=', incident!.id)
      .execute();
    expect(perDevice.map((r) => [r.count, r.last_freeze_ms])).toEqual(
      Array.from({ length: 6 }, () => [1, 35_000]),
    );
  });
});
