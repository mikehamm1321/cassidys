import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { afterRestore, createDb, OutboxQueue, resetAndMigrate, type Db } from '../src';

/**
 * M10-T05e (BLUEPRINT §15.4 "DB restore then reconciliation"): a restored backup is some
 * minutes old. Orders taken after it have numbers on printed tickets the database no
 * longer knows; sign-ins, approvals and queued work are back as they were. The after-restore
 * step makes sure nothing from before the restore is handed out, honoured or done twice.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: after-restore tests skipped');

describe.skipIf(!base)('after a database restore', () => {
  let db: Db;
  const shop = systemIdGen.next(),
    quiet = systemIdGen.next(),
    device = systemIdGen.next(),
    employee = systemIdGen.next(),
    printer = systemIdGen.next();
  // Restored at 7:00 PM Pacific on Monday 9 Nov; the backup is from 6:56 PM.
  const now = new Date('2026-11-10T03:00:00Z');
  const backupTakenAt = new Date('2026-11-10T02:56:00Z');
  const run = (over: Partial<Parameters<typeof afterRestore>[1]> = {}) =>
    afterRestore(db, { now, backupTakenAt, idGen: systemIdGen, ...over });
  const counter = async (location: string, date: string) =>
    (
      await db
        .selectFrom('order_counters')
        .select('last_number')
        .where('location_id', '=', location)
        .where('business_date', '=', date)
        .executeTakeFirst()
    )?.last_number;
  const session = (revokeReason: string | null) => ({
    id: systemIdGen.next(),
    location_id: shop,
    employee_id: employee,
    device_id: device,
    token_hash: systemIdGen.next(),
    created_at: backupTakenAt,
    last_seen_at: backupTakenAt,
    expires_at: new Date(now.getTime() + 3_600_000),
    idle_timeout_seconds: 120,
    revoked_at: revokeReason === null ? null : backupTakenAt,
    revoke_reason: revokeReason,
  });
  const approval = (consumedAt: Date | null) => ({
    id: systemIdGen.next(),
    location_id: shop,
    approved_by_employee_id: employee,
    requested_by_session_id: null,
    device_id: device,
    permission: 'ORDER_CANCEL',
    reason: 'approved before the backup',
    created_at: backupTakenAt,
    expires_at: new Date(now.getTime() + 60_000),
    consumed_at: consumedAt,
    challenge: null,
  });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_after_restore'),
    });
  });
  // Each test starts from its own freshly "restored" database.
  beforeEach(async () => {
    await resetAndMigrate(db); // audit_logs is append-only: start from an empty schema
    for (const [id, slug] of [
      [shop, 'restore_shop'],
      [quiet, 'restore_quiet'],
    ] as const)
      await db
        .insertInto('locations')
        .values({
          id,
          slug,
          name: slug,
          timezone: 'America/Los_Angeles',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    await db
      .insertInto('devices')
      .values({ id: device, location_id: shop, kind: 'TERMINAL', name: 'Front', token_hash: 'x' })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: employee,
        location_id: shop,
        display_name: 'Sam',
        role_id: 'CASHIER',
        pin_hash: 'x',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('moves order numbers past any the lost minutes could have printed and records it', async () => {
    await db
      .insertInto('order_counters')
      .values([
        { location_id: shop, business_date: '2026-11-08', last_number: 140 }, // yesterday
        { location_id: shop, business_date: '2026-11-09', last_number: 41 }, // today, in the backup
        { location_id: shop, business_date: '0001-01-01', last_number: 900 }, // continuous (Q-15)
      ])
      .execute();
    const result = await run({ gap: 100 });

    // Tickets #42 and up may be on the line already: the next order today is #142.
    expect(result.gap).toBe(100);
    expect(await counter(shop, '2026-11-09')).toBe(141);
    expect(await counter(shop, '0001-01-01')).toBe(1000);
    expect(await counter(shop, '2026-11-08')).toBe(140); // a closed day is left alone
    // A shop with no order yet today in the backup may still have taken some since.
    expect(await counter(quiet, '2026-11-09')).toBe(100);
    expect(result.locations).toEqual(
      expect.arrayContaining([
        { locationId: shop, businessDate: '2026-11-09' },
        { locationId: quiet, businessDate: '2026-11-09' },
      ]),
    );
    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'DATABASE_RESTORED')
      .execute();
    expect(audit.map((a) => a.location_id).sort()).toEqual([shop, quiet].sort());
    expect(audit[0]?.details).toMatchObject({
      backupTakenAt: backupTakenAt.toISOString(),
      numberGap: 100,
    });
  });

  it('jumps further the older the backup is (5 numbers a minute lost)', async () => {
    const result = await run({ backupTakenAt: new Date(now.getTime() - 60 * 60_000) });
    expect(result.gap).toBe(300);
    expect(await counter(quiet, '2026-11-09')).toBe(300);
  });

  it('ends sign-ins and lapses approvals and pairing codes, leaving finished ones as they were', async () => {
    const live = session(null),
      ended = session('LOGOUT');
    await db.insertInto('staff_sessions').values([live, ended]).execute();
    const open = approval(null),
      used = approval(backupTakenAt);
    await db.insertInto('manager_overrides').values([open, used]).execute();
    await db
      .insertInto('device_pairing_codes')
      .values({
        id: systemIdGen.next(),
        location_id: shop,
        code_hash: 'pairing',
        created_by_employee_id: null,
        created_at: backupTakenAt,
        expires_at: new Date(now.getTime() + 300_000),
        used_at: null,
        used_by_device_id: null,
      })
      .execute();

    const result = await run();
    expect(result.sessionsEnded).toBe(1);
    const sessions = await db.selectFrom('staff_sessions').selectAll().execute();
    expect(sessions.find((s) => s.id === live.id)?.revoke_reason).toBe('DATABASE_RESTORED');
    expect(sessions.find((s) => s.id === ended.id)).toMatchObject({
      revoke_reason: 'LOGOUT',
      revoked_at: backupTakenAt,
    });
    const approvals = await db.selectFrom('manager_overrides').selectAll().execute();
    // An approval used after the backup looks unused again: it lapses.
    expect(approvals.find((a) => a.id === open.id)?.expires_at.getTime()).toBe(now.getTime());
    expect(approvals.find((a) => a.id === used.id)?.expires_at).toEqual(used.expires_at);
    const codes = await db.selectFrom('device_pairing_codes').select('expires_at').execute();
    expect(codes[0]?.expires_at.getTime()).toBe(now.getTime());
  });

  it('asks for a check before reprinting what may have printed, and holds due kitchen sends', async () => {
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: shop,
        name: 'Kitchen',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    const job = (status: 'QUEUED' | 'SENDING' | 'SENT') => ({
      id: systemIdGen.next(),
      location_id: shop,
      printer_id: printer,
      ticket_id: null,
      job_key: systemIdGen.next(),
      document: JSON.stringify({
        version: 1,
        columns: 48,
        lines: [],
        feedLines: 4,
        cut: 'partial',
      }),
      status,
    });
    const queued = job('QUEUED'),
      sending = job('SENDING'),
      sent = job('SENT');
    await db.insertInto('print_jobs').values([queued, sending, sent]).execute();
    const due = systemIdGen.next(),
      later = systemIdGen.next();
    for (const [id, availableAt] of [
      [due, new Date(now.getTime() - 120_000)], // due at 6:58: may have fired already
      [later, new Date(now.getTime() + 30 * 60_000)], // due at 7:30: not yet
    ] as const)
      await OutboxQueue.enqueue(db, {
        id,
        locationId: shop,
        topic: `schedule.${shop}`,
        eventType: 'order.fire_due',
        payload: { orderId: id },
        availableAt,
      });
    await db
      .insertInto('hub_leases')
      .values({ name: 'outbox', holder: 'dead-process', expires_at: now, taken_at: backupTakenAt })
      .execute();

    const result = await run();
    expect(result).toMatchObject({ printJobsToCheck: 2, scheduledSendsHeld: 1 });
    const statuses = Object.fromEntries(
      (await db.selectFrom('print_jobs').select(['id', 'status']).execute()).map((j) => [
        j.id,
        j.status,
      ]),
    );
    expect(statuses).toEqual({
      [queued.id]: 'UNKNOWN',
      [sending.id]: 'UNKNOWN',
      [sent.id]: 'SENT',
    });
    const events = await db.selectFrom('outbox_events').select(['id', 'dead_at']).execute();
    expect(events.find((e) => e.id === due)?.dead_at?.getTime()).toBe(now.getTime());
    expect(events.find((e) => e.id === later)?.dead_at).toBeNull();
    expect(await db.selectFrom('hub_leases').selectAll().execute()).toEqual([]);
  });

  it('refuses a gap that would not separate the numbers, or a backup from the future', async () => {
    for (const gap of [0, -5, 2.5, 100_001]) await expect(run({ gap })).rejects.toThrow(/gap/);
    await expect(run({ backupTakenAt: new Date(now.getTime() + 60_000) })).rejects.toThrow(
      /backup/,
    );
  });

  it('a backup from before the cutoff moves that business day too', async () => {
    // Backup at 3:50 AM Tuesday (still Monday's business day); restored at 4:30 AM Tuesday.
    await db
      .insertInto('order_counters')
      .values([
        { location_id: shop, business_date: '2026-11-09', last_number: 180 },
        { location_id: shop, business_date: '2026-11-10', last_number: 3 },
      ])
      .execute();
    await run({
      now: new Date('2026-11-10T12:30:00Z'),
      backupTakenAt: new Date('2026-11-10T11:50:00Z'),
      gap: 50,
    });
    expect(await counter(shop, '2026-11-09')).toBe(380); // 40 minutes lost: 200 at 5 a minute
    expect(await counter(shop, '2026-11-10')).toBe(203);
  });

  it('a backup from yesterday with no counter for today still starts today past the gap', async () => {
    await db
      .insertInto('order_counters')
      .values({ location_id: shop, business_date: '2026-11-08', last_number: 95 })
      .execute();
    await run({ backupTakenAt: new Date('2026-11-09T05:00:00Z') }); // Sunday 9 PM
    const gap = Math.ceil(((now.getTime() - Date.parse('2026-11-09T05:00:00Z')) / 60_000) * 5);
    expect(await counter(shop, '2026-11-09')).toBe(gap);
    expect(await counter(shop, '2026-11-08')).toBe(95 + gap);
  });
});
