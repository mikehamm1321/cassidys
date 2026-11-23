import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auditActionLabel, type AuditLogPage } from '@cassidys/contracts';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Q-93 (owner, 2026-11-23): anyone at a terminal may remove a "payment taken, not recorded"
 * reminder after being asked; the hub writes down who, when and which order, so a removed
 * reminder can be traced. Before, the removal never left the terminal.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('a removed payment reminder is written in the activity log (Q-93)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-24T03:10:00Z');
  const location = systemIdGen.next();
  const orderId = systemIdGen.next();
  const removal = (over: Record<string, unknown> = {}) => ({
    orderId,
    method: 'CASH',
    amountCents: 932,
    takenAt: '2026-11-24T02:42:00.000Z',
    takenBy: 'Dana',
    removedAt: '2026-11-24T03:05:00.000Z',
    removedBy: 'Cashier',
    removedByEmployeeId: null,
    ...over,
  });
  const tell = (headers: Record<string, string>, payload: object, key = systemIdGen.next()) =>
    app.inject({
      method: 'POST',
      url: '/v1/payment-reminders/removed',
      headers: { ...headers, 'idempotency-key': key },
      payload,
    });
  const entries = () =>
    db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'device_id', 'target_type', 'target_id', 'details'])
      .where('location_id', '=', location)
      .where('action', '=', 'PAYMENT_REMINDER_REMOVED')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_reminders'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'reminders_api',
        name: 'Reminders',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'reminders_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs someone signed in, and a whole, well-formed report', async () => {
    const unsigned = await app.inject({
      method: 'POST',
      url: '/v1/payment-reminders/removed',
      headers: { 'idempotency-key': systemIdGen.next() },
      payload: removal(),
    });
    expect(unsigned.statusCode).toBe(401);
    expect(
      (await tell(staff.cashier.headers, removal({ orderId: 'not-an-order' }))).statusCode,
    ).toBe(400);
    expect((await tell(staff.cashier.headers, removal({ paid: true }))).statusCode).toBe(400);
    const noKey = await app.inject({
      method: 'POST',
      url: '/v1/payment-reminders/removed',
      headers: staff.cashier.headers,
      payload: removal(),
    });
    expect(noKey.statusCode).toBe(400);
    expect(await entries()).toEqual([]);
  });

  it('a cashier`s removal is written once: who, which terminal, which order, what it said', async () => {
    const key = systemIdGen.next();
    const body = removal({ removedByEmployeeId: staff.cashier.employeeId });
    const first = await tell(staff.cashier.headers, body, key);
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toEqual({ recorded: true });
    // The terminal did not hear the answer and says it again: still one line in the log.
    expect((await tell(staff.cashier.headers, body, key)).json()).toEqual({ recorded: true });
    const written = await entries();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      action: 'PAYMENT_REMINDER_REMOVED',
      actor_employee_id: staff.cashier.employeeId,
      device_id: staff.deviceId,
      target_type: 'order',
      target_id: orderId,
    });
    expect(written[0]?.details).toEqual({
      method: 'CASH',
      amountCents: 932,
      takenAt: '2026-11-24T02:42:00.000Z',
      takenBy: 'Dana',
      removedAt: '2026-11-24T03:05:00.000Z',
      removedBy: 'Cashier',
      removedByEmployeeId: staff.cashier.employeeId,
      // The hub never had this order (it was refused, or never sent).
      orderKnown: false,
      // Told by the person who removed it.
      toldBySomeoneElse: false,
    });
  });

  it('a removal made while the hub was away and told later by someone else says so', async () => {
    const before = (await entries()).length;
    const late = await tell(
      staff.manager.headers,
      removal({
        orderId: systemIdGen.next(),
        method: 'CREDIT',
        amountCents: null,
        removedBy: 'Cashier',
        removedByEmployeeId: staff.cashier.employeeId,
      }),
    );
    expect(late.statusCode, late.body).toBe(201);
    const written = (await entries()).slice(before);
    expect(written).toHaveLength(1);
    // The log's "who" is the person signed in when the hub was told; the remover is kept too.
    expect(written[0]?.actor_employee_id).toBe(staff.manager.employeeId);
    expect(written[0]?.details).toMatchObject({
      method: 'CREDIT',
      amountCents: null,
      removedBy: 'Cashier',
      removedByEmployeeId: staff.cashier.employeeId,
      toldBySomeoneElse: true,
    });
  });

  it('the owner finds it in the activity log, in plain words', async () => {
    expect(auditActionLabel('PAYMENT_REMINDER_REMOVED')).toMatch(/payment taken, not recorded/);
    const page = await app.inject({
      method: 'GET',
      url: '/v1/audit?from=2026-11-23&to=2026-11-24&action=PAYMENT_REMINDER_REMOVED',
      headers: staff.owner.headers,
    });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.json<AuditLogPage>().entries.length).toBeGreaterThanOrEqual(2);
  });
});
