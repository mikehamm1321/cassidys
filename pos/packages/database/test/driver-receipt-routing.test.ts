import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OrderStore } from '../src/orders/store';
import { applyHardwareConfig } from '../src/production/hardware-config';
import { PrintManagerStore } from '../src/production/manager';
import { shopStations } from '../src/production/shop-stations';
import { ScheduledPaperStore } from '../src/production/scheduled-paper';
import { PrinterHealthStore } from '../src/production/health';
import { TenderStore } from '../src/accounting/tender';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { PrivacyStore } from '../src/customers/privacy';
import { sql } from 'kysely';

/**
 * Owner 2026-11-14 (wave20 w67): three paper kitchen stations (make line, appetizers,
 * drivers), pizzas to the make line, other food to appetizers, drinks on the receipts only,
 * and a driver's receipt for every delivery order on the drivers printer.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: driver receipt routing tests skipped');
describe.skipIf(!base)("kitchen stations and the driver's receipt", () => {
  let db: Db, store: OrderStore;
  const clock = fakeClock('2026-11-08T02:05:00Z');
  const loc = systemIdGen.next(),
    menu = systemIdGen.next(),
    customerId = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: null };
  let displayNumber = 200;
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
    customerId,
    customerVersion: 1,
    name: 'Dana Driverson',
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
      instructions: 'Gate code 1234',
      primary: true,
    },
    flags: [],
  };
  const PERSONAL = ['Dana', 'Driverson', 'Main St', 'Gate code'];
  // The phone, whole or in part. Plain '555' and '0142' also turned up by chance inside the
  // random ids these payloads carry (about one run in twenty failed on that), so each part
  // must stand alone: not inside a longer run of hex digits or dashes.
  const PHONE_PARTS = [
    /555\D{0,2}0142/,
    /(?<![0-9a-f-])555(?![0-9a-f])/i,
    /(?<![0-9a-f-])0142(?![0-9a-f])/i,
  ];
  const menu2 = systemIdGen.next(),
    cashier = systemIdGen.next(),
    manager = systemIdGen.next();
  const erasedCustomer: OrderCustomer = {
    ...customer,
    customerId: systemIdGen.next(),
    name: 'Erin Erasable',
    phone: { id: systemIdGen.next(), label: '', number: '+18315550199', primary: true },
    address: { ...customer.address!, id: systemIdGen.next(), line1: '99 Hidden Ln' },
  };
  const ERASED = ['Erin', 'Erasable', '0199', 'Hidden Ln', 'Gate code'];
  const tenders = () => new TenderStore(db, clock, systemIdGen);
  const atCounter = () => ({
    actor: { employeeId: cashier, deviceId: actor.deviceId },
    key: systemIdGen.next(),
    canRecord: true,
    drawerOnCredit: false,
  });
  const asManager = () => ({
    actor: { employeeId: manager, deviceId: actor.deviceId },
    key: systemIdGen.next(),
    canRecord: true,
    canRefund: true,
  });
  /** The command the hub's worker runs once a payment write has committed. */
  const paperDue = (orderId: string) =>
    db
      .selectFrom('outbox_events')
      .select('id')
      .where('event_type', '=', 'order.paper_due')
      .where(sql<boolean>`payload->>'orderId' = ${orderId}`)
      .execute();
  const runPaper = (orderId: string) =>
    new ScheduledPaperStore(db, clock, systemIdGen).release(loc, orderId);
  const current = async (id: string) => (await store.get(id))!;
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
  const food = [
    priced('pizza', 'pizza_cheese', 'LG CHEESE', 2099),
    priced('special', 'pizza_hawaiian', 'LG HAWAIIAN', 2599),
    priced('wings', 'wings_5', 'WINGS 5PC', 899),
    priced('salad', 'salad', 'SALAD', 979),
    priced('sandwich', 'sandwich_ham', 'HAM SANDWICH', 1099),
    priced('soda', 'soda_2l', '2L COKE', 499),
  ];
  interface Options {
    customer?: OrderCustomer;
    menuVersionId?: string;
    scheduledAt?: string;
    /** The hub's adjustments (a lunch special's COMBO saving), as the quote holds them. */
    adjustments?: QuoteOk['adjustments'];
  }
  async function fire(
    type: 'DELIVERY' | 'PICKUP',
    lines: PricedLine[] = food,
    options: Options = {},
  ): Promise<OrderSnapshot> {
    const accepted = await accept(type, lines, options);
    return change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
  }
  async function accept(
    type: 'DELIVERY' | 'PICKUP',
    lines: PricedLine[] = food,
    options: Options = {},
  ): Promise<OrderSnapshot> {
    const s: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: loc,
      revision: 1,
      channel: 'PHONE',
      fulfillment: {
        type,
        ...(type === 'DELIVERY' ? { note: 'Call on arrival' } : {}),
        ...(options.scheduledAt ? { scheduledAt: options.scheduledAt } : {}),
      },
      fulfillmentStatus: 'DRAFT',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: options.menuVersionId ?? menu,
      pricedAt: clock.nowIso(),
      submittedAt: null,
      quote: {
        ...quote(lines),
        menuVersionId: options.menuVersionId ?? menu,
        ...(options.adjustments === undefined ? {} : { adjustments: options.adjustments }),
      },
      ...(type === 'DELIVERY' ? { customer: options.customer ?? customer } : {}),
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
    return change(drafted, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-07',
      submittedAt: clock.nowIso(),
    });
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
  /** Each station's paper for the order, oldest first, as text. */
  async function paper(orderId: string): Promise<{ station: string; text: string; id: string }[]> {
    const rows = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['j.id', 's.name', 'j.document', 'j.job_key'])
      .where('t.order_id', '=', orderId)
      .where('j.reprint_of', 'is', null)
      .orderBy('j.created_at')
      .orderBy('t.order_revision')
      .orderBy('s.sort')
      .execute();
    return rows.map((r) => ({
      station: r.name,
      id: r.id,
      text: textPreview(r.document as TicketDocument),
    }));
  }
  const of = (rows: { station: string; text: string }[], station: string) =>
    rows.filter((r) => r.station === station).map((r) => r.text);
  const logged: unknown[] = [];

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_driver_routing'),
      max: 5,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'drivers',
        name: "Cassidy's Pizza",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        // These tests read the CANCELLED driver's receipt, so this shop prints it (D-4a: off
        // by default, see cancel-tickets.test.ts).
        settings: JSON.stringify({ cancelTickets: true }),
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
      .values([
        { id: customerId, location_id: loc, name: customer.name },
        { id: erasedCustomer.customerId, location_id: loc, name: erasedCustomer.name },
      ])
      .execute();
    for (const [id, name, role] of [
      [cashier, 'Sam', 'CASHIER'],
      [manager, 'Riley', 'MANAGER'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: loc,
          display_name: name,
          role_id: role,
          pin_hash: 'x',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    // A second menu with a new category the admin left without a kitchen station, and one
    // explicitly marked as receipts only.
    const document = cassidysMenu(loc);
    const bread = document.items.find((i) => i.id === 'garlic_bread')!;
    document.categories.push(
      { id: 'calzones', name: 'Calzones', sortOrder: 20, active: true },
      { id: 'merch', name: 'Shirts', sortOrder: 21, active: true, kitchenStation: 'none' },
    );
    document.items.push(
      { ...bread, id: 'calzone', name: 'Calzone', categoryId: 'calzones' },
      { ...bread, id: 'shirt', name: 'Shirt', categoryId: 'merch' },
    );
    await db
      .insertInto('menu_versions')
      .values({
        id: menu2,
        location_id: loc,
        version: 2,
        document: JSON.stringify(document),
        checksum: 'test2',
        published_by: null,
        notes: null,
      })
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
      profile: 'star-line' as const,
      transport: 'TCP' as const,
      host,
      columns: 48,
    });
    await applyHardwareConfig(db, {
      locationId: loc,
      config: {
        printers: [
          printer('Make line printer', '192.0.2.51'),
          printer('Appetizers printer', '192.0.2.52'),
          printer('Drivers printer', '192.0.2.53'),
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
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
  });
  afterEach(async () => {
    await db.updateTable('routing_rules').set({ enabled: true }).execute();
    await db.updateTable('kitchen_stations').set({ enabled: true }).execute();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.destroy();
  });

  it('sends pizzas to the make line, other food to appetizers and drinks to no kitchen printer', async () => {
    const s = await fire('PICKUP');
    const rows = await paper(s.id);
    expect(rows.map((r) => r.station)).toEqual(['Appetizers', 'Make line']);
    const [appetizers] = of(rows, 'Appetizers');
    const [make] = of(rows, 'Make line');
    for (const item of ['WINGS 5PC', 'HAM SANDWICH']) {
      expect(appetizers).toContain(item);
      expect(make).not.toContain(item);
    }
    // Q-78 (owner 2026-11-22): a salad is added up front, never printed in the kitchen.
    for (const text of [appetizers, make]) expect(text).not.toContain('SALAD');
    for (const item of ['LG CHEESE', 'LG HAWAIIAN']) {
      expect(make).toContain(item);
      expect(appetizers).not.toContain(item);
    }
    for (const text of [appetizers, make]) expect(text).not.toContain('2L COKE');
    // A pickup order has no driver's receipt.
    expect(of(rows, 'Drivers')).toEqual([]);
  });

  it('names a lunch special above its lines on each station that gets one, and on the driver receipt', async () => {
    // Wave 21: Personal pizza, salad and soda. The pizza goes to the make line; the salad and
    // the soda are added up front (Q-78, owner 2026-11-22) and print on no kitchen ticket.
    // The special's name heads its lines wherever one prints.
    const lines = [
      priced('lz', 'pizza_cheese', 'Personal Cheese Pizza', 814),
      priced('ls', 'salad', 'Single serving salad', 979),
      priced('lo', 'soda_16oz', '16 oz Bottled Soda', 269),
      priced('gb', 'garlic_bread', 'Garlic Bread', 399),
    ];
    const special = {
      id: 'combo:lunch_pizza_salad_soda:1',
      kind: 'COMBO' as const,
      label: 'Lunch special: Personal pizza, salad and soda',
      cents: -663,
      lineIds: ['lz', 'ls', 'lo'],
      requiresManager: false,
    };
    const sent = await fire('DELIVERY', lines, { adjustments: [special] });
    const rows = await paper(sent.id);
    const heading = 'LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA';
    const after = (text: string) => {
      const t = text.split('\n');
      return t[t.indexOf(heading) + 1];
    };
    const [make] = of(rows, 'Make line');
    expect(after(make ?? '')).toBe('1x Personal Cheese Pizza');
    const [appetizers] = of(rows, 'Appetizers');
    // The garlic bread is not in the special and the salad is not kitchen food: the
    // appetizers ticket has the bread and no special heading.
    expect(appetizers).toContain('1x Garlic Bread');
    expect(appetizers).not.toContain('salad');
    expect((appetizers ?? '').split('\n').filter((l) => l === heading)).toHaveLength(0);
    const [driver] = of(rows, 'Drivers');
    expect(after(driver ?? '')).toMatch(/^1x Personal Cheese Pizza +\$8\.14$/);
    expect(driver).toMatch(/Special saving +-\$6\.63/);
  });

  it("prints the driver's receipt for a delivery order, with the customer and what to collect", async () => {
    const s = await fire('DELIVERY');
    const rows = await paper(s.id);
    expect(rows.map((r) => r.station).sort()).toEqual(['Appetizers', 'Drivers', 'Make line']);
    const [driver] = of(rows, 'Drivers');
    expect(driver?.split('\n').slice(0, 5)).toEqual([
      'DRIVER RECEIPT',
      `DELIVERY #${String(s.displayNumber)}`,
      'ORDERED 18:05',
      'SENT 18:05',
      '-'.repeat(48),
    ]);
    for (const part of [
      'Dana Driverson',
      'PHONE (831) 555-0142',
      '12 Main St',
      'Watsonville, CA 95076',
      'DELIVERY NOTES: Gate code 1234',
      '1x 2L COKE',
      '1x LG CHEESE',
      '1x WINGS 5PC',
      // 2099 + 2599 + 899 + 979 + 1099 + 499 = 8174; + 700 delivery = 8874
      'TOTAL',
      '$88.74',
      'PAYMENT: UNPAID',
      'COLLECT $88.74',
      'ORDER NOTE: Call on arrival',
    ])
      expect(driver).toContain(part);
    // The customer's details are on this ticket only: not on a kitchen ticket, not stored
    // with the kitchen's copy of the order, never logged.
    for (const text of [...of(rows, 'Make line'), ...of(rows, 'Appetizers')]) {
      for (const personal of PERSONAL) expect(text).not.toContain(personal);
      for (const part of PHONE_PARTS) expect(text).not.toMatch(part);
    }
    const kitchenCopies = await db
      .selectFrom('production_events as e')
      .innerJoin('production_tickets as t', 't.id', 'e.ticket_id')
      .select('e.payload')
      .where('t.order_id', '=', s.id)
      .execute();
    for (const personal of PERSONAL) expect(JSON.stringify(kitchenCopies)).not.toContain(personal);
    for (const part of PHONE_PARTS) expect(JSON.stringify(kitchenCopies)).not.toMatch(part);
    for (const personal of PERSONAL) expect(JSON.stringify(logged)).not.toContain(personal);
    for (const part of PHONE_PARTS) expect(JSON.stringify(logged)).not.toMatch(part);
    // The same durable, idempotent queue as every ticket: one job per station and revision.
    const keys = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as st', 'st.id', 't.station_id')
      .select(['j.job_key', 'j.status', 'st.id as station'])
      .where('t.order_id', '=', s.id)
      .where('st.name', '=', 'Drivers')
      .execute();
    expect(keys).toEqual([
      {
        job_key: `${s.id}/${keys[0]!.station}/${String(s.revision)}`,
        status: 'QUEUED',
        station: keys[0]!.station,
      },
    ]);
  });

  it('prints a new copy only when what the driver reads changes, and a slip when cancelled', async () => {
    let s = await fire('DELIVERY');
    s = await change(s, [{ type: 'OrderReady' }], { fulfillmentStatus: 'READY' });
    expect(of(await paper(s.id), 'Drivers')).toHaveLength(1);
    // The customer gave a new address: kitchens get nothing, the driver a changed copy.
    const moved = { ...customer, address: { ...customer.address!, line1: '14 Main St' } };
    s = await change(s, [{ type: 'CustomerAssigned', customer: moved }], { customer: moved });
    let driver = of(await paper(s.id), 'Drivers');
    expect(driver).toHaveLength(2);
    expect(driver[1]?.split('\n')[0]).toBe('*** CHANGED: USE THIS ONE ***');
    expect(driver[1]).toContain('14 Main St');
    expect(of(await paper(s.id), 'Make line')).toHaveLength(1);
    s = await change(s, [{ type: 'OrderCancelled', reason: 'Customer called back' }], {
      fulfillmentStatus: 'CANCELLED',
    });
    driver = of(await paper(s.id), 'Drivers');
    expect(driver).toHaveLength(3);
    expect(driver[2]?.split('\n')[0]).toBe('*** CANCELLED: DO NOT DELIVER ***');
    for (const personal of PERSONAL) expect(driver[2]).not.toContain(personal);
    for (const part of PHONE_PARTS) expect(driver[2]).not.toMatch(part);
  });

  it('tells the driver when a delivery becomes a pickup', async () => {
    let s = await fire('DELIVERY');
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP' } }], {
      fulfillment: { type: 'PICKUP' },
    });
    const driver = of(await paper(s.id), 'Drivers');
    expect(driver).toHaveLength(2);
    expect(driver[1]?.split('\n')[0]).toBe('*** NO LONGER A DELIVERY ***');
    for (const personal of PERSONAL) expect(driver[1]).not.toContain(personal);
    for (const part of PHONE_PARTS) expect(driver[1]).not.toMatch(part);
  });

  it('never stops an order for a line with no route: its category station, else the first', async () => {
    // Sandwiches and salads lose their routes: a sandwich (kitchenStation make_line) goes to
    // the make line. Q-78 (owner 2026-11-22): a salad (kitchenStation none) is added up front,
    // so with no route it is on no kitchen ticket (was: the first station). The first-station
    // fallback for other food: the blank-kitchenStation test below.
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('target_id', 'in', ['sandwiches', 'salads'])
      .execute();
    const s = await fire('PICKUP');
    const rows = await paper(s.id);
    expect(of(rows, 'Make line')[0]).toContain('HAM SANDWICH');
    expect(rows.some((r) => r.text.includes('SALAD'))).toBe(false);
    expect(of(rows, 'Appetizers')[0]).not.toContain('HAM SANDWICH');
    // A drinks-only order goes to no kitchen printer and still goes through.
    const drinks = await fire('PICKUP', [priced('soda', 'soda_2l', '2L COKE', 499)]);
    expect(drinks.fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(await paper(drinks.id)).toEqual([]);
    // Delivered drinks still reach the driver.
    const delivered = await fire('DELIVERY', [priced('soda', 'soda_2l', '2L COKE', 499)]);
    expect(of(await paper(delivered.id), 'Drivers')[0]).toContain('1x 2L COKE');
  });

  it('refuses to send when routing was never set up (no route on any station)', async () => {
    await db.updateTable('routing_rules').set({ enabled: false }).execute();
    await expect(fire('PICKUP')).rejects.toThrow(/No kitchen station has a route/);
  });

  it("reprints the driver's receipt from the print manager with a REPRINT banner", async () => {
    const s = await fire('DELIVERY');
    const job = (await paper(s.id)).find((r) => r.station === 'Drivers')!;
    await db.updateTable('print_jobs').set({ status: 'SENT' }).where('id', '=', job.id).execute();
    const { jobId } = await new PrintManagerStore(db, clock, systemIdGen).act({
      locationId: loc,
      targetId: job.id,
      key: 'driver-reprint-1',
      reason: 'Driver lost it',
      actor,
      action: 'REPRINT',
    });
    const copy = await db
      .selectFrom('print_jobs')
      .select(['document', 'reprint_of', 'ticket_id'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow();
    expect(copy.reprint_of).toBe(job.id);
    expect(copy.ticket_id).not.toBeNull();
    const text = textPreview(copy.document as TicketDocument);
    expect(text.split('\n')[0]).toBe('** REPRINT **');
    expect(text).toContain('Dana Driverson');
  });

  // Review fix 1: a blank kitchenStation is not "drinks".
  it('sends an unrouted category with a blank kitchenStation to the first station; only drinks or "none" skip', async () => {
    const s = await fire(
      'PICKUP',
      [
        priced('calzone', 'calzone', 'CALZONE', 1299),
        priced('shirt', 'shirt', 'SHIRT', 2000),
        priced('soda', 'soda_2l', '2L COKE', 499),
      ],
      { menuVersionId: menu2 },
    );
    const rows = await paper(s.id);
    expect(rows.map((r) => r.station)).toEqual(['Appetizers']);
    expect(rows[0]?.text).toContain('1x CALZONE');
    expect(rows[0]?.text).not.toContain('SHIRT');
    expect(rows[0]?.text).not.toContain('2L COKE');
  });

  // Review fix 2: what to collect follows the hub's payment list.
  it('prints a new slip when a payment is recorded or undone before the driver leaves, never a stale one', async () => {
    let s = await fire('DELIVERY');
    const slips = async () => of(await paper(s.id), 'Drivers');
    expect((await slips())[0]).toContain('COLLECT $88.74');
    // Part of it on the shop's card terminal (a split): $50.00 credit, $38.74 still due.
    const part = await tenders().record(
      loc,
      {
        orderId: s.id,
        expectedRevision: s.revision,
        tender: 'CREDIT',
        amountCents: 5000,
        dueCents: 8874,
      },
      atCounter(),
    );
    expect(await paperDue(s.id)).toHaveLength(1);
    await runPaper(s.id);
    await runPaper(s.id); // the same command again: nothing more
    let printed = await slips();
    expect(printed).toHaveLength(2);
    expect(printed[1]?.split('\n')[0]).toBe('*** CHANGED: USE THIS ONE ***');
    expect(printed[1]).toContain('Paid credit');
    expect(printed[1]).toContain('$50.00');
    expect(printed[1]).toContain('COLLECT $38.74');
    // The rest on credit: nothing to collect.
    s = await current(s.id);
    const rest = await tenders().record(
      loc,
      {
        orderId: s.id,
        expectedRevision: s.revision,
        tender: 'CREDIT',
        amountCents: 3874,
        dueCents: 3874,
      },
      atCounter(),
    );
    await runPaper(s.id);
    printed = await slips();
    expect(printed).toHaveLength(3);
    expect(printed[2]).toContain('PAID: CREDIT');
    expect(printed[2]).toContain('NOTHING TO COLLECT');
    expect(printed[2]).not.toContain('COLLECT $');
    // That one was a mistake: undone, the driver collects $38.74 again.
    s = await current(s.id);
    await tenders().undo(
      loc,
      {
        paymentId: rest.paymentId,
        orderId: s.id,
        expectedRevision: s.revision,
        reason: 'WRONG_BUTTON',
      },
      asManager(),
    );
    await runPaper(s.id);
    printed = await slips();
    expect(printed).toHaveLength(4);
    expect(printed[3]).toContain('COLLECT $38.74');
    // A manager's reprint of the first slip says what is due now, not "COLLECT $88.74".
    const first = (await paper(s.id)).find((r) => r.station === 'Drivers')!;
    await db.updateTable('print_jobs').set({ status: 'SENT' }).where('id', '=', first.id).execute();
    const { jobId } = await new PrintManagerStore(db, clock, systemIdGen).act({
      locationId: loc,
      targetId: first.id,
      key: systemIdGen.next(),
      reason: 'Driver lost it',
      actor,
      action: 'REPRINT',
    });
    const copy = await db
      .selectFrom('print_jobs')
      .select('document')
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow();
    const reprint = textPreview(copy.document as TicketDocument);
    expect(reprint.split('\n')[0]).toBe('** REPRINT **');
    expect(reprint).toContain('COLLECT $38.74');
    expect(reprint).not.toContain('COLLECT $88.74');
    expect(part.paymentId).toBeDefined();
  });

  it('prints no new slip for a payment once the driver has left, nor for a refund on a completed order', async () => {
    let s = await fire('DELIVERY');
    s = await change(s, [{ type: 'OrderReady' }], { fulfillmentStatus: 'READY' });
    s = await change(s, [{ type: 'OrderOutForDelivery' }], {
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
    });
    const paid = await tenders().record(
      loc,
      { orderId: s.id, expectedRevision: s.revision, tender: 'CREDIT', amountCents: 8874 },
      atCounter(),
    );
    expect(await paperDue(s.id)).toHaveLength(0);
    s = await current(s.id);
    s = await change(s, [{ type: 'OrderDelivered' }], { fulfillmentStatus: 'DELIVERED' });
    s = await change(s, [{ type: 'OrderCompleted' }], { fulfillmentStatus: 'COMPLETED' });
    await new TenderRefundStore(db, clock, systemIdGen).refund(
      loc,
      {
        paymentId: paid.paymentId,
        orderId: s.id,
        expectedRevision: s.revision,
        amountCents: 500,
        reason: 'Cold pizza',
      },
      asManager(),
    );
    await runPaper(s.id);
    expect(await paperDue(s.id)).toHaveLength(0);
    expect(of(await paper(s.id), 'Drivers')).toHaveLength(1);
  });

  // Review fix 3: after the morning paper, the slip still follows the address.
  it('a scheduled delivery whose morning paper printed gets a changed slip for a new address, and a slip when it becomes a pickup', async () => {
    let s = await accept('DELIVERY', food, { scheduledAt: '2026-11-08T04:00:00Z' });
    const papers = new ScheduledPaperStore(db, clock, systemIdGen);
    await papers.openDay(loc, actor);
    await runPaper(s.id);
    let rows = await paper(s.id);
    expect(rows.map((r) => r.station).sort()).toEqual(['Appetizers', 'Drivers', 'Make line']);
    const moved = { ...customer, address: { ...customer.address!, line1: '77 New Rd' } };
    s = await change(s, [{ type: 'CustomerAssigned', customer: moved }], { customer: moved });
    await runPaper(s.id);
    rows = await paper(s.id);
    // The food did not change: no new kitchen paper; the driver gets the new address.
    expect(of(rows, 'Make line')).toHaveLength(1);
    expect(of(rows, 'Appetizers')).toHaveLength(1);
    const slips = of(rows, 'Drivers');
    expect(slips).toHaveLength(2);
    expect(slips[1]?.split('\n')[0]).toBe('*** CHANGED: USE THIS ONE ***');
    expect(slips[1]).toContain('77 New Rd');
    s = await change(
      s,
      [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'PICKUP', scheduledAt: s.fulfillment.scheduledAt! },
        },
      ],
      {
        fulfillment: { type: 'PICKUP', scheduledAt: s.fulfillment.scheduledAt! },
      },
    );
    await runPaper(s.id);
    const after = of(await paper(s.id), 'Drivers');
    expect(after).toHaveLength(3);
    expect(after[2]?.split('\n')[0]).toBe('*** NO LONGER A DELIVERY ***');
  });

  // Review fix 4: erasure reaches every stored slip, queued ones included.
  it('erasing the customer clears printed slips, their reprints and slips still waiting to print', async () => {
    let done = await fire('DELIVERY', food, { customer: erasedCustomer });
    const waiting = await fire('DELIVERY', food, { customer: erasedCustomer });
    const slip = (await paper(done.id)).find((r) => r.station === 'Drivers')!;
    await db.updateTable('print_jobs').set({ status: 'SENT' }).where('id', '=', slip.id).execute();
    const { jobId: copy } = await new PrintManagerStore(db, clock, systemIdGen).act({
      locationId: loc,
      targetId: slip.id,
      key: systemIdGen.next(),
      reason: 'Second copy',
      actor,
      action: 'REPRINT',
    });
    for (const id of [done.id, waiting.id]) {
      let o = await current(id);
      for (const [type, status] of [
        ['OrderReady', 'READY'],
        ['OrderOutForDelivery', 'OUT_FOR_DELIVERY'],
        ['OrderDelivered', 'DELIVERED'],
      ] as const)
        o = await change(o, [{ type }], { fulfillmentStatus: status });
      await tenders().record(
        loc,
        { orderId: id, expectedRevision: o.revision, tender: 'CREDIT', amountCents: 8874 },
        atCounter(),
      );
    }
    done = await current(done.id);
    await new PrivacyStore(db, clock, systemIdGen).erase({
      locationId: loc,
      customerId: erasedCustomer.customerId,
      reason: 'CUSTOMER_REQUEST',
      actor: { deviceId: actor.deviceId, employeeId: manager },
    });
    const jobs = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as st', 'st.id', 't.station_id')
      .select(['j.id', 'j.document', 'j.status', 'j.last_error', 'j.checked_outcome', 't.order_id'])
      .where('t.order_id', 'in', [done.id, waiting.id])
      .where('st.name', '=', 'Drivers')
      .execute();
    expect(jobs.map((j) => j.id)).toContain(copy);
    for (const job of jobs)
      for (const personal of ERASED) expect(JSON.stringify(job.document)).not.toContain(personal);
    const queued = jobs.find((j) => j.order_id === waiting.id)!;
    expect(queued).toMatchObject({
      status: 'FAILED',
      last_error: 'CUSTOMER_ERASED',
      checked_outcome: 'NOT_NEEDED',
    });
  });

  // Review fix 5: no slip is never silent, and never stops the order.
  it('sends a delivery with the Drivers station off and says so on the printer status', async () => {
    const health = () =>
      new PrinterHealthStore(db, clock, systemIdGen).summary(loc, { requireKitchenStation: true });
    expect((await health()).message).not.toContain("driver's receipt");
    await db
      .updateTable('kitchen_stations')
      .set({ enabled: false })
      .where('name', '=', 'Drivers')
      .execute();
    const s = await fire('DELIVERY');
    expect(s.fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(of(await paper(s.id), 'Drivers')).toEqual([]);
    const status = await health();
    expect(status.state).toBe('down');
    expect(status.message).toContain("1 delivery has no driver's receipt");
    // With both food stations off (a hub that does not refuse), the slip still prints.
    await db
      .updateTable('kitchen_stations')
      .set({ enabled: true })
      .where('name', '=', 'Drivers')
      .execute();
    await db
      .updateTable('kitchen_stations')
      .set({ enabled: false })
      .where('name', 'in', ['Make line', 'Appetizers'])
      .execute();
    const dev = new OrderStore(db, clock, systemIdGen);
    const draft = await accept('DELIVERY');
    const sent = await dev.revise(draft.id, draft.revision, {
      snapshot: { ...draft, revision: draft.revision + 1, fulfillmentStatus: 'IN_PRODUCTION' },
      events: [{ type: 'OrderFired' }],
      actor,
      occurredAt: clock.now(),
    });
    expect(of(await paper(sent.id), 'Drivers')).toHaveLength(1);
  });

  // Review fix 6.
  it('a repeat send of the same revision prints one slip; an item added after send prints a changed slip with the new total', async () => {
    const accepted = await accept('DELIVERY');
    const outcomes = await Promise.allSettled(
      [1, 2].map(() =>
        change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' }),
      ),
    );
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    let s = await current(accepted.id);
    expect(of(await paper(s.id), 'Drivers')).toHaveLength(1);
    const lines = [...food, priced('bread', 'garlic_bread', 'GARLIC BREAD', 399)];
    s = await change(
      s,
      [
        {
          type: 'LineAdded',
          line: {
            lineId: 'bread',
            itemId: 'garlic_bread',
            variantId: 'regular',
            quantity: 1,
            modifiers: [],
          },
        },
      ],
      { quote: quote(lines) },
    );
    const slips = of(await paper(s.id), 'Drivers');
    expect(slips).toHaveLength(2);
    expect(slips[1]?.split('\n')[0]).toBe('*** CHANGED: USE THIS ONE ***');
    expect(slips[1]).toContain('1x GARLIC BREAD');
    // 8874 + 399 = 9273
    expect(slips[1]).toContain('COLLECT $92.73');
  });

  it('never counts a driver slip as kitchen work (the promise-time load)', async () => {
    const drinks = await fire('DELIVERY', [priced('soda', 'soda_2l', '2L COKE', 499)]);
    expect(of(await paper(drinks.id), 'Drivers')).toHaveLength(1);
    const withIt = await store.activeKitchenOrderCount(loc);
    const without = await store.activeKitchenOrderCount(loc, drinks.id);
    expect(withIt).toBe(without);
  });

  // Second review, blocker: a slip newer than the kitchen paper must never hide a food change.
  const bread = priced('bread', 'garlic_bread', 'GARLIC BREAD', 399);
  // After a payment the hub refuses a new total without a payment adjustment: a free item.
  const freeBread = priced('bread', 'garlic_bread', 'GARLIC BREAD', 0);
  const addBread = (s: OrderSnapshot, line: PricedLine = bread) =>
    change(
      s,
      [
        {
          type: 'LineAdded',
          line: {
            lineId: 'bread',
            itemId: 'garlic_bread',
            variantId: 'regular',
            quantity: 1,
            modifiers: [],
          },
        },
      ],
      { quote: quote([...food, line]) },
    );
  const kinds = async (orderId: string, station: string) =>
    (
      await db
        .selectFrom('production_tickets as t')
        .innerJoin('kitchen_stations as st', 'st.id', 't.station_id')
        .select('t.kind')
        .where('t.order_id', '=', orderId)
        .where('st.name', '=', station)
        .orderBy('t.order_revision')
        .execute()
    ).map((t) => t.kind);
  const scheduledWithPaper = async () => {
    const s = await accept('DELIVERY', food, { scheduledAt: '2026-11-08T04:00:00Z' });
    await new ScheduledPaperStore(db, clock, systemIdGen).openDay(loc, actor);
    await runPaper(s.id);
    expect(of(await paper(s.id), 'Drivers')).toHaveLength(1);
    return s;
  };

  it('a scheduled delivery after its morning paper: an added item reaches the kitchen and the driver', async () => {
    let s = await scheduledWithPaper();
    s = await addBread(s);
    await runPaper(s.id);
    const rows = await paper(s.id);
    expect(await kinds(s.id, 'Appetizers')).toEqual(['ORIGINAL', 'MODIFIED']);
    expect(of(rows, 'Appetizers')[1]).toContain('ADD 1x GARLIC BREAD');
    const slips = of(rows, 'Drivers');
    expect(slips).toHaveLength(2);
    expect(slips[1]?.split('\n')[0]).toBe('*** CHANGED: USE THIS ONE ***');
    expect(slips[1]).toContain('1x GARLIC BREAD');
  });

  it('a scheduled delivery: a payment slip first, then an added item still reaches the kitchen', async () => {
    let s = await scheduledWithPaper();
    await tenders().record(
      loc,
      {
        orderId: s.id,
        expectedRevision: s.revision,
        tender: 'CREDIT',
        amountCents: 5000,
        dueCents: 8874,
      },
      atCounter(),
    );
    await runPaper(s.id);
    expect(of(await paper(s.id), 'Drivers')).toHaveLength(2);
    s = await addBread(await current(s.id), freeBread);
    await runPaper(s.id);
    expect(await kinds(s.id, 'Appetizers')).toEqual(['ORIGINAL', 'MODIFIED']);
    const slips = of(await paper(s.id), 'Drivers');
    expect(slips).toHaveLength(3);
    expect(slips[2]).toContain('1x GARLIC BREAD');
    expect(slips[2]).toContain('COLLECT $38.74'); // 8874 - 5000
  });

  it('the regular path: a payment slip, then an added item reaches the kitchen; no slip payload holds customer text', async () => {
    let s = await fire('DELIVERY');
    await tenders().record(
      loc,
      {
        orderId: s.id,
        expectedRevision: s.revision,
        tender: 'CREDIT',
        amountCents: 5000,
        dueCents: 8874,
      },
      atCounter(),
    );
    await runPaper(s.id);
    s = await addBread(await current(s.id), freeBread);
    expect(await kinds(s.id, 'Appetizers')).toEqual(['ORIGINAL', 'MODIFIED']);
    const slips = of(await paper(s.id), 'Drivers');
    expect(slips).toHaveLength(3);
    expect(slips[2]).toContain('1x GARLIC BREAD');
    expect(slips[2]).toContain('COLLECT $38.74');
    const payloads = await db
      .selectFrom('production_events as e')
      .innerJoin('production_tickets as t', 't.id', 'e.ticket_id')
      .innerJoin('kitchen_stations as st', 'st.id', 't.station_id')
      .select('e.payload')
      .where('t.order_id', '=', s.id)
      .where('st.name', '=', 'Drivers')
      .execute();
    expect(payloads).toHaveLength(3);
    for (const personal of PERSONAL) expect(JSON.stringify(payloads)).not.toContain(personal);
    for (const part of PHONE_PARTS) expect(JSON.stringify(payloads)).not.toMatch(part);
  });

  // Second review, recommended: a slip that cannot be built never stops kitchen paper.
  it('a slip that cannot be built leaves the kitchen paper printing and a failed job on the printer status', async () => {
    // A fee with no label: the receipt refuses it; the kitchen ticket never shows fees.
    const broken = (lines: PricedLine[]) => ({
      ...quote(lines),
      fees: [{ kind: 'DELIVERY' as const, label: '', cents: 700, taxable: false }],
    });
    const failed = () =>
      db
        .selectFrom('print_jobs')
        .select(['status', 'last_error', 'document', 'job_key'])
        .where('last_error', '=', 'DRIVER_SLIP_FAILED')
        .execute();
    // The morning paper.
    let s = await accept('DELIVERY', food, { scheduledAt: '2026-11-08T04:00:00Z' });
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], {
      quote: broken(food),
    });
    await new ScheduledPaperStore(db, clock, systemIdGen).openDay(loc, actor);
    await runPaper(s.id);
    let rows = await paper(s.id);
    expect(rows.map((r) => r.station)).toEqual(['Appetizers', 'Make line']);
    // A regular send.
    const draft = await accept('DELIVERY');
    const sent = await change(draft, [{ type: 'OrderFired' }], {
      fulfillmentStatus: 'IN_PRODUCTION',
      quote: broken(food),
    });
    rows = await paper(sent.id);
    expect(rows.map((r) => r.station)).toEqual(['Appetizers', 'Make line']);
    const jobs = await failed();
    expect(jobs).toHaveLength(2);
    for (const id of [s.id, sent.id])
      expect(jobs.some((j) => j.job_key.startsWith(`${id}/`))).toBe(true);
    for (const job of jobs) {
      expect(job.status).toBe('FAILED');
      expect(textPreview(job.document as TicketDocument).replaceAll('\n', ' ')).toContain(
        'COULD NOT BE PRINTED',
      );
      for (const personal of PERSONAL) expect(JSON.stringify(job.document)).not.toContain(personal);
      for (const part of PHONE_PARTS) expect(JSON.stringify(job.document)).not.toMatch(part);
    }
    const status = await new PrinterHealthStore(db, clock, systemIdGen).summary(loc);
    expect(status.state).toBe('down');
    expect(status.message).toContain('failed');
  });
});
