import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  Adjustment,
  ComplimentaryLine,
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

/**
 * Owner 2026-11-22 (Q-78): "the kitchen should only print items that are relevant to the
 * kitchen like pizza wings appetizers etc. Salads, sides, and discounts should only print on
 * delivery tickets or be on the screen up front". Cassidy's real menu: salads and sides are
 * marked `kitchenStation: "none"`, drinks are Beverages.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: kitchen/front routing tests skipped');
describe.skipIf(!base)('kitchen food on kitchen tickets, the rest at the counter', () => {
  let db: Db, store: OrderStore;
  const clock = fakeClock('2026-11-22T19:00:00Z');
  const loc = systemIdGen.next(),
    menu = systemIdGen.next(),
    customerId = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: null };
  let displayNumber = 300;
  const priced = (
    lineId: string,
    itemId: string,
    name: string,
    cents: number,
    quantity = 1,
    modifiers: PricedLine['kitchen']['modifiers'] = [],
  ): PricedLine => ({
    lineId,
    itemId,
    itemName: name,
    variantId: 'regular',
    variantName: 'Regular',
    sizeKey: 'regular',
    quantity,
    taxCategoryId: 'prepared_food',
    components: [],
    unitCents: cents,
    extendedCents: cents * quantity,
    discountCents: 0,
    taxableCents: cents * quantity,
    toppingCount: 0,
    kitchen: { name, modifiers },
  });
  const free = (
    ruleId: string,
    label: string,
    quantity: number,
    itemId?: string,
    sources?: ComplimentaryLine['sources'],
  ) =>
    ({
      ruleId,
      label,
      ...(itemId === undefined ? {} : { itemId }),
      quantity,
      declined: false,
      reasons: ['with the order'],
      ...(sources === undefined ? {} : { sources }),
    }) satisfies ComplimentaryLine;
  const PIZZA = priced('pizza', 'pizza_cheese', 'LG CHEESE PIZZA', 2099);
  const WINGS = priced('wings', 'wings_5', 'WINGS 5PC', 899);
  const SANDWICH = priced('sandwich', 'sandwich_ham', 'HAM SANDWICH', 1099);
  const SALAD = priced('salad', 'salad', 'SALAD', 979, 2, [
    { label: 'Ranch dressing', portion: 'WHOLE', action: 'ADD' },
  ]);
  const SIDE = priced('side', 'sd_ranch', 'SIDE OF RANCH', 75);
  const SODA = priced('soda', 'soda_2l', '2 LITER SODA', 499);
  /** As every quote stored before 2026-11-24 has it: a count, and no line named. */
  const RANCH = free('ranch', 'Ranch', 2);
  /** As the engine gives it since: 1 with 5 wings, on the wings line. */
  const WINGS_RANCH = free('ranch', 'Ranch', 1, undefined, [{ lineId: 'wings', quantity: 1 }]);
  /** On a pickup: the order's one on the pizza line, and the wings' one. */
  const PICKUP_RANCH = free('ranch', 'Ranch', 2, undefined, [
    { lineId: 'pizza', quantity: 1 },
    { lineId: 'wings', quantity: 1 },
  ]);
  const COUNTER = [
    { quantity: 2, name: 'SALAD', details: ['Ranch dressing'] },
    { quantity: 1, name: 'SIDE OF RANCH' },
    { quantity: 1, name: '2 LITER SODA' },
  ];
  const customer: OrderCustomer = {
    customerId,
    customerVersion: 1,
    name: 'Pat Pickup',
    phone: { id: systemIdGen.next(), label: '', number: '+18315550111', primary: true },
    address: {
      id: systemIdGen.next(),
      label: '',
      line1: '5 Elm St',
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
  interface Options {
    complimentary?: ComplimentaryLine[];
    adjustments?: Adjustment[];
    discountCents?: number;
  }
  function quote(lines: PricedLine[], options: Options = {}): QuoteOk {
    const subtotal = lines.reduce((n, l) => n + l.extendedCents, 0);
    const discount = options.discountCents ?? 0;
    return {
      ok: true,
      menuVersionId: menu,
      lines,
      adjustments: options.adjustments ?? [],
      fees: [],
      taxes: [],
      subtotalCents: subtotal,
      discountCents: discount,
      feeCents: 0,
      taxCents: 0,
      totalCents: subtotal - discount,
      explanation: [],
      complimentary: options.complimentary ?? [],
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
  async function fire(
    type: 'DELIVERY' | 'PICKUP',
    lines: PricedLine[],
    options: Options = {},
  ): Promise<OrderSnapshot> {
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
      quote: quote(lines, options),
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
      businessDate: '2026-11-22',
      submittedAt: clock.nowIso(),
    });
    return change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
  }
  /** Each station's paper for the order, oldest first, as text. */
  async function paper(orderId: string): Promise<{ station: string; text: string }[]> {
    const rows = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['s.name', 'j.document'])
      .where('t.order_id', '=', orderId)
      .orderBy('t.order_revision')
      .orderBy('s.sort')
      .execute();
    return rows.map((r) => ({ station: r.name, text: textPreview(r.document as TicketDocument) }));
  }
  const of = (rows: { station: string; text: string }[], station: string) =>
    rows.filter((r) => r.station === station).map((r) => r.text);
  /** What the kitchen screen reads: each kitchen ticket's stored order, as JSON. */
  async function screens(orderId: string): Promise<{ station: string; order: string }[]> {
    const rows = await db
      .selectFrom('production_events as e')
      .innerJoin('production_tickets as t', 't.id', 'e.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['s.name', 'e.payload'])
      .where('t.order_id', '=', orderId)
      .where('s.name', '!=', 'Drivers')
      .orderBy('t.order_revision')
      .execute();
    return rows.map((r) => ({
      station: r.name,
      order: JSON.stringify((r.payload as { order: unknown }).order),
    }));
  }
  /** Only these stations (and Drivers) are turned on. */
  async function only(...names: string[]): Promise<void> {
    await db.updateTable('kitchen_stations').set({ enabled: false }).execute();
    await db
      .updateTable('kitchen_stations')
      .set({ enabled: true })
      .where('name', 'in', [...names, 'Drivers'])
      .execute();
  }
  const summary = async (id: string) => (await store.list(loc)).find((o) => o.id === id);
  /** A manager's reprint of the order's first driver slip, as text. */
  async function reprintSlip(orderId: string): Promise<string[]> {
    const first = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select('j.id')
      .where('t.order_id', '=', orderId)
      .where('s.name', '=', 'Drivers')
      .where('j.reprint_of', 'is', null)
      .orderBy('t.order_revision')
      .executeTakeFirstOrThrow();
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
    return textPreview(copy.document as TicketDocument).split('\n');
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_kitchen_front'),
      max: 5,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'front',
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
        name: 'Front terminal',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    await db
      .insertInto('customers')
      .values({ id: customerId, location_id: loc, name: customer.name })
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
    const category = (id: string) => ({ type: 'CATEGORY' as const, id });
    await applyHardwareConfig(db, {
      locationId: loc,
      config: {
        printers: [
          printer('Kitchen printer', '192.0.2.61'),
          printer('Make printer', '192.0.2.62'),
          printer('Fryer printer', '192.0.2.63'),
          printer('Cold printer', '192.0.2.64'),
          printer('Drivers printer', '192.0.2.65'),
        ],
        stations: [
          // The likely first install: one kitchen printer taking ALL.
          { name: 'Kitchen', mode: 'PAPER', printer: 'Kitchen printer', routes: [{ type: 'ALL' }] },
          {
            name: 'Make line',
            mode: 'PAPER',
            printer: 'Make printer',
            routes: ['pizza', 'specialty_pizza', 'sandwiches'].map(category),
          },
          {
            name: 'Fryer',
            mode: 'PAPER',
            printer: 'Fryer printer',
            routes: [category('appetizers')],
          },
          // An owner who later wants salads made at a cold station, by the printer file only.
          { name: 'Cold', mode: 'PAPER', printer: 'Cold printer', routes: [category('salads')] },
          { name: 'Drivers', mode: 'PAPER', printer: 'Drivers printer', routes: [] },
        ],
      },
      ids: systemIdGen,
      now: clock.now(),
    });
    store = new OrderStore(db, clock, systemIdGen, { requireKitchenStation: true });
  });
  beforeEach(async () => {
    await db.updateTable('routing_rules').set({ enabled: true }).execute();
    await only('Kitchen');
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('ALL is all kitchen food: no salads, sides, drinks or free ranch on the kitchen ticket or screen', async () => {
    const s = await fire('PICKUP', [PIZZA, WINGS, SANDWICH, SALAD, SIDE, SODA], {
      complimentary: [PICKUP_RANCH],
    });
    const [kitchen, ...more] = of(await paper(s.id), 'Kitchen');
    expect(more).toEqual([]);
    for (const item of ['1x LG CHEESE PIZZA', '1x WINGS 5PC', '1x HAM SANDWICH'])
      expect(kitchen).toContain(item);
    for (const item of ['SALAD', 'RANCH', 'Ranch', '2 LITER SODA', 'FREE'])
      expect(kitchen).not.toContain(item);
    const [screen] = await screens(s.id);
    expect(JSON.parse(screen?.order ?? '{}')).toMatchObject({
      lines: [{ lineId: 'pizza' }, { lineId: 'wings' }, { lineId: 'sandwich' }],
      complimentary: [],
    });
    // Owner 2026-11-24: the board's counter list is what was bought; no free ranch on it.
    expect((await summary(s.id))?.counterItems).toEqual(COUNTER);
  });

  it('a route naming a front-of-house category still sends it there, and only there', async () => {
    await only('Kitchen', 'Cold');
    const s = await fire('PICKUP', [PIZZA, SALAD, SODA]);
    const rows = await paper(s.id);
    expect(of(rows, 'Cold')).toHaveLength(1);
    expect(of(rows, 'Cold')[0]).toContain('2x SALAD');
    expect(of(rows, 'Kitchen')[0]).not.toContain('SALAD');
    // Made at the cold station now: off the counter list; the soda stays on it.
    expect((await summary(s.id))?.counterItems).toEqual([{ quantity: 1, name: '2 LITER SODA' }]);
  });

  // Owner 2026-11-24: free items are named on the driver's receipt only. (Until then a free
  // item naming a menu item was printed where that item is made, on a ticket of its own if
  // need be, and every free item was on the counter list.)
  it('a free item is on no kitchen ticket and makes none, even one naming an item a station makes', async () => {
    await only('Make line', 'Fryer');
    const s = await fire('PICKUP', [PIZZA, SALAD], {
      complimentary: [
        RANCH,
        free('side_ranch', 'Side ranch', 1, 'sd_ranch'),
        // Bread sticks are fryer food; given free, they are still no fryer ticket.
        free('sticks', 'Bread Sticks', 1, 'breadsticks'),
      ],
    });
    const rows = await paper(s.id);
    expect(rows.map((r) => r.station)).toEqual(['Make line']);
    const [make] = of(rows, 'Make line');
    expect(make).toContain('1x LG CHEESE PIZZA');
    for (const word of ['FREE', 'Ranch', 'Bread Sticks']) expect(make).not.toContain(word);
    // The kitchen screens are told of none either.
    const shown = await screens(s.id);
    expect(shown.map((t) => t.station)).toEqual(['Make line']);
    expect(JSON.parse(shown[0]?.order ?? '{}')).toMatchObject({ complimentary: [] });
    // Nor is one on the counter list: only the salad, which was bought and is added up front.
    expect((await summary(s.id))?.counterItems).toEqual([
      { quantity: 2, name: 'SALAD', details: ['Ranch dressing'] },
    ]);
  });

  it('an order of salads and a soda makes no kitchen ticket and is not refused', async () => {
    const s = await fire('PICKUP', [SALAD, SODA]);
    expect(s.fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(await paper(s.id)).toEqual([]);
    expect(
      await store.hasKitchenFood(loc, menu, quote([SALAD, SODA], { complimentary: [RANCH] })),
    ).toBe(false);
    expect(await store.hasKitchenFood(loc, menu, quote([SALAD, WINGS]))).toBe(true);
    // Owner 2026-11-24: a free item is on no kitchen ticket, so it is not kitchen work: an
    // order with nothing else to make must not wait on a bump that cannot come.
    expect(
      await store.hasKitchenFood(
        loc,
        menu,
        quote([SALAD], { complimentary: [free('sticks', 'Bread Sticks', 1, 'breadsticks')] }),
      ),
    ).toBe(false);
    // Not refused when routing was never set up or no kitchen station is on: nothing goes there.
    await db.updateTable('routing_rules').set({ enabled: false }).execute();
    expect((await fire('PICKUP', [SALAD])).fulfillmentStatus).toBe('IN_PRODUCTION');
    await expect(fire('PICKUP', [PIZZA])).rejects.toThrow(/No kitchen station has a route/);
    await db.updateTable('routing_rules').set({ enabled: true }).execute();
    await only();
    expect((await fire('PICKUP', [SODA])).fulfillmentStatus).toBe('IN_PRODUCTION');
    await expect(fire('PICKUP', [PIZZA])).rejects.toThrow(/No kitchen station is turned on/);
  });

  // The free ranch here is as a quote stored before 2026-11-24 has it (no line named): it
  // prints in the block, marked FREE, as it did.
  it('a delivery of salads only: the driver slip, no kitchen ticket', async () => {
    const s = await fire('DELIVERY', [SALAD, SODA], { complimentary: [RANCH] });
    const rows = await paper(s.id);
    expect(rows.map((r) => r.station)).toEqual(['Drivers']);
    const slip = rows[0]?.text ?? '';
    const grab = slip.slice(slip.indexOf('ADD AT COUNTER'));
    expect(grab).toMatch(
      /^ADD AT COUNTER\n2x SALAD\n {2}Ranch dressing\n1x 2 LITER SODA\n2x Ranch \(FREE\)\n/,
    );
  });

  it("a delivery's free ranch prints under the wings that earned it, never in ADD AT COUNTER", async () => {
    const s = await fire('DELIVERY', [PIZZA, WINGS, SALAD, SIDE, SODA], {
      complimentary: [WINGS_RANCH],
    });
    const rows = await paper(s.id);
    const [slip] = of(rows, 'Drivers');
    const lines = (slip ?? '').split('\n');
    const wings = lines.findIndex((l) => /^1x WINGS 5PC +\$8\.99$/.test(l));
    expect(wings).toBeGreaterThan(0);
    // Under the wings, as an option line: no price, no "(FREE)"; then the next item.
    expect(lines[wings + 1]).toBe('  1x Ranch');
    expect(lines[wings + 2]).toMatch(/^2x SALAD +\$19\.58$/);
    expect(lines[wings - 1]).toMatch(/^1x LG CHEESE PIZZA +\$20\.99$/);
    const at = lines.indexOf('ADD AT COUNTER');
    expect(at).toBeGreaterThan(wings);
    expect(lines.slice(at + 1, lines.indexOf('-'.repeat(48), at))).toEqual([
      '2x SALAD',
      '  Ranch dressing',
      '1x SIDE OF RANCH',
      '1x 2 LITER SODA',
    ]);
    expect(slip).not.toContain('FREE');
    // The Ranch that was bought is a priced line, as before.
    expect(lines.some((l) => /^1x SIDE OF RANCH +\$0\.75$/.test(l))).toBe(true);
    // The only other "Ranch" is the salad's dressing: under the salad, and in the block.
    expect(lines.filter((l) => l.includes('Ranch'))).toEqual([
      '  1x Ranch',
      '  Ranch dressing',
      '  Ranch dressing',
    ]);
    // 2099 + 899 + 1958 + 75 + 499 = 5530: no free item is money.
    expect(slip).toMatch(/TOTAL +\$55\.30/);
    const [kitchen] = of(rows, 'Kitchen');
    expect(kitchen).not.toMatch(/Ranch|FREE|SALAD/);
    expect((await summary(s.id))?.counterItems).toEqual(COUNTER);
    // A manager's reprint is the same slip under its banner.
    const copy = await reprintSlip(s.id);
    expect(copy[0]).toBe('** REPRINT **');
    expect(copy.slice(copy.indexOf('DRIVER RECEIPT'))).toEqual(
      lines.slice(lines.indexOf('DRIVER RECEIPT')),
    );
  });

  it('wings and a pizza only: the ranch under the wings and no ADD AT COUNTER block at all', async () => {
    const s = await fire('DELIVERY', [PIZZA, WINGS], { complimentary: [WINGS_RANCH] });
    const [slip] = of(await paper(s.id), 'Drivers');
    const lines = (slip ?? '').split('\n');
    const wings = lines.findIndex((l) => l.startsWith('1x WINGS 5PC'));
    expect(lines.slice(wings, wings + 3)).toEqual([
      expect.stringMatching(/^1x WINGS 5PC +\$8\.99$/),
      '  1x Ranch',
      '-'.repeat(48),
    ]);
    expect(slip).not.toContain('ADD AT COUNTER');
    expect(slip).not.toContain('FREE');
    expect((await summary(s.id))?.counterItems).toBeUndefined();
  });

  it('a pickup of the same food shows free ranch on no paper, no screen and no counter list', async () => {
    const s = await fire('PICKUP', [PIZZA, WINGS], { complimentary: [PICKUP_RANCH] });
    const rows = await paper(s.id);
    expect(rows.map((r) => r.station)).toEqual(['Kitchen']);
    expect(rows[0]?.text).toContain('1x WINGS 5PC');
    expect(rows[0]?.text).not.toMatch(/Ranch|FREE/);
    for (const screen of await screens(s.id)) expect(screen.order).not.toMatch(/Ranch/);
    expect((await summary(s.id))?.counterItems).toBeUndefined();
    // The quote still says what the order earns: only what is shown changed.
    expect(s.quote.ok ? s.quote.complimentary : []).toEqual([PICKUP_RANCH]);
  });

  it('a change in the free items alone is no kitchen news; the driver gets a changed slip', async () => {
    let s = await fire('DELIVERY', [PIZZA, WINGS], { complimentary: [WINGS_RANCH] });
    expect(of(await paper(s.id), 'Drivers')[0]).toContain('  1x Ranch');
    // "No ranch" recorded afterwards (the phone agent still can): the food is the same.
    s = await change(s, [{ type: 'ComplimentaryChanged', ruleId: 'ranch', declined: true }], {
      quote: quote([PIZZA, WINGS], {
        complimentary: [{ ...WINGS_RANCH, quantity: 0, declined: true, sources: [] }],
      }),
    });
    const rows = await paper(s.id);
    expect(of(rows, 'Kitchen')).toHaveLength(1);
    expect(await screens(s.id)).toHaveLength(1);
    const slips = of(rows, 'Drivers');
    expect(slips).toHaveLength(2);
    expect(slips[1]?.split('\n')[0]).toBe('*** CHANGED: USE THIS ONE ***');
    expect(slips[1]).not.toContain('Ranch');
  });

  it('a reprint of a slip whose quote names no line still lists its free ranch, as it printed', async () => {
    const s = await fire('DELIVERY', [PIZZA, WINGS], { complimentary: [RANCH] });
    const [slip] = of(await paper(s.id), 'Drivers');
    const copy = await reprintSlip(s.id);
    expect(copy[0]).toBe('** REPRINT **');
    const at = copy.indexOf('ADD AT COUNTER');
    expect(copy.slice(at - 1, at + 3)).toEqual([
      '-'.repeat(48),
      'ADD AT COUNTER',
      '2x Ranch (FREE)',
      '-'.repeat(48),
    ]);
    expect(copy.slice(copy.indexOf('DRIVER RECEIPT'))).toEqual((slip ?? '').split('\n'));
  });

  // The quote here is as one stored before 2026-11-24 (its free ranch names no line).
  it("the driver's slip lists every line, the counter's under ADD AT COUNTER, with discounts and total", async () => {
    const manual: Adjustment = {
      id: 'manual:1',
      kind: 'MANUAL',
      label: 'Manager discount',
      cents: -500,
      lineIds: [],
      requiresManager: true,
    };
    const s = await fire('DELIVERY', [PIZZA, WINGS, SALAD, SIDE, SODA], {
      complimentary: [RANCH],
      adjustments: [manual],
      discountCents: 500,
    });
    const rows = await paper(s.id);
    const [slip] = of(rows, 'Drivers');
    const lines = (slip ?? '').split('\n');
    const at = lines.indexOf('ADD AT COUNTER');
    expect(at).toBeGreaterThan(0);
    // Every line with its price, as before.
    for (const item of [
      /^1x LG CHEESE PIZZA +\$20\.99$/,
      /^1x WINGS 5PC +\$8\.99$/,
      /^2x SALAD +\$19\.58$/,
      /^1x SIDE OF RANCH +\$0\.75$/,
      /^1x 2 LITER SODA +\$4\.99$/,
    ])
      expect(lines.slice(0, at).some((l) => item.test(l))).toBe(true);
    // Then what to grab at the counter: front-of-house lines and the free ranch only.
    const grab = lines.slice(at + 1, lines.indexOf('-'.repeat(48), at));
    expect(grab).toEqual([
      '2x SALAD',
      '  Ranch dressing',
      '1x SIDE OF RANCH',
      '1x 2 LITER SODA',
      '2x Ranch (FREE)',
    ]);
    expect(slip).toMatch(/Discounts +-\$5\.00/);
    expect(slip).toMatch(/TOTAL +\$50\.30/);
    // The kitchen ticket has only the pizza and wings.
    const [kitchen] = of(rows, 'Kitchen');
    expect(kitchen).not.toContain('SALAD');
    expect(kitchen).not.toContain('Ranch');
  });

  it('kitchen tickets and the kitchen screen show no coupon, discount or price', async () => {
    const coupon: Adjustment = {
      id: 'coupon:lg2off',
      kind: 'COUPON',
      code: 'LG2OFF',
      label: '$2.00 off a Large pizza',
      cents: -200,
      lineIds: ['pizza'],
      requiresManager: false,
    };
    const manual: Adjustment = {
      id: 'manual:1',
      kind: 'MANUAL',
      label: 'Make-good for a late order',
      cents: -300,
      lineIds: [],
      requiresManager: true,
    };
    const s = await fire('PICKUP', [PIZZA, WINGS], {
      adjustments: [coupon, manual],
      discountCents: 500,
    });
    const [kitchen] = of(await paper(s.id), 'Kitchen');
    expect(kitchen).toContain('1x LG CHEESE PIZZA');
    for (const word of ['$', 'LG2OFF', 'off', 'OFF', 'Make-good', 'iscount', 'DISCOUNT', 'TOTAL'])
      expect(kitchen).not.toContain(word);
    const [screen] = await screens(s.id);
    for (const word of ['LG2OFF', 'off a Large', 'Make-good', 'Cents', 'adjustments', 'discount'])
      expect(screen?.order).not.toContain(word);
  });

  it('a change touching only front-of-house lines makes no kitchen ticket; the counter list updates', async () => {
    let s = await fire('PICKUP', [PIZZA]);
    expect(of(await paper(s.id), 'Kitchen')).toHaveLength(1);
    expect((await summary(s.id))?.counterItems).toBeUndefined();
    // A salad and the free ranch added while the pizza is in the oven.
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], {
      quote: quote([PIZZA, SALAD], { complimentary: [RANCH] }),
    });
    expect(of(await paper(s.id), 'Kitchen')).toHaveLength(1);
    expect(await screens(s.id)).toHaveLength(1);
    // Owner 2026-11-24: the free ranch is not on the counter list.
    expect((await summary(s.id))?.counterItems).toEqual([
      { quantity: 2, name: 'SALAD', details: ['Ranch dressing'] },
    ]);
    // Wings added: the kitchen gets a MODIFIED ticket with the wings only.
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], {
      quote: quote([PIZZA, SALAD, WINGS], { complimentary: [RANCH] }),
    });
    const kitchen = of(await paper(s.id), 'Kitchen');
    expect(kitchen).toHaveLength(2);
    expect(kitchen[1]).toContain('*** MODIFIED ***');
    expect(kitchen[1]).toContain('ADD 1x WINGS 5PC');
    expect(kitchen[1]).not.toContain('SALAD');
    expect(kitchen[1]).not.toContain('Ranch');
  });

  it('the counter list is for orders not yet finished only', async () => {
    let s = await fire('PICKUP', [SALAD, SODA]);
    expect((await summary(s.id))?.counterItems).toEqual([
      { quantity: 2, name: 'SALAD', details: ['Ranch dressing'] },
      { quantity: 1, name: '2 LITER SODA' },
    ]);
    s = await change(s, [{ type: 'OrderReady' }], { fulfillmentStatus: 'READY' });
    expect((await summary(s.id))?.counterItems).toHaveLength(2);
    s = await change(s, [{ type: 'OrderPickedUp' }], { fulfillmentStatus: 'PICKED_UP' });
    expect((await summary(s.id))?.counterItems).toBeUndefined();
  });
});
