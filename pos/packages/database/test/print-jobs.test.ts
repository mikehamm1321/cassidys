import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { PrintJobStore } from '../src/production/print-jobs';
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: print job tests skipped');
describe.skipIf(!base)('durable print job store', () => {
  let db: Db, store: PrintJobStore;
  const locationId = systemIdGen.next(),
    printerId = systemIdGen.next();
  const now = new Date('2026-11-07T19:00:00Z');
  const input = (key = 'job-1') => ({
    id: systemIdGen.next(),
    locationId,
    printerId,
    key,
    document: { version: 1, lines: [] },
    now,
  });
  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_print_jobs');
    db = createDb({ connectionString: url, max: 6 });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'print-test',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: locationId,
        name: 'Fake',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        queue_name: null,
        enabled: true,
      })
      .execute();
    store = new PrintJobStore(db);
  });
  beforeEach(async () => {
    await db.deleteFrom('print_jobs').execute();
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('deduplicates concurrent enqueue and refuses a changed payload for the same key', async () => {
    const a = input();
    const ids = await Promise.all([
      store.enqueue(a),
      store.enqueue({ ...a, id: systemIdGen.next() }),
    ]);
    expect(ids[0]).toBe(ids[1]);
    await expect(
      store.enqueue({ ...a, document: { version: 1, lines: ['different'] } }),
    ).rejects.toThrow(/different/);
    expect(await db.selectFrom('print_jobs').selectAll().execute()).toHaveLength(1);
  });
  it('lets only one worker own a printer at once', async () => {
    await store.enqueue(input('a'));
    await store.enqueue(input('b'));
    const claims = await Promise.all([
      store.claim(locationId, 'a', now, 60000),
      store.claim(locationId, 'b', now, 60000),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const job = claims.find(Boolean)!;
    expect(await store.settle(job, 'SENT', now)).toBe(true);
    expect(await store.settle(job, 'FAILED', now, 'late callback')).toBe(false);
    expect(await store.claim(locationId, 'c', now, 60000)).not.toBeNull();
  });
  it('holds a retry until due and preserves the original job ID', async () => {
    const id = await store.enqueue(input());
    const job = (await store.claim(locationId, 'a', now, 60000))!;
    const due = new Date(now.getTime() + 1000);
    await store.settle(job, 'QUEUED', now, 'ECONNREFUSED', due);
    expect(await store.claim(locationId, 'b', now, 60000)).toBeNull();
    const next = await store.claim(locationId, 'b', due, 60000);
    expect(next).toMatchObject({ id, attempts: 2 });
  });
  it('keeps later printer jobs behind an older retry', async () => {
    await store.enqueue(input('older'));
    const older = (await store.claim(locationId, 'a', now, 60000))!;
    await store.settle(older, 'QUEUED', now, 'OFFLINE', new Date(now.getTime() + 1000));
    await store.enqueue({ ...input('newer'), now: new Date(now.getTime() + 1) });
    expect(await store.claim(locationId, 'b', new Date(now.getTime() + 2), 60000)).toBeNull();
    expect(await store.claim(locationId, 'b', new Date(now.getTime() + 1000), 60000)).toMatchObject(
      { id: older.id },
    );
  });
  it('marks abandoned sends UNKNOWN and never silently reclaims them', async () => {
    const id = await store.enqueue(input());
    const job = (await store.claim(locationId, 'dead', now, 60000))!;
    expect(await store.claim(locationId, 'new', new Date(now.getTime() + 60001), 60000)).toBeNull();
    expect(await store.settle(job, 'SENT', now)).toBe(false);
    expect(
      await db
        .selectFrom('print_jobs')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'UNKNOWN' });
  });
  it('does not send to disabled printers or claim another location', async () => {
    await store.enqueue(input());
    expect(await store.claim(systemIdGen.next(), 'other', now, 60000)).toBeNull();
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printerId).execute();
    expect(await store.claim(locationId, 'a', now, 60000)).toBeNull();
    await db.updateTable('printers').set({ enabled: true }).where('id', '=', printerId).execute();
  });
});
