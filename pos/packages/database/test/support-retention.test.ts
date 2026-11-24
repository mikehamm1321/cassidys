import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { privacySweep } from '../src/customers/privacy';
import { SUPPORT_RESOLVED_RETENTION_DAYS, SupportIncidentStore } from '../src/support/index';

/**
 * Support S0: the daily retention sweep (privacySweep, started by the hub once a day) removes
 * support incidents resolved more than 90 days ago, and keeps younger ones and open ones of
 * any age.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('support incident retention in the daily sweep', () => {
  let db: Db, store: SupportIncidentStore;
  const loc = systemIdGen.next();
  const now = new Date('2026-11-16T12:00:00.000Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_support_retention'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: loc,
        name: 'Retention shop',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    store = new SupportIncidentStore(db, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('removes a resolved incident older than 90 days, keeps a younger one and an old open one', async () => {
    expect(SUPPORT_RESOLVED_RETENTION_DAYS).toBe(90);
    const old = await store.openFromMonitor(loc, 'disk', 'warning', 'Disk low', daysAgo(200));
    await store.resolveFromMonitor(loc, 'disk', daysAgo(91));
    const young = await store.openFromMonitor(loc, 'outbox', 'warning', 'Late', daysAgo(200));
    await store.resolveFromMonitor(loc, 'outbox', daysAgo(89));
    const open = await store.openFromMonitor(loc, 'pins', 'warning', 'PINs', daysAgo(400));

    const result = await privacySweep(db, { now, callerRetentionDays: 30 });
    expect(result.supportIncidentsDeleted).toBe(1);
    expect(await store.detail(loc, old.id)).toBeUndefined();
    expect((await store.detail(loc, young.id))?.status).toBe('RESOLVED');
    expect((await store.detail(loc, open.id))?.status).toBe('OPEN');
    // Its history went with it.
    const events = await db
      .selectFrom('support_incident_events')
      .select('id')
      .where('incident_id', '=', old.id)
      .execute();
    expect(events).toHaveLength(0);
    // Running again removes nothing more.
    expect((await privacySweep(db, { now, callerRetentionDays: 30 })).supportIncidentsDeleted).toBe(
      0,
    );
  });
});
