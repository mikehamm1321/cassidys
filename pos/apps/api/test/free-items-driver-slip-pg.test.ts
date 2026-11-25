import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CustomerSelection, OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import {
  applyHardwareConfig,
  createDb,
  CustomerStore,
  MenuStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Owner, 2026-11-24, about free ranch: "Remove from everything except the delivery receipts,
 * they should be line items under the wings or twists, just like those other items are but
 * without a price, tied to the wings and twist. If they want something else like marinara
 * instead of the Ranch, the employee will have to leave a note. Only ranch added as a side
 * should have a price."
 *
 * The whole way through the hub with the shop's menu, its three paper stations and 42-column
 * printers: the engine prices the order and says which line earned the ranch, the hub routes
 * it and builds the driver's receipt. Expected text and money by hand:
 * wings 10 pc 16.99 + Large Garlic Twists 8.99 + Combo Sandwich 9.89 + Extra Large
 * Combination 41.49 + Ranch (a side) 0.75 = 78.11. Delivery: fee 7.00, taxed; tax 9.75% of
 * 85.11 = 8.298225 → 8.30; total 93.41. Ranch: 2 with the 10 wings, 2 with the large twists;
 * none with a pizza on a delivery. Picked up: tax 9.75% of 78.11 = 7.615725 → 7.62, total
 * 85.73, and the pizza earns the order's one: 5.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: free items on the driver slip skipped');

const COLUMNS = 42;
const row = (label: string, amount: string) => label.padEnd(COLUMNS - amount.length) + amount;
const RULE = '-'.repeat(COLUMNS);
const text = (document: unknown): string[] =>
  (document as { lines: { text: string }[] }).lines.map((l) => l.text);

const WINGS = {
  lineId: 'wings',
  itemId: 'wings_10',
  variantId: 'regular',
  quantity: 1,
  modifiers: [{ modifierId: 'wings_regular' }],
};
const TWISTS = {
  lineId: 'twists',
  itemId: 'garlic_twists',
  variantId: 'large',
  quantity: 1,
  modifiers: [],
};
const SANDWICH = {
  lineId: 'sandwich',
  itemId: 'sandwich_combo',
  variantId: 'regular',
  quantity: 1,
  modifiers: [{ modifierId: 'sw_american' }, { modifierId: 'side_chips' }],
};
const PIZZA = {
  lineId: 'pizza',
  itemId: 'pizza_combination',
  variantId: 'xlarge',
  quantity: 1,
  modifiers: [],
};
const RANCH_SIDE = {
  lineId: 'side',
  itemId: 'sd_ranch',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};
const LINES = [WINGS, TWISTS, SANDWICH, PIZZA, RANCH_SIDE];

