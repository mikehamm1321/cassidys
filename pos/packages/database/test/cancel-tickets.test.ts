import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  OrderCustomer,
  OrderEventBody,
  OrderSnapshot,
  PricedLine,
  QuoteOk,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { textPreview, type TicketDocument } from '@cassidys/printing';
import {
  cassidysMenu,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { sql } from 'kysely';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OrderStore } from '../src/orders/store';
import { applyHardwareConfig } from '../src/production/hardware-config';
import { shopStations } from '../src/production/shop-stations';

/**
 * Wave 20, owner note 4 (2026-11-25): "when i cancelled the order 3 tickets printed out saying
 * those items were cancelled, no ticket should print out when an order is cancelled."
 * Decision D-4a: `locations.settings.cancelTickets` (missing or false: off, the default) says
 * whether a cancel prints. Off: no kitchen ticket, no driver's "CANCELLED" receipt. The
 * station tickets are still marked cancelled and the kitchen screen is still told, as before.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: cancel ticket tests skipped');
describe.skipIf(!base)('a cancelled order prints nothing unless the shop turns it on', () => {
  let db: Db, store: OrderStore;
  const clock = fakeClock('2026-11-25T02:05:00Z');
  const loc = systemIdGen.next(),
    menu = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: null };
  let displayNumber = 300;
  const priced = (lineId: string, itemId: string, name: string, cents: number): PricedLine => ({
    lineId,
    itemId,
    itemName: name,
    variantId: 'large',
    variantName: 'Large',
    sizeKey: 'large',
    quantity: 1,
    taxCategoryId: 'prepared_food',
    components: [],
    unitCents: cents,
    extendedCents: cents,
    discountCents: 0,
    taxableCents: cents,
    toppingCount: 0,
    kitchen: { name, modifiers: [] },
  });
  const customer: OrderCustomer = {
    customerId: systemIdGen.next(),
    customerVersion: 1,
    name: 'Tim Example',
    phone: { id: systemIdGen.next(), label: '', number: '+18315550142', primary: true },
    address: {
      id: systemIdGen.next(),
      label: '',
      line1: '12 Main St',
      line2: '',
      city: 'Watsonville',
      region: 'CA',
      postalCode: '95076',
      country: 'US',
      instructions: '',
      primary: true,
    },
    flags: [],
  };
  // A pizza for the make line and wings for appetizers: two kitchen tickets, and the driver's.
  const food = [
    priced('pizza', 'pizza_cheese', 'LG CHEESE', 2099),
    priced('wings', 'wings_10', 'WINGS 10PC', 1699),
  ];
  function quote(lines: PricedLine[]): QuoteOk {
    const subtotal = lines.reduce((n, l) => n + l.extendedCents, 0);
    return {
      ok: true,
      menuVersionId: menu,
      lines,
      adjustments: [],
      fees: [{ kind: 'DELIVERY', label: 'Delivery', cents: 700, taxable: false }],
      taxes: [],
      subtotalCents: subtotal,
      discountCents: 0,
      feeCents: 700,
      taxCents: 0,
      totalCents: subtotal + 700,
      explanation: [],
      complimentary: [],
      suggestions: [],
      warnings: [],
    };
  }
  const change = (
    s: OrderSnapshot,
    events: OrderEventBody[],
    updates: Partial<OrderSnapshot> = {},
  ) =>
    store.revise(s.id, s.revision, {
      snapshot: { ...s, ...updates, revision: s.revision + 1 },
      events,
      actor,
      occurredAt: clock.now(),
    });
  async function fire(type: 'DELIVERY' | 'PICKUP'): Promise<OrderSnapshot> {
    const s: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: loc,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type },
      fulfillmentStatus: 'DRAFT',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menu,
      pricedAt: clock.nowIso(),
      submittedAt: null,
      quote: quote(food),
      ...(type === 'DELIVERY' ? { customer } : {}),
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
    };
    const drafted = await store.create({
      snapshot: s,
      events: [
        { type: 'OrderDrafted', channel: s.channel, fulfillment: s.fulfillment, cart: s.cart },
      ],
      actor,
      occurredAt: clock.now(),
    });
    const accepted = await change(drafted, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-24',
      submittedAt: clock.nowIso(),
    });
    return change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
  }
  const cancel = (s: OrderSnapshot) =>
    change(s, [{ type: 'OrderCancelled', reason: 'Customer called back' }], {
      fulfillmentStatus: 'CANCELLED',
    });
  /** Each print job for the order, oldest first: station, ticket kind and the text. */
  async function paper(orderId: string) {
    const rows = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['s.name', 't.kind', 'j.document'])
      .where('t.order_id', '=', orderId)
      .orderBy('t.order_revision')
      .orderBy('s.name')
      .execute();
    return rows.map((r) => ({
      station: r.name,
      kind: r.kind,
      text: textPreview(r.document as TicketDocument),
    }));
  }
  const tickets = (orderId: string) =>
    db
      .selectFrom('production_tickets as t')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['s.name', 't.kind', 't.status'])
      .where('t.order_id', '=', orderId)
      .orderBy('t.order_revision')
      .orderBy('s.name')
      .execute();
  /** What the kitchen screen is told, by ticket kind (sorted: one write has one time). */
  const screen = async (orderId: string) =>
    (
      await db
        .selectFrom('outbox_events')
        .select('payload')
        .where('event_type', '=', 'production.changed')
        .where(sql<boolean>`payload->>'orderId' = ${orderId}`)
        .execute()
    )
      .map((r) => (r.payload as { kind: string }).kind)
      .sort();
  const setting = (settings: Record<string, unknown>) =>
    db
      .updateTable('locations')
      .set({ settings: JSON.stringify(settings) })
      .where('id', '=', loc)
      .execute();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_cancel_tickets'),
      max: 5,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'cancel_tickets',
        name: "Cassidy's Pizza",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: loc,
        kind: 'TERMINAL',
        name: 'Phone terminal',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    await db
      .insertInto('customers')
      .values({ id: customer.customerId, location_id: loc, name: customer.name })
      .execute();
    await db
      .insertInto('menu_versions')
      .values({
        id: menu,
        location_id: loc,
        version: 1,
        document: JSON.stringify(cassidysMenu(loc)),
        checksum: 'test',
        published_by: null,
        notes: null,
      })
      .execute();
    const printer = (name: string, host: string) => ({
      name,
      profile: 'escpos' as const,
      transport: 'TCP' as const,
      host,
      columns: 42,
    });
    await applyHardwareConfig(db, {
      locationId: loc,
      config: {
        printers: [
          printer('Make line printer', '192.0.2.61'),
          printer('Appetizers printer', '192.0.2.62'),
          printer('Drivers printer', '192.0.2.63'),
        ],
        stations: shopStations({
          makeLine: 'Make line printer',
          appetizers: 'Appetizers printer',
          drivers: 'Drivers printer',
        }),
      },
      ids: systemIdGen,
      now: clock.now(),
    });
    store = new OrderStore(db, clock, systemIdGen, { requireKitchenStation: true });
  });
  beforeEach(async () => {
    await setting({});
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('off by default: a cancelled delivery prints no kitchen ticket and no driver receipt', async () => {
    const s = await fire('DELIVERY');
    const before = await paper(s.id);
    expect(before.map((r) => [r.station, r.kind])).toEqual([
      ['Appetizers', 'ORIGINAL'],
      ['Drivers', 'ORIGINAL'],
      ['Make line', 'ORIGINAL'],
    ]);
    await cancel(s);
    expect(await paper(s.id)).toEqual(before);
    // The tickets are marked cancelled as before, and the kitchen screen is told.
    const after = await tickets(s.id);
    expect(after.filter((t) => t.kind === 'CANCELLED').map((t) => t.name)).toEqual([
      'Appetizers',
      'Drivers',
      'Make line',
    ]);
    expect(after.every((t) => t.status === 'CANCELLED')).toBe(true);
    expect(await screen(s.id)).toEqual(['CANCELLED', 'CANCELLED', 'ORIGINAL', 'ORIGINAL']);
  });

  it('off by default: a cancelled pickup prints no kitchen ticket', async () => {
    const s = await fire('PICKUP');
    await cancel(s);
    expect((await paper(s.id)).map((r) => r.kind)).toEqual(['ORIGINAL', 'ORIGINAL']);
    expect(await screen(s.id)).toEqual(['CANCELLED', 'CANCELLED', 'ORIGINAL', 'ORIGINAL']);
  });

  it('a setting that is false, or not a true boolean, is off too', async () => {
    for (const value of [false, 'on', 1, null]) {
      await setting({ cancelTickets: value });
      const s = await fire('DELIVERY');
      await cancel(s);
      expect((await paper(s.id)).every((r) => r.kind === 'ORIGINAL')).toBe(true);
    }
  });

  it('turned on: today’s CANCELLED kitchen tickets and driver receipt print', async () => {
    await setting({ cancelTickets: true });
    const s = await fire('DELIVERY');
    await cancel(s);
    const cancelled = (await paper(s.id)).filter((r) => r.kind === 'CANCELLED');
    expect(cancelled.map((r) => r.station)).toEqual(['Appetizers', 'Drivers', 'Make line']);
    expect(cancelled[2]?.text).toContain('*** CANCELLED ***');
    expect(cancelled[1]?.text.split('\n')[0]).toBe('*** CANCELLED: DO NOT DELIVER ***');
    expect(await screen(s.id)).toEqual(['CANCELLED', 'CANCELLED', 'ORIGINAL', 'ORIGINAL']);
  });

  it('off: a change to an order still prints its changed ticket', async () => {
    const s = await fire('PICKUP');
    await change(s, [{ type: 'LineVoided', lineId: 'wings', reason: 'Customer changed mind' }], {
      quote: quote([food[0]!]),
    });
    expect((await paper(s.id)).map((r) => [r.station, r.kind])).toEqual([
      ['Appetizers', 'ORIGINAL'],
      ['Make line', 'ORIGINAL'],
      ['Appetizers', 'MODIFIED'],
    ]);
  });
});
