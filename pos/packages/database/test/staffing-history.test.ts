import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { BusinessDayStore } from '../src/reports/business-day';
import { StaffingHistoryStore, staffingSettingsFrom } from '../src/reports/staffing-history';

/**
 * M9-T11: the order history behind staffing suggestions. Orders are written straight into
 * the order tables (a sent order is a business date plus its OrderSubmitted event). Today is
 * Tuesday 2026-11-10, 10 AM in Watsonville; cutoff 4 AM. Daylight saving ended on
 * 2026-11-01: Fridays before it are UTC−7, after it UTC−8. The location keeps 3 weeks of
 * history and 5 orders per person in its settings.
 */
describe('staffing settings', () => {
  it('reads the staffing settings, with defaults for anything missing or unreadable', () => {
    const defaults = { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 };
    expect(staffingSettingsFrom({})).toEqual(defaults);
    expect(staffingSettingsFrom({ staffing: { minimumStaff: 3 } })).toEqual({
      ...defaults,
      minimumStaff: 3,
    });
    expect(staffingSettingsFrom({ staffing: { ordersPerPersonHour: 'x' } })).toEqual(defaults);
    expect(staffingSettingsFrom({ staffing: { ordersPerPersonHour: 0 } })).toEqual(defaults);
    expect(staffingSettingsFrom({ staffing: null })).toEqual(defaults);
  });
});

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('staffing history (M9-T11)', () => {
  let db: Db, store: StaffingHistoryStore, menuId: string;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next();
  const manager = systemIdGen.next();
  const device = systemIdGen.next();

  /** One order sent at `sentIso`, of business date `date`. */
  async function sent(date: string, sentIso: string, status = 'COMPLETED') {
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
          created_device_id: device,
          created_employee_id: manager,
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
          device_id: device,
          employee_id: manager,
          occurred_at: at,
          recorded_at: at,
        })
        .execute();
    });
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_staffing'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings)
      VALUES(${location},'staffing','Staffing','America/Los_Angeles','04:00','USD',
        ${JSON.stringify({ staffing: { weeksOfHistory: 3, ordersPerPersonHour: 5 } })}::jsonb)`.execute(
      db,
    );
    await db
      .insertInto('devices')
      .values({
        id: device,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Staffing',
        token_hash: device,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: manager,
        location_id: location,
        display_name: 'Manager',
        role_id: 'MANAGER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    store = new StaffingHistoryStore(db);

    // Friday 2026-11-06 (UTC−8): two orders at 6:30 PM, one voided at 6:45 PM, and one at
    // 12:30 AM Saturday that still belongs to Friday's business day.
    await sent('2026-11-06', '2026-11-07T02:30:00Z');
    await sent('2026-11-06', '2026-11-07T02:35:00Z');
    await sent('2026-11-06', '2026-11-07T02:45:00Z', 'CANCELLED');
    await sent('2026-11-06', '2026-11-07T08:30:00Z');
    // Friday 2026-10-30 (UTC−7): one at 6:10 PM. Friday 2026-10-23: none.
    await sent('2026-10-30', '2026-10-31T01:10:00Z');
    // Friday 2026-10-16: four weeks back, outside the 3 weeks looked at.
    await sent('2026-10-16', '2026-10-17T01:00:00Z');
    // Monday 2026-11-09 noon; today, Tuesday 2026-11-10, 9 AM (not closed yet).
    await sent('2026-11-09', '2026-11-09T20:00:00Z');
    await sent('2026-11-10', '2026-11-10T17:00:00Z');
  });

  afterAll(async () => {
    await db.destroy();
  });

  const hours = (byHour: Record<number, number>) =>
    Array.from({ length: 24 }, (_, h) => byHour[h] ?? 0);

  it('counts sent orders per local hour of the last N same weekdays, without voided ones', async () => {
    const h = await store.history(location, clock.now());
    expect(h).toMatchObject({
      timeZone: 'America/Los_Angeles',
      cutoff: '04:00',
      today: '2026-11-10',
      settings: { ordersPerPersonHour: 5, minimumStaff: 2, weeksOfHistory: 3 },
    });
    expect(h.weekdays.map((w) => w.weekday)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const friday = h.weekdays[5];
    expect(friday?.looked).toEqual(['2026-11-06', '2026-10-30', '2026-10-23']);
    // 10-23 had no orders: left out. The voided order and 10-16 are not counted.
    expect(friday?.days).toEqual([
      { date: '2026-11-06', ordersByHour: hours({ 18: 2, 0: 1 }) },
      { date: '2026-10-30', ordersByHour: hours({ 18: 1 }) },
    ]);
    expect(h.weekdays[1]?.looked[0]).toBe('2026-11-09');
    expect(h.weekdays[1]?.days).toEqual([{ date: '2026-11-09', ordersByHour: hours({ 12: 1 }) }]);
    // Today is not past and not closed: Tuesday's history starts a week back, and is empty.
    expect(h.weekdays[2]?.looked).toEqual(['2026-11-03', '2026-10-27', '2026-10-20']);
    expect(h.weekdays[2]?.days).toEqual([]);
  });

  it('counts today once its business day is closed', async () => {
    // Closed the real way (every fixture order is COMPLETED, so the day is ready).
    const days = new BusinessDayStore(db, clock, systemIdGen);
    const review = await days.review(location, '2026-11-10');
    expect(review.readiness.ready).toBe(true);
    await days.close(
      location,
      { businessDate: '2026-11-10', reviewToken: review.reviewToken },
      { actor: { employeeId: manager, deviceId: device }, key: 'staffing-close', canClose: true },
    );
    const h = await store.history(location, clock.now());
    expect(h.weekdays[2]?.looked).toEqual(['2026-11-10', '2026-11-03', '2026-10-27']);
    expect(h.weekdays[2]?.days).toEqual([{ date: '2026-11-10', ordersByHour: hours({ 9: 1 }) }]);
    expect(h.weekdays[1]?.looked[0]).toBe('2026-11-09');
  });

  it('reads planned shifts from the day before the week to its end, not deleted ones', async () => {
    const add = async (date: string, start: string, end: string, deleted = false) => {
      await db
        .insertInto('planned_shifts')
        .values({
          id: systemIdGen.next(),
          location_id: location,
          employee_id: manager,
          work_date: date,
          start_time: start,
          end_time: end,
          role: null,
          note: null,
          created_by: manager,
          created_at: clock.now(),
          updated_at: clock.now(),
          deleted_at: deleted ? clock.now() : null,
          deleted_by: deleted ? manager : null,
        })
        .execute();
    };
    await add('2026-11-13', '17:00', '22:00'); // two days before: not read
    await add('2026-11-14', '22:00', '06:00'); // the evening before the week
    await add('2026-11-20', '17:00', '01:00');
    await add('2026-11-20', '10:00', '14:00', true);
    await add('2026-11-22', '10:00', '14:00'); // after the week
    expect(await store.plannedShifts(location, '2026-11-15', '2026-11-21')).toEqual([
      { employeeId: manager, date: '2026-11-14', start: '22:00', end: '06:00' },
      { employeeId: manager, date: '2026-11-20', start: '17:00', end: '01:00' },
    ]);
  });
});