describe.skipIf(!base)('free ranch through the hub: on the driver’s receipt only', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Tuesday 24 November 2026, 7:00 PM in Watsonville (the shop is open until 10).
  const clock = fakeClock('2026-11-25T03:00:00Z');
  const location = systemIdGen.next();
  let delivering: NonNullable<CustomerSelection>;

  const post = async <T = OrderSnapshot>(url: string, payload: object, status = 200) => {
    const res = await app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.manager.headers, 'idempotency-key': systemIdGen.next() },
    });
    expect(res.statusCode, res.body).toBe(status);
    return res.json<T>();
  };
  const get = async <T>(url: string): Promise<T> =>
    (await app.inject({ method: 'GET', url, headers: staff.manager.headers })).json<T>();
  async function send(type: 'DELIVERY' | 'PICKUP', lines: object[]): Promise<OrderSnapshot> {
    const created = await post(
      '/v1/orders',
      {
        channel: 'PHONE',
        customer: type === 'DELIVERY' ? delivering : await defaultCustomer(db, location, staff),
        fulfillment: { type },
        cart: { lines, couponCodes: [] },
      },
      201,
    );
    const submitted = await post(`/v1/orders/${created.id}/submit`, {
      expectedRevision: created.revision,
    });
    return post(`/v1/orders/${submitted.id}/fulfillment`, {
      expectedRevision: submitted.revision,
      action: 'FIRE',
    });
  }
  /** Each station's paper for the order, oldest first. */
  async function paper(orderId: string): Promise<{ station: string; lines: string[] }[]> {
    const rows = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['s.name', 'j.document'])
      .where('t.order_id', '=', orderId)
      .orderBy('t.order_revision')
      .orderBy('s.name')
      .execute();
    return rows.map((r) => ({ station: r.name, lines: text(r.document) }));
  }
  /** From the first item line to the end of the slip. */
  const body = (lines: string[]) => lines.slice(lines.findIndex((l) => /^\d+x /.test(l)));
  const free = (s: OrderSnapshot) => (s.quote.ok ? s.quote.complimentary : undefined);
  const boardRow = async (id: string) =>
    (await get<{ orders: OrderSummary[] }>('/v1/orders')).orders.find((o) => o.id === id);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_free_items'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'free_items_api',
        name: "Cassidy's Pizza",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = cassidysMenuInput(location);
    // The shop's fee, minimum and "fee is taxed", by ZIP code so no map lookup is needed.
    menu.delivery = {
      feeTaxable: true,
      zones: [
        {
          id: 'town',
          name: 'Town',
          feeCents: 700,
          minimumSubtotalCents: 2500,
          shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
        },
      ],
    };
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    // Owner 2026-11-14: make line, appetizers and drivers, on paper; his printers are 42 wide.
    const printer = (name: string, host: string) => ({
      name,
      profile: 'star-line' as const,
      transport: 'TCP' as const,
      host,
      columns: COLUMNS,
    });
    const category = (id: string) => ({ type: 'CATEGORY' as const, id });
    await applyHardwareConfig(db, {
      locationId: location,
      config: {
        printers: [
          printer('Appetizers printer', '192.0.2.71'),
          printer('Make line printer', '192.0.2.72'),
          printer('Drivers printer', '192.0.2.73'),
        ],
        stations: [
          {
            name: 'Appetizers',
            mode: 'PAPER',
            printer: 'Appetizers printer',
            routes: ['appetizers', 'sandwiches'].map(category),
          },
          {
            name: 'Make line',
            mode: 'PAPER',
            printer: 'Make line printer',
            routes: ['pizza', 'specialty_pizza'].map(category),
          },
          { name: 'Drivers', mode: 'PAPER', printer: 'Drivers printer', routes: [] },
        ],
      },
      ids: systemIdGen,
      now: clock.now(),
    });
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'free_items_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const customerId = systemIdGen.next(),
      addressId = systemIdGen.next();
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId: location,
      expectedVersion: 0,
      key: 'free-items-customer',
      actor: { deviceId: staff.deviceId, employeeId: staff.manager.employeeId },
      details: {
        name: 'Dana Driverson',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: '', number: '+18315550142', primary: true }],
        addresses: [
          {
            id: addressId,
            label: 'Home',
            line1: '12 Main St',
            line2: '',
            city: 'Watsonville',
            region: 'CA',
            postalCode: '95076',
            country: 'US',
            instructions: '',
            primary: true,
          },
        ],
      },
    });
    delivering = { customerId, customerVersion: 1, addressId };
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('a delivery: 2x Ranch under the wings, 2x Ranch under the twists, the bought Ranch priced', async () => {
    const sent = await send('DELIVERY', LINES);
    expect(sent.quote.ok && sent.quote.totalCents).toBe(9341);
    expect(free(sent)).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 4,
        declined: false,
        reasons: ['2 with Regular Buffalo Wings, 10 pc', '2 with Large Garlic Twists'],
        sources: [
          { lineId: 'wings', quantity: 2 },
          { lineId: 'twists', quantity: 2 },
        ],
      },
    ]);
    // Nothing in the price explanation the phone agent is given names a free item.
    expect(sent.quote.ok ? sent.quote.explanation.filter((l) => /free:/i.test(l)) : null).toEqual(
      [],
    );
    const rows = await paper(sent.id);
    expect(rows.map((r) => r.station)).toEqual(['Appetizers', 'Drivers', 'Make line']);
    const slip = rows.find((r) => r.station === 'Drivers')?.lines ?? [];
    expect(body(slip)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99'),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Large Garlic Twists', '$8.99'),
      '  2x Ranch',
      row('1x Combo Sandwich', '$9.89'),
      '  American cheese',
      '  Chips',
      row('1x Extra Large Combination', '$41.49'),
      row('1x Ranch', '$0.75'),
      RULE,
      'ADD AT COUNTER',
      '1x Ranch',
      RULE,
      row('Subtotal', '$78.11'),
      row('Delivery fee', '$7.00'),
      row('Tax', '$8.30'),
      row('TOTAL', '$93.41'),
      'PAYMENT: UNPAID',
      'COLLECT $93.41',
    ]);
    // No line of the slip wraps or passes the paper's width (the address is double size).
    const document = (
      await db
        .selectFrom('print_jobs as j')
        .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
        .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
        .select('j.document')
        .where('t.order_id', '=', sent.id)
        .where('s.name', '=', 'Drivers')
        .executeTakeFirstOrThrow()
    ).document as { columns: number; lines: { text: string; scale: number }[] };
    expect(document.columns).toBe(COLUMNS);
    for (const l of document.lines) expect(l.text.length * l.scale).toBeLessThanOrEqual(COLUMNS);
    // The kitchen's paper has the food and no ranch at all (the bought one is added up front).
    for (const station of ['Appetizers', 'Make line']) {
      const ticket = (rows.find((r) => r.station === station)?.lines ?? []).join('\n');
      expect(ticket).not.toMatch(/ranch|free|\$/i);
    }
    expect(rows.find((r) => r.station === 'Appetizers')?.lines).toEqual(
      expect.arrayContaining([
        '1x Buffalo Wings, 10 pc',
        '1x Large Garlic Twists',
        '1x Combo Sandwich',
      ]),
    );
    // No station's stored copy of the order carries one either.
    const copies = await db
      .selectFrom('production_events as e')
      .innerJoin('production_tickets as t', 't.id', 'e.ticket_id')
      .select('e.payload')
      .where('t.order_id', '=', sent.id)
      .execute();
    expect(copies).toHaveLength(3);
    for (const copy of copies)
      expect((copy.payload as { order: { complimentary: unknown[] } }).order.complimentary).toEqual(
        [],
      );
    // The Orders board: the Ranch that was bought, and no free one.
    expect((await boardRow(sent.id))?.counterItems).toEqual([{ quantity: 1, name: 'Ranch' }]);
  });

  it('two orders of 10 wings on the line: 4x Ranch on the changed slip', async () => {
    const sent = await send('DELIVERY', [WINGS, PIZZA]);
    const first = (await paper(sent.id)).find((r) => r.station === 'Drivers')?.lines ?? [];
    expect(body(first).slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99'),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Extra Large Combination', '$41.49'),
      RULE,
    ]);
    expect(first.join('\n')).not.toMatch(/ADD AT COUNTER|FREE/);
    const changed = await post(`/v1/orders/${sent.id}/revise`, {
      expectedRevision: sent.revision,
      events: [{ type: 'LineChanged', lineId: 'wings', line: { ...WINGS, quantity: 2 } }],
    });
    expect(free(changed)?.[0]).toMatchObject({
      quantity: 4,
      sources: [{ lineId: 'wings', quantity: 4 }],
    });
    const slips = (await paper(sent.id)).filter((r) => r.station === 'Drivers');
    expect(slips).toHaveLength(2);
    expect(slips[1]?.lines[0]).toBe('*** CHANGED: USE THIS ONE ***');
    // 2 x 16.99 + 41.49 = 75.47; + 7.00 = 82.47; tax 9.75% = 8.040825 → 8.04; total 90.51.
    expect(body(slips[1]?.lines ?? [])).toEqual([
      row('2x Buffalo Wings, 10 pc', '$33.98'),
      '  Regular (sauced)',
      '  4x Ranch',
      row('1x Extra Large Combination', '$41.49'),
      RULE,
      row('Subtotal', '$75.47'),
      row('Delivery fee', '$7.00'),
      row('Tax', '$8.04'),
      row('TOTAL', '$90.51'),
      'PAYMENT: UNPAID',
      'COLLECT $90.51',
    ]);
  });

  // Wave 20, owner note 3 (2026-11-25): "it shouldn't have the ranch automatically listed under
  // the pizza". An order started as a pickup (the pizza earned the order's one) and then made a
  // delivery before it was sent: the slip has the wings' ranch and nothing under the pizza.
  it('a pickup made a delivery before it is sent: ranch under the wings, none under the pizza', async () => {
    const created = await post(
      '/v1/orders',
      {
        channel: 'PHONE',
        customer: delivering,
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [WINGS, PIZZA], couponCodes: [] },
      },
      201,
    );
    expect(free(created)?.[0]?.sources).toEqual([
      { lineId: 'wings', quantity: 2 },
      { lineId: 'pizza', quantity: 1 },
    ]);
    const delivery = await post(`/v1/orders/${created.id}/revise`, {
      expectedRevision: created.revision,
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } }],
    });
    expect(free(delivery)?.[0]?.sources).toEqual([{ lineId: 'wings', quantity: 2 }]);
    const submitted = await post(`/v1/orders/${delivery.id}/submit`, {
      expectedRevision: delivery.revision,
    });
    const sent = await post(`/v1/orders/${submitted.id}/fulfillment`, {
      expectedRevision: submitted.revision,
      action: 'FIRE',
    });
    const slip = (await paper(sent.id)).find((r) => r.station === 'Drivers')?.lines ?? [];
    expect(body(slip).slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99'),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Extra Large Combination', '$41.49'),
      RULE,
    ]);
  });

  it('a note on the wings prints under their ranch', async () => {
    const sent = await send('DELIVERY', [{ ...WINGS, note: 'Marinara instead of ranch' }, PIZZA]);
    const slip = (await paper(sent.id)).find((r) => r.station === 'Drivers')?.lines ?? [];
    expect(body(slip).slice(0, 4)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99'),
      '  Regular (sauced)',
      '  2x Ranch',
      '  NOTE: Marinara instead of ranch',
    ]);
  });

  it('the same food picked up: the quote still says 5, and no paper or screen shows one', async () => {
    const sent = await send('PICKUP', LINES);
    expect(sent.quote.ok && sent.quote.totalCents).toBe(8573);
    expect(free(sent)).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 5,
        declined: false,
        reasons: [
          '1 with the pizza',
          '2 with Regular Buffalo Wings, 10 pc',
          '2 with Large Garlic Twists',
        ],
        sources: [
          { lineId: 'wings', quantity: 2 },
          { lineId: 'twists', quantity: 2 },
          { lineId: 'pizza', quantity: 1 },
        ],
      },
    ]);
    const rows = await paper(sent.id);
    expect(rows.map((r) => r.station)).toEqual(['Appetizers', 'Make line']);
    for (const r of rows) expect(r.lines.join('\n')).not.toMatch(/ranch|free/i);
    expect((await boardRow(sent.id))?.counterItems).toEqual([{ quantity: 1, name: 'Ranch' }]);
    // The customer's receipt, on this terminal's printer: the bought Ranch and no free one.
    const printer = await db
      .selectFrom('printers')
      .select('id')
      .where('location_id', '=', location)
      .where('name', '=', 'Drivers printer')
      .executeTakeFirstOrThrow();
    await db
      .updateTable('devices')
      .set({ drawer_printer_id: printer.id })
      .where('id', '=', staff.deviceId)
      .execute();
    await post(`/v1/orders/${sent.id}/receipt`, {}, 201);
    const receipt = await db
      .selectFrom('print_jobs')
      .select('document')
      .where('job_key', 'like', `receipt/${sent.id}/%`)
      .executeTakeFirstOrThrow();
    const lines = text(receipt.document);
    expect(lines.filter((l) => /ranch|free/i.test(l))).toEqual([row('1x Ranch', '$0.75')]);
    expect(lines).toContain(row('TOTAL', '$85.73'));
  });

  it('a delivery with only a pizza and a bought Ranch: the counter block, no free line', async () => {
    const sent = await send('DELIVERY', [PIZZA, RANCH_SIDE]);
    expect(free(sent)).toEqual([]);
    const slip = (await paper(sent.id)).find((r) => r.station === 'Drivers')?.lines ?? [];
    // 41.49 + 0.75 = 42.24; + 7.00 = 49.24; tax 9.75% = 4.8009 → 4.80; total 54.04.
    expect(body(slip)).toEqual([
      row('1x Extra Large Combination', '$41.49'),
      row('1x Ranch', '$0.75'),
      RULE,
      'ADD AT COUNTER',
      '1x Ranch',
      RULE,
      row('Subtotal', '$42.24'),
      row('Delivery fee', '$7.00'),
      row('Tax', '$4.80'),
      row('TOTAL', '$54.04'),
      'PAYMENT: UNPAID',
      'COLLECT $54.04',
    ]);
  });
});
