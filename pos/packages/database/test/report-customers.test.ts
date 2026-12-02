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
import { PrivacyStore } from '../src/customers/privacy';
import { CustomersReportStore } from '../src/reports/customers';
import { SalesReportStore } from '../src/reports/sales';

/**
 * Wave 10: the customers report. Orders are written straight into the orders table with a
 * business date (the 4 AM cutoff is applied when the date is allocated, so the range edges
 * are business dates). The main range is October 2026 (31 days); the regulars' look-back
 * runs 2026-07-03 to 2026-09-30. Every figure below is counted by hand.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customers report (wave 10)', () => {
  let db: Db, store: CustomersReportStore, menuId: string;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next();
  const other = systemIdGen.next();
  const manager = systemIdGen.next();
  const device = systemIdGen.next();
  const ids: Record<string, string> = {};

  async function customer(name: string, at = location): Promise<string> {
    const id = systemIdGen.next();
    await db.insertInto('customers').values({ id, location_id: at, name }).execute();
    ids[name] = id;
    return id;
  }

  /** One order of business date `date`: net = subtotal − discount. */
  async function order(
    date: string,
    customerId: string | null,
    subtotal: number,
    opts: { discount?: number; status?: string; at?: string; paid?: boolean; sent?: string } = {},
  ) {
    // Noon in the shop unless said otherwise: the hub checks the date against this instant.
    const now = new Date(opts.sent ?? `${date}T20:00:00Z`);
    await db
      .insertInto('orders')
      .values({
        id: systemIdGen.next(),
        location_id: opts.at ?? location,
        display_number: null,
        business_date: date,
        channel: 'COUNTER',
        fulfillment_type: 'PICKUP',
        fulfillment_status: opts.status ?? 'COMPLETED',
        payment_status: opts.paid === true ? 'PAID' : 'UNPAID',
        customer_id: customerId,
        scheduled_at: null,
        promised_at: null,
        revision: 1,
        menu_version_id: menuId,
        subtotal_cents: subtotal,
        discount_cents: opts.discount ?? 0,
        fee_cents: 0,
        tax_cents: 0,
        total_cents: subtotal - (opts.discount ?? 0),
        created_device_id: device,
        created_employee_id: manager,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_customers'),
    });
    await resetAndMigrate(db);
    for (const [id, slug] of [
      [location, 'customers_report'],
      [other, 'customers_report_other'],
    ] as const)
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings)
        VALUES(${id},${slug},${slug},'America/Los_Angeles','04:00','USD','{}'::jsonb)`.execute(db);
    await db
      .insertInto('devices')
      .values({
        id: device,
        location_id: location,
        kind: 'TERMINAL',
        name: 'T',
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
    store = new CustomersReportStore(db);

    // Ann: returning (an August order), 2 in October, $50, a cancelled October order.
    const ann = await customer('Ann');
    await order('2026-08-01', ann, 900);
    await order('2026-10-05', ann, 2000);
    await order('2026-10-20', ann, 3000);
    await order('2026-10-21', ann, 7777, { status: 'CANCELLED' });
    // Bob: new, one order on the last day of the range; his November order is outside it.
    const bob = await customer('Bob');
    // 1:30 AM on Nov 1 is still the 31st's business day (4 AM cutoff); 4:30 AM is the 1st.
    await order('2026-10-31', bob, 1500, { sent: '2026-11-01T09:30:00Z' });
    await order('2026-11-01', bob, 4000, { sent: '2026-11-01T12:30:00Z' });
    // Cat: returning (an order in 2025), 5 in October at $10: ties Ann at $50.
    const cat = await customer('Cat');
    await order('2025-01-01', cat, 100);
    for (const d of ['01', '08', '15', '22', '29']) await order(`2026-10-${d}`, cat, 1000);
    // Dan: new, 3 orders of $7 less $2 off: $15, ties Bob.
    const dan = await customer('Dan');
    for (const d of ['02', '03', '04']) await order(`2026-10-${d}`, dan, 700, { discount: 200 });
    // Eve and Fay stopped ordering: 2 and 3 orders in the look-back, none in October.
    const eve = await customer('Eve');
    await order('2026-09-01', eve, 4000);
    await order('2026-09-30', eve, 1000);
    const fay = await customer('Fay');
    for (const d of ['03', '10', '20']) await order(`2026-07-${d}`, fay, 1000);
    // Gus: only one order inside the look-back (07-02 is a day before it): not a regular.
    const gus = await customer('Gus');
    await order('2026-07-02', gus, 1000);
    await order('2026-08-01', gus, 1000);
    // Hal: a regular whose only October order was cancelled: still stopped.
    const hal = await customer('Hal');
    await order('2026-08-01', hal, 1000);
    await order('2026-08-02', hal, 1000);
    await order('2026-10-10', hal, 1000, { status: 'CANCELLED' });
    // Ivy: erased for real; her October order and her regular history become "no customer".
    const ivy = await customer('Ivy');
    await order('2026-10-12', ivy, 2500, { paid: true });
    await order('2026-09-01', ivy, 9000, { paid: true });
    await order('2026-09-02', ivy, 9000, { paid: true });
    const erased = await new PrivacyStore(db, clock, systemIdGen).erase({
      locationId: location,
      customerId: ivy,
      reason: 'CUSTOMER_REQUEST',
      actor: { deviceId: device, employeeId: manager },
    });
    expect(erased.ordersRedacted).toBe(3);
    // Jon: an erasure on record although his link survived (belt and braces): never named.
    const jon = await customer('Jon');
    await order('2026-09-05', jon, 8000);
    await order('2026-09-06', jon, 8000);
    await db
      .insertInto('privacy_erasures')
      .values({
        id: systemIdGen.next(),
        location_id: location,
        customer_id: jon,
        reason: 'CUSTOMER_REQUEST',
        orders_redacted: 0,
        device_id: device,
        employee_id: manager,
        erased_at: clock.now(),
      })
      .execute();
    // A walk-in with no customer, and a draft never sent.
    await order('2026-10-14', null, 1200);
    await order('2026-10-14', ann, 9999, { status: 'DRAFT' });
    // Another shop's customer and orders.
    const zed = await customer('Zed', other);
    await order('2026-10-03', zed, 50_000, { at: other });
    await order('2026-09-03', zed, 50_000, { at: other });
    await order('2026-09-04', zed, 50_000, { at: other });
    await order('2026-10-03', null, 50_000, { at: other });
  });

  afterAll(async () => {
    await db.destroy();
  });

  const october = { from: '2026-10-01', to: '2026-10-31' };

  it('splits the orders and counts new and returning customers by hand', async () => {
    const r = await store.report(location, october, clock.now());
    expect(r).toMatchObject({ ...october, generatedAt: '2026-11-10T18:00:00.000Z' });
    expect(r.summary).toEqual({
      knownOrders: 11, // Ann 2, Bob 1, Cat 5, Dan 3
      knownNetCents: 13_000, // 5000 + 1500 + 5000 + 1500
      otherOrders: 2, // the walk-in and the erased customer's order
      otherNetCents: 3700,
      customers: 4,
      newCustomers: 2, // Bob, Dan
      returningCustomers: 2, // Ann, Cat
      repeatRateBps: 5000,
      ordersPerCustomerHundredths: 275,
      knownAverageCents: 1182, // 13000 / 11 = 1181.8
      otherAverageCents: 1850,
    });
    expect(r.frequency).toEqual({ once: 1, twice: 1, threeToFour: 1, fivePlus: 1 });
  });

  it('agrees with the sales report: known plus other orders and net are its totals', async () => {
    const r = await store.report(location, october, clock.now());
    const sales = await new SalesReportStore(db).report(location, october, clock.now());
    expect(r.summary.knownOrders + r.summary.otherOrders).toBe(sales.totals.orders);
    expect(r.summary.knownNetCents + r.summary.otherNetCents).toBe(sales.totals.netCents);
    expect(sales.totals).toMatchObject({ orders: 13, netCents: 16_700 });
  });

  it('lists the best customers by net sales, ties by name, with only id, name and figures', async () => {
    const r = await store.report(location, october, clock.now());
    expect(r.top).toEqual([
      {
        customerId: ids['Ann'],
        name: 'Ann',
        orders: 2,
        netCents: 5000,
        lastOrderDate: '2026-10-20',
      },
      {
        customerId: ids['Cat'],
        name: 'Cat',
        orders: 5,
        netCents: 5000,
        lastOrderDate: '2026-10-29',
      },
      {
        customerId: ids['Bob'],
        name: 'Bob',
        orders: 1,
        netCents: 1500,
        lastOrderDate: '2026-10-31',
      },
      {
        customerId: ids['Dan'],
        name: 'Dan',
        orders: 3,
        netCents: 1500,
        lastOrderDate: '2026-10-04',
      },
    ]);
  });

  it('lists the regulars who stopped, by earlier net sales; never an erased customer', async () => {
    const r = await store.report(location, october, clock.now());
    expect(r.lapsed).toEqual({
      count: 3,
      customers: [
        { customerId: ids['Eve'], name: 'Eve', ordersBefore: 2, lastOrderDate: '2026-09-30' },
        { customerId: ids['Fay'], name: 'Fay', ordersBefore: 3, lastOrderDate: '2026-07-20' },
        { customerId: ids['Hal'], name: 'Hal', ordersBefore: 2, lastOrderDate: '2026-08-02' },
      ],
    });
    const named = JSON.stringify(r);
    for (const gone of ['Ivy', 'Jon', 'Zed']) expect(named).not.toContain(gone);
  });

  it('has no stopped-ordering list under 14 days, and one at exactly 14', async () => {
    const short = await store.report(
      location,
      { from: '2026-10-01', to: '2026-10-13' },
      clock.now(),
    );
    expect(short.lapsed).toBeNull();
    const two = await store.report(location, { from: '2026-10-01', to: '2026-10-14' }, clock.now());
    // Bob (10-31) has not ordered yet in these dates, but he was never a regular before them.
    expect(two.lapsed?.customers.map((c) => c.name)).toEqual(['Eve', 'Fay', 'Hal']);
  });

  it('counts the range edges by business date: the last day in, the next day out', async () => {
    const lastDay = await store.report(
      location,
      { from: '2026-10-31', to: '2026-10-31' },
      clock.now(),
    );
    expect(lastDay.top).toEqual([
      expect.objectContaining({ name: 'Bob', orders: 1, netCents: 1500 }),
    ]);
    expect(lastDay.summary.newCustomers).toBe(1);
    // Bob's November order: he had one before, so he is returning there.
    const nextDay = await store.report(
      location,
      { from: '2026-11-01', to: '2026-11-01' },
      clock.now(),
    );
    expect(nextDay.summary).toMatchObject({ customers: 1, newCustomers: 0, returningCustomers: 1 });
    // w53: against the 31st (Bob new, $15.00): Bob returning, $40.00.
    expect(nextDay.comparison).toEqual({
      previous: { from: '2026-10-31', to: '2026-10-31' },
      hadPrevious: true,
      figures: {
        customers: { now: 1, before: 1, change: 0, changeBps: 0 },
        newCustomers: { now: 0, before: 1, change: -1, changeBps: -10_000 },
        returningCustomers: { now: 1, before: 0, change: 1, changeBps: null },
        repeatRateBps: { now: 10_000, before: 0, change: 10_000, changeBps: null },
        // 25.00 / 15.00 = 1.6667 → 16667 bps.
        knownNetCents: { now: 4000, before: 1500, change: 2500, changeBps: 16_667 },
        knownAverageCents: { now: 4000, before: 1500, change: 2500, changeBps: 16_667 },
      },
    });
  });

  it('is empty for a range with no orders, with no ratio to show', async () => {
    const r = await store.report(location, { from: '2026-01-01', to: '2026-01-31' }, clock.now());
    expect(r.summary).toEqual({
      knownOrders: 0,
      knownNetCents: 0,
      otherOrders: 0,
      otherNetCents: 0,
      customers: 0,
      newCustomers: 0,
      returningCustomers: 0,
      repeatRateBps: null,
      ordersPerCustomerHundredths: null,
      knownAverageCents: null,
      otherAverageCents: null,
    });
    expect(r.top).toEqual([]);
    expect(r.frequency).toEqual({ once: 0, twice: 0, threeToFour: 0, fivePlus: 0 });
    expect(r.lapsed).toEqual({ count: 0, customers: [] });
  });

  it('keeps to its own location', async () => {
    const r = await store.report(other, october, clock.now());
    expect(r.summary).toMatchObject({ knownOrders: 1, otherOrders: 1, customers: 1 });
    expect(r.top.map((t) => t.name)).toEqual(['Zed']);
  });
});
