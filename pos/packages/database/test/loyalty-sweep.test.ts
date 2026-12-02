import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { LoyaltyError, LoyaltyStore } from '../src/customers/loyalty';

/**
 * A4-03: the loyalty sweep always makes progress. Completed orders that can never earn
 * (customer not a member, or nothing to earn) get no EARN row, so they must not fill every
 * batch and starve a member's newer order until it falls out of the 7-day window.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('loyalty sweep progress (A4-03)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_loyalty_sweep'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function shop() {
    const locationId = systemIdGen.next();
    const clock = fakeClock('2026-11-10T20:00:00Z');
    const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Sweep shop',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Counter',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: locationId,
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
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const loyalty = new LoyaltyStore(db, clock, systemIdGen);
    await loyalty.saveSettings(locationId, { enabled: true, pointsPerDollar: 1 }, actor);
    const customer = async () => {
      const id = systemIdGen.next();
      await sql`INSERT INTO customers(id, location_id, name) VALUES (${id}, ${locationId}, 'Synthetic')`.execute(
        db,
      );
      return id;
    };
    /**
     * `count` completed orders for one customer, completed at `at`, inserted in one statement
     * (order rows and their OrderCompleted event only: all the sweep and settle read).
     */
    const completed = async (customerId: string, count: number, subtotal: number, at: string) => {
      const rows = await sql<{ id: string }>`
        WITH o AS (
          INSERT INTO orders(id, location_id, channel, fulfillment_type, fulfillment_status,
            payment_status, customer_id, revision, menu_version_id, subtotal_cents, discount_cents,
            fee_cents, tax_cents, total_cents, created_device_id, created_at, updated_at)
          SELECT gen_random_uuid(), ${locationId}, 'PHONE', 'PICKUP', 'COMPLETED', 'PAID',
            ${customerId}, 2, ${menuId}, ${subtotal}, 0, 0, 0, ${subtotal}, ${actor.deviceId},
            ${at}::timestamptz, ${at}::timestamptz
          FROM generate_series(1, ${count})
          RETURNING id
        )
        INSERT INTO order_events(id, order_id, location_id, revision, seq, type, payload,
          device_id, employee_id, occurred_at, recorded_at)
        SELECT gen_random_uuid(), o.id, ${locationId}, 2, 1, 'OrderCompleted',
          '{"type":"OrderCompleted"}'::jsonb, ${actor.deviceId}, NULL, ${at}::timestamptz,
          ${at}::timestamptz
        FROM o
        RETURNING order_id AS id
      `.execute(db);
      return rows.rows.map((r) => r.id);
    };
    const join = (customerId: string) =>
      loyalty.setMembership(locationId, customerId, 'JOIN', actor);
    const leave = (customerId: string) =>
      loyalty.setMembership(locationId, customerId, 'LEAVE', actor);
    return { locationId, clock, loyalty, customer, completed, join, leave };
  }

  it('600 older orders that cannot earn do not starve a member’s order; a second sweep changes nothing', async () => {
    const s = await shop();
    const member = await s.customer();
    const stranger = await s.customer();
    const former = await s.customer();
    const late = await s.customer();
    await s.join(member);
    await s.join(former);
    await s.leave(former);
    // Never joined, left, comped (under $1) and joined only after completing: none earn.
    await s.completed(stranger, 600, 2000, '2026-11-13T18:00:00Z');
    await s.completed(former, 50, 2000, '2026-11-13T19:00:00Z');
    await s.completed(member, 600, 99, '2026-11-14T18:00:00Z');
    await s.completed(late, 50, 2000, '2026-11-14T19:00:00Z');
    s.clock.set('2026-11-15T12:00:00Z');
    await s.join(late);
    // The member's order, newest in the window: $23.99, 23 points.
    const [newest] = await s.completed(member, 1, 2399, '2026-11-18T18:00:00Z');
    s.clock.set('2026-11-19T20:00:00Z');
    const since = new Date('2026-11-12T20:00:00Z');

    expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
      orders: 1,
      earned: 1,
      reversed: 0,
    });
    const account = await s.loyalty.account(s.locationId, member);
    expect(account?.balance).toBe(23);
    expect(account?.entries.map((e) => [e.kind, e.orderId, e.points])).toEqual([
      ['EARN', newest, 23],
    ]);
    // Idempotent: nothing left to look at, nothing written.
    expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
      orders: 0,
      earned: 0,
      reversed: 0,
    });
    const entries = await db
      .selectFrom('loyalty_entries')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('location_id', '=', s.locationId)
      .executeTakeFirstOrThrow();
    expect(Number(entries.n)).toBe(1);
  });

  it('one sweep walks the whole window page by page', async () => {
    const s = await shop();
    const member = await s.customer();
    await s.join(member);
    s.clock.set('2026-11-12T00:00:00Z');
    await s.completed(member, 7, 1000, '2026-11-13T18:00:00Z');
    s.clock.set('2026-11-19T20:00:00Z');
    const since = new Date('2026-11-12T20:00:00Z');
    // Pages of 2: seven orders take four pages, all in one sweep.
    expect(await s.loyalty.sweep(s.locationId, since, { batch: 2 })).toEqual({
      orders: 7,
      earned: 7,
      reversed: 0,
    });
    expect((await s.loyalty.account(s.locationId, member))?.balance).toBe(70);
    expect(await s.loyalty.sweep(s.locationId, since, { batch: 2 })).toEqual({
      orders: 0,
      earned: 0,
      reversed: 0,
    });
  });

  it('an order that cannot be settled right now does not stop the rest', async () => {
    const s = await shop();
    const member = await s.customer();
    await s.join(member);
    s.clock.set('2026-11-12T00:00:00Z');
    const ids = await s.completed(member, 3, 1000, '2026-11-13T18:00:00Z');
    s.clock.set('2026-11-19T20:00:00Z');
    const since = new Date('2026-11-12T20:00:00Z');
    const stuck = [...ids].sort()[0];
    const real = s.loyalty.settle.bind(s.loyalty);
    const spy = vi
      .spyOn(s.loyalty, 'settle')
      .mockImplementation((locationId, orderId) =>
        orderId === stuck
          ? Promise.reject(new LoyaltyError('CONFLICT', 'The order changed while settling'))
          : real(locationId, orderId),
      );
    expect(await s.loyalty.sweep(s.locationId, since, { batch: 1 })).toEqual({
      orders: 3,
      earned: 2,
      reversed: 0,
    });
    spy.mockRestore();
    // The next sweep picks it up.
    expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
      orders: 1,
      earned: 1,
      reversed: 0,
    });
  });
});
