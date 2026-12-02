import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { StaffingWeekSchema, type StaffingWeek } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M9-T11 staffing suggestions through the hub: the route needs the right that reads the
 * schedule (TIME_MANAGE), answers per day and hour with typical orders, suggested and planned
 * people and the difference, carries no names, and writes nothing anywhere. Today is Tuesday
 * 2026-11-10, 10 AM in Watsonville; the week asked for is Sunday 2026-11-15 to Saturday
 * 2026-11-21. The shop is open Fridays 11 AM to 10 PM (no other day set) and its settings say
 * 2 orders per person-hour (minimum 2 people and 6 weeks stay the defaults).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('staffing suggestions (M9-T11)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const as = (
    who: 'owner' | 'manager' | 'cashier',
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: { ...staff[who].headers, 'idempotency-key': `staff-${String(++n)}` },
      ...(payload === undefined ? {} : { payload }),
    });
  const URL = '/v1/shift-plan/weeks/2026-11-18/staffing';

  /** One order sent at `sentIso` (business date `date`), straight into the order tables. */
  async function sent(date: string, sentIso: string, status = 'READY') {
    const id = systemIdGen.next();
    const at = new Date(sentIso);
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('orders')
        .values({
          id,
          location_id: location,
          display_number: null,
          business_date: date,
          channel: 'COUNTER',
          fulfillment_type: 'PICKUP',
          fulfillment_status: status,
          payment_status: 'UNPAID',
          customer_id: null,
          scheduled_at: null,
          promised_at: null,
          revision: 1,
          menu_version_id: menuId,
          subtotal_cents: 1000,
          discount_cents: 0,
          fee_cents: 0,
          tax_cents: 0,
          total_cents: 1000,
          created_device_id: staff.deviceId,
          created_employee_id: staff.manager.employeeId,
          created_at: at,
          updated_at: at,
        })
        .execute();
      await trx
        .insertInto('order_events')
        .values({
          id: systemIdGen.next(),
          order_id: id,
          location_id: location,
          revision: 1,
          seq: 1,
          type: 'OrderSubmitted',
          payload: JSON.stringify({ type: 'OrderSubmitted' }),
          device_id: staff.deviceId,
          employee_id: staff.manager.employeeId,
          occurred_at: at,
          recorded_at: at,
        })
        .execute();
    });
  }
  const times = async (count: number, date: string, sentIso: string, status?: string) => {
    for (let i = 0; i < count; i++) await sent(date, sentIso, status);
  };

  /** Rows in every table, plus the location's settings: what "nothing written" means. */
  const everything = async () => {
    const tables = (
      await sql<{ name: string }>`
        SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`.execute(db)
    ).rows.map((r) => r.name);
    const counts: Record<string, number> = {};
    for (const t of tables)
      counts[t] = Number(
        (await sql<{ c: string }>`SELECT count(*) AS c FROM ${sql.table(t)}`.execute(db)).rows[0]
          ?.c,
      );
    const settings = await db
      .selectFrom('locations')
      .select('settings')
      .where('id', '=', location)
      .executeTakeFirstOrThrow();
    const shifts = await db.selectFrom('planned_shifts').selectAll().orderBy('id').execute();
    return { counts, settings, shifts };
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_staffing'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'staffing_api',
        name: 'Staffing API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ staffing: { ordersPerPersonHour: 2 } }),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(
      location,
      { ...placeholderMenuInput(location), hours: { FRI: [{ open: '11:00', close: '22:00' }] } },
      { updatedBy: null },
    );
    menuId = (await menus.publish(location)).id;
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'staffing_api',
        SESSION_IDLE_SECONDS: '86400',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    // Past Fridays at 6 PM: 7 (plus one voided) on 11-06 (UTC−8), 3 on 10-30 and 5 on 10-23
    // (UTC−7). The other three Fridays looked at had no orders.
    await times(7, '2026-11-06', '2026-11-07T02:20:00Z');
    await sent('2026-11-06', '2026-11-07T02:40:00Z', 'CANCELLED');
    await times(3, '2026-10-30', '2026-10-31T01:15:00Z');
    await times(5, '2026-10-23', '2026-10-24T01:50:00Z');

    // Friday 2026-11-20: the cashier 5 PM to 10 PM (published), the manager from 6:30 PM (a
    // draft added after publishing).
    const add = async (employeeId: string, start: string, end: string) => {
      const res = await as('manager', 'POST', '/v1/shift-plan/shifts', {
        employeeId,
        date: '2026-11-20',
        start,
        end,
      });
      expect(res.statusCode).toBe(201);
    };
    await add(staff.cashier.employeeId, '17:00', '22:00');
    const published = await as('manager', 'POST', '/v1/shift-plan/weeks/2026-11-15/publish', {});
    expect(published.statusCode).toBe(200);
    await add(staff.manager.employeeId, '18:30', '22:00');
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs the right that reads the schedule: a cashier is refused', async () => {
    expect((await as('cashier', 'GET', URL)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
    expect((await as('owner', 'GET', URL)).statusCode).toBe(200);
    expect((await as('manager', 'GET', '/v1/shift-plan/weeks/nope/staffing')).statusCode).toBe(400);
  });

  it('answers per day and hour: typical orders, suggested and planned people, the difference', async () => {
    const res = await as('manager', 'GET', URL);
    expect(res.statusCode).toBe(200);
    const week: StaffingWeek = StaffingWeekSchema.parse(res.json());
    expect(week).toMatchObject({
      weekStart: '2026-11-15',
      weekEnd: '2026-11-21',
      timeZone: 'America/Los_Angeles',
      hoursKnown: true,
      settings: { ordersPerPersonHour: 2, minimumStaff: 2, weeksOfHistory: 6 },
    });
    expect(week.days.map((d) => d.date)).toEqual([
      '2026-11-15',
      '2026-11-16',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
    ]);
    const friday = week.days[5];
    expect(friday).toMatchObject({
      weekday: 5,
      enoughHistory: true,
      daysLooked: 6,
      historyDates: ['2026-11-06', '2026-10-30', '2026-10-23'],
      note: 'Based on 3 Fridays with orders out of the last 6 Fridays.',
    });
    const at = (hour: number) => friday?.hours.find((h) => h.hour === hour);
    // 6 PM: 3, 5, 7 → 5 (the voided order is not counted); 5 ÷ 2 = 2.5 → 3. The cashier is on
    // the whole hour, the manager from 6:30: 1 planned (+1 for part), short 2.
    expect(at(18)).toEqual({
      hour: 18,
      afterMidnight: false,
      open: true,
      typicalOrders: 5,
      suggested: 3,
      planned: 1,
      partlyPlanned: 1,
      difference: -2,
      explanation: 'Fri 6 PM: typical 5 orders over 3 Fridays (3, 5, 7) ÷ 2 per person = 3',
    });
    // 7 PM: no orders usually, open → the minimum 2; both planned → 0.
    expect(at(19)).toMatchObject({ suggested: 2, planned: 2, difference: 0 });
    // 10 AM: closed.
    expect(at(10)).toMatchObject({ open: false, suggested: 0, planned: 0, difference: 0 });
    // No Saturday history: nothing suggested.
    expect(week.days[6]?.enoughHistory).toBe(false);
    expect(week.days[6]?.hours.every((h) => h.suggested === null)).toBe(true);
    // Only counts: no ids or names of anyone.
    for (const who of [staff.cashier, staff.manager, staff.owner])
      expect(res.body).not.toContain(who.employeeId);
    expect(res.body).not.toMatch(/Cashier|Manager|Owner/);
  });

  it('writes nothing anywhere by reading suggestions', async () => {
    const before = await everything();
    for (let i = 0; i < 3; i++) expect((await as('manager', 'GET', URL)).statusCode).toBe(200);
    expect(await everything()).toEqual(before);
  });
});
