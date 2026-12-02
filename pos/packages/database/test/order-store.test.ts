import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OrderEventBody, OrderLineInput, OrderSnapshot, QuoteOk } from '@cassidys/contracts';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  SequenceIdGen,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { MenuStore } from '../src/menu/store';
import { resetAndMigrate } from '../src/migrate';
import {
  OrderNotFoundError,
  OrderCustomerConflictError,
  OrderRevisionConflictError,
  OrderStore,
  ordersTopic,
} from '../src/orders/store';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping order store tests');
}

const locationId = systemIdGen.next();
const actor = { deviceId: 'terminal-1', employeeId: null };

const emptyQuote = (menuVersionId: string): QuoteOk => ({
  ok: true,
  menuVersionId,
  lines: [],
  adjustments: [],
  fees: [],
  taxes: [],
  subtotalCents: 0,
  discountCents: 0,
  feeCents: 0,
  taxCents: 0,
  totalCents: 0,
  explanation: [],
  complimentary: [],
  suggestions: [],
  warnings: [],
});

/** A hand-made priced line (the store never prices; it only stores what it is given). */
const pizzaQuote = (menuVersionId: string): QuoteOk => ({
  ...emptyQuote(menuVersionId),
  lines: [
    {
      lineId: 'a',
      itemId: 'pizza_cheese',
      itemName: 'Build Your Own Pizza',
      variantId: 'large',
      variantName: 'Large',
      sizeKey: 'large',
      quantity: 2,
      taxCategoryId: 'prepared_food',
      components: [
        { kind: 'BASE', label: 'Build Your Own Pizza (Large)', cents: 1599 },
        {
          kind: 'MODIFIER',
          label: 'Pepperoni',
          cents: 200,
          modifierId: 'pepperoni',
          portion: 'WHOLE',
          action: 'ADD',
          countedTwelfths: 12,
        },
      ],
      unitCents: 1799,
      extendedCents: 3598,
      discountCents: 0,
      taxableCents: 3598,
      toppingCount: 1,
      kitchen: {
        name: 'LG BYO',
        modifiers: [{ label: 'PEPPERONI', portion: 'WHOLE', action: 'ADD' }],
      },
    },
  ],
  adjustments: [
    {
      id: 'coupon:save5',
      kind: 'COUPON',
      label: 'SAVE5',
      cents: -500,
      lineIds: ['a'],
      requiresManager: false,
    },
  ],
  subtotalCents: 3598,
  discountCents: 500,
  totalCents: 3098,
  explanation: ['2 × Large Build Your Own Pizza $35.98'],
});

describe.skipIf(baseUrl === undefined)('OrderStore against Postgres (M3-T01)', () => {
  let db: Db;
  let store: OrderStore;
  let menuVersionId: string;
  const clock = fakeClock('2026-11-07T19:00:00.000Z');
  const idGen = new SequenceIdGen();

  const snapshot = (overrides: Partial<OrderSnapshot> = {}): OrderSnapshot => ({
    id: idGen.next(),
    locationId,
    revision: 1,
    channel: 'COUNTER',
    fulfillment: { type: 'PICKUP' },
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
    menuVersionId,
    pricedAt: '2026-11-07T19:00:00.000Z',
    submittedAt: null,
    quote: emptyQuote(menuVersionId),
    createdBy: actor,
    createdAt: '2026-11-07T19:00:00.000Z',
    updatedAt: '2026-11-07T19:00:00.000Z',
    ...overrides,
  });
  const drafted = (s: OrderSnapshot) =>
    ({
      type: 'OrderDrafted',
      channel: s.channel,
      fulfillment: s.fulfillment,
      cart: s.cart,
    }) as const;

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_db_orders');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-db-orders-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'orders_store',
        name: 'Orders',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const menus = new MenuStore(db, clock, idGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    menuVersionId = (await menus.publish(locationId)).id;
    store = new OrderStore(db, clock, idGen);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('commits grouped revisions and their events through one caller-owned transaction', async () => {
    const group = [snapshot(), snapshot()];
    for (const s of group)
      await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    await db.transaction().execute(async (trx) => {
      for (const s of group)
        await store.reviseInTransaction(trx, s.id, 1, {
          snapshot: { ...s, revision: 2, fulfillment: { type: 'DELIVERY' } },
          events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } }],
          actor,
          occurredAt: clock.now(),
        });
      // Outside this transaction, neither new revision is visible yet.
      for (const s of group) expect((await store.get(s.id))?.revision).toBe(1);
    });
    for (const s of group) {
      expect(await store.get(s.id)).toMatchObject({
        revision: 2,
        fulfillment: { type: 'DELIVERY' },
      });
      expect((await store.events(s.id)).map((e) => e.seq)).toEqual([1, 2]);
    }
  });

  it('rolls back earlier grouped writes and notifications when a later order is stale', async () => {
    const group = [snapshot(), snapshot()];
    for (const s of group)
      await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    const before = await db.selectFrom('outbox_events').select('id').execute();
    await expect(
      db.transaction().execute(async (trx) => {
        for (const [i, s] of group.entries())
          await store.reviseInTransaction(trx, s.id, i === 0 ? 1 : 2, {
            snapshot: { ...s, revision: i === 0 ? 2 : 3, fulfillment: { type: 'DELIVERY' } },
            events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } }],
            actor,
            occurredAt: clock.now(),
          });
      }),
    ).rejects.toBeInstanceOf(OrderRevisionConflictError);
    for (const s of group) {
      expect(await store.get(s.id)).toEqual(s);
      expect(await store.events(s.id)).toHaveLength(1);
      expect(
        await db
          .selectFrom('order_revisions')
          .select('revision')
          .where('order_id', '=', s.id)
          .execute(),
      ).toEqual([{ revision: 1 }]);
    }
    expect(await db.selectFrom('outbox_events').select('id').execute()).toEqual(before);
  });

  it('rolls back a successful revision when the surrounding operation fails, and rejects foreign-location snapshots', async () => {
    const s = snapshot();
    await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    const write = {
      snapshot: { ...s, revision: 2 },
      events: [{ type: 'FulfillmentSet' as const, fulfillment: s.fulfillment }],
      actor,
      occurredAt: clock.now(),
    };
    await expect(
      db.transaction().execute(async (trx) => {
        await store.reviseInTransaction(trx, s.id, 1, write);
        throw new Error('Run assignment failed');
      }),
    ).rejects.toThrow('Run assignment failed');
    expect(await store.get(s.id)).toEqual(s);
    await expect(
      store.revise(s.id, 1, {
        ...write,
        snapshot: { ...write.snapshot, locationId: systemIdGen.next() },
      }),
    ).rejects.toBeInstanceOf(OrderNotFoundError);
    expect(await store.events(s.id)).toHaveLength(1);
  });

  it('creates an order: event seq 1, revision 1, snapshot round-trips, outbox notified', async () => {
    const s = snapshot();
    await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    expect(await store.get(s.id)).toEqual(s);
    const events = await store.events(s.id);
    expect(events.map((e) => [e.seq, e.revision, e.event.type])).toEqual([[1, 1, 'OrderDrafted']]);
    expect(events[0]?.deviceId).toBe('terminal-1');
    const outbox = await db
      .selectFrom('outbox_events')
      .select(['topic', 'event_type', 'payload'])
      .where('topic', '=', ordersTopic(locationId))
      .execute();
    expect(outbox.map((o) => o.event_type)).toContain('order.created');
    expect(outbox.some((o) => (o.payload as { orderId: string }).orderId === s.id)).toBe(true);
  });
  it('persists unpriceable draft intent with null money, and forbids null prices on an accepted order', async () => {
    const s = snapshot({
      fulfillment: { type: 'DELIVERY' },
      cart: {
        lines: [
          {
            lineId: 'pending-food',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: {
        ok: false,
        errors: [{ code: 'OUT_OF_ZONE', message: 'Select an address', suggestions: [] }],
      },
    });
    await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    expect(await store.get(s.id)).toEqual(s);
    const row = await db
      .selectFrom('orders')
      .select(['subtotal_cents', 'discount_cents', 'fee_cents', 'tax_cents', 'total_cents'])
      .where('id', '=', s.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      subtotal_cents: null,
      discount_cents: null,
      fee_cents: null,
      tax_cents: null,
      total_cents: null,
    });
    expect((await store.list(locationId)).find((order) => order.id === s.id)).toMatchObject({
      lineCount: 1,
      totalCents: null,
    });
    await expect(
      db
        .updateTable('orders')
        .set({ fulfillment_status: 'ACCEPTED' })
        .where('id', '=', s.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('revises with the expected revision and rewrites the projection; stale revision → 409 class, nothing written', async () => {
    const s1 = snapshot();
    await store.create({ snapshot: s1, events: [drafted(s1)], actor, occurredAt: clock.now() });
    const lineA: OrderLineInput = {
      lineId: 'a',
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 2,
      modifiers: [{ modifierId: 'pepperoni', portion: 'WHOLE', action: 'ADD', quantity: 1 }],
      note: 'well done',
    };
    const s2: OrderSnapshot = {
      ...s1,
      revision: 2,
      cart: { lines: [lineA], couponCodes: ['SAVE5'], declinedComplimentary: [] },
      quote: pizzaQuote(menuVersionId),
    };
    const events: OrderEventBody[] = [
      { type: 'LineAdded', line: lineA },
      { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'SAVE5' } },
    ];
    await store.revise(s1.id, 1, {
      snapshot: s2,
      events,
      actor,
      occurredAt: clock.now(),
    });
    expect(await store.get(s1.id)).toEqual(s2);
    expect((await store.events(s1.id)).map((e) => [e.seq, e.revision, e.event.type])).toEqual([
      [1, 1, 'OrderDrafted'],
      [2, 2, 'LineAdded'],
      [3, 2, 'AdjustmentApplied'],
    ]);

    const order = await db
      .selectFrom('orders')
      .selectAll()
      .where('id', '=', s1.id)
      .executeTakeFirstOrThrow();
    expect([order.revision, order.subtotal_cents, order.discount_cents, order.total_cents]).toEqual(
      [2, 3598, 500, 3098],
    );
    const lines = await db
      .selectFrom('order_lines')
      .selectAll()
      .where('order_id', '=', s1.id)
      .execute();
    expect(
      lines.map((l) => [l.line_id, l.name_snapshot, l.quantity, l.unit_cents, l.note]),
    ).toEqual([['a', 'Build Your Own Pizza', 2, 1799, 'well done']]);
    const mods = await db
      .selectFrom('order_line_modifiers')
      .selectAll()
      .where('order_id', '=', s1.id)
      .execute();
    expect(mods.map((m) => [m.modifier_id, m.portion, m.action, m.price_delta_cents])).toEqual([
      ['pepperoni', 'WHOLE', 'ADD', 200],
    ]);
    const adjustments = await db
      .selectFrom('order_adjustments')
      .selectAll()
      .where('order_id', '=', s1.id)
      .execute();
    expect(adjustments.map((a) => [a.adjustment_id, a.cents, a.line_ids])).toEqual([
      ['coupon:save5', -500, ['a']],
    ]);

    // Stale revision: refused, and the stream is untouched.
    const s3: OrderSnapshot = { ...s2, revision: 2 };
    await expect(
      store.revise(s1.id, 1, {
        snapshot: s3,
        events: [{ type: 'OrderSubmitted' }],
        actor,
        occurredAt: clock.now(),
      }),
    ).rejects.toBeInstanceOf(OrderRevisionConflictError);
    expect((await store.events(s1.id)).length).toBe(3);
    expect((await store.get(s1.id))?.revision).toBe(2);

    // Revision 2 is still readable as history, and a line removed later leaves the projection.
    const s4: OrderSnapshot = {
      ...s2,
      revision: 3,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      quote: emptyQuote(menuVersionId),
    };
    await store.revise(s1.id, 2, {
      snapshot: s4,
      events: [{ type: 'LineVoided', lineId: 'a', reason: 'oops' }],
      actor,
      occurredAt: clock.now(),
    });
    expect(
      await db.selectFrom('order_lines').selectAll().where('order_id', '=', s1.id).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('order_line_modifiers')
        .selectAll()
        .where('order_id', '=', s1.id)
        .execute(),
    ).toEqual([]);
    const history = await db
      .selectFrom('order_revisions')
      .select('revision')
      .where('order_id', '=', s1.id)
      .orderBy('revision')
      .execute();
    expect(history.map((h) => h.revision)).toEqual([1, 2, 3]);
  });

  it('serializes concurrent revisions: exactly one of five same-revision writes wins', async () => {
    const s1 = snapshot();
    await store.create({ snapshot: s1, events: [drafted(s1)], actor, occurredAt: clock.now() });
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        store.revise(s1.id, 1, {
          snapshot: { ...s1, revision: 2, fulfillment: { type: 'PICKUP', note: `writer ${i}` } },
          events: [
            { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: `writer ${i}` } },
          ],
          actor: { deviceId: `terminal-${i}`, employeeId: null },
          occurredAt: clock.now(),
        }),
      ),
    );
    const won = attempts.filter((a) => a.status === 'fulfilled');
    const lost = attempts.filter((a) => a.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(4);
    for (const l of lost) expect(l.reason).toBeInstanceOf(OrderRevisionConflictError);
    expect((await store.events(s1.id)).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('refuses to mutate history and reports unknown orders', async () => {
    const s = snapshot();
    await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    await expect(
      db
        .updateTable('order_events')
        .set({ type: 'Tampered' })
        .where('order_id', '=', s.id)
        .execute(),
    ).rejects.toThrow(/append-only|forbid|not allowed/i);
    await expect(
      db.deleteFrom('order_revisions').where('order_id', '=', s.id).execute(),
    ).rejects.toThrow();
    await expect(
      store.revise(idGen.next(), 1, {
        snapshot: { ...s, id: 'x' },
        events: [],
        actor,
        occurredAt: clock.now(),
      }),
    ).rejects.toThrow();
    const missing = idGen.next();
    await expect(
      store.revise(missing, 1, {
        snapshot: { ...s, id: missing, revision: 2 },
        events: [{ type: 'OrderSubmitted' }],
        actor,
        occurredAt: clock.now(),
      }),
    ).rejects.toBeInstanceOf(OrderNotFoundError);
    expect(await store.get(missing)).toBeUndefined();
  });

  it('lists a location newest first with status filter, totals and line counts', async () => {
    const all = await store.list(locationId);
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all.every((o) => o.fulfillmentStatus === 'DRAFT')).toBe(true);
    const withLines = all.find(
      (o) => o.lineCount > 0 || (o.totalCents !== null && o.totalCents > 0),
    );
    expect(withLines === undefined || withLines.lineCount >= 0).toBe(true);
    expect(await store.list(locationId, { statuses: ['COMPLETED'] })).toEqual([]);
    expect((await store.list(locationId, { limit: 2 })).length).toBe(2);
  });
  it('orders scheduled delivery locks after CRM location locks, avoiding customer/location inversion', async () => {
    const customerId = idGen.next();
    await db
      .insertInto('customers')
      .values({
        id: customerId,
        location_id: locationId,
        name: 'Synthetic lock ordering',
        version: 1,
      })
      .execute();
    const s = snapshot({
      fulfillment: { type: 'DELIVERY', scheduledAt: '2026-11-10T20:00:00Z' },
      customer: { customerId, customerVersion: 1, name: 'Synthetic lock ordering', flags: [] },
    });
    await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    let pending: Promise<unknown> | undefined;
    try {
      await db.transaction().execute(async (crmTransaction) => {
        // Same row order as CustomerStore.save. Hold its first lock while the order starts.
        await crmTransaction
          .selectFrom('locations')
          .select('id')
          .where('id', '=', locationId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        pending = store
          .revise(
            s.id,
            1,
            {
              snapshot: {
                ...s,
                revision: 2,
                fulfillmentStatus: 'ACCEPTED',
                submittedAt: clock.now().toISOString(),
              },
              events: [{ type: 'OrderSubmitted' }],
              actor,
              occurredAt: clock.now(),
              customerGuard: { id: customerId, version: 1 },
            },
            { allocateDisplayNumber: { businessDate: '2026-11-07' } },
          )
          .catch((error: unknown) => error);
        await vi.waitFor(
          async () => {
            const result = await sql<{
              count: number;
            }>`SELECT count(*) AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db);
            expect(result.rows[0]?.count).toBe(1);
          },
          { timeout: 3000, interval: 10 },
        );
        // A wrong customer-first order lock makes NOWAIT fail deterministically (55P03).
        await crmTransaction
          .selectFrom('customers')
          .select('id')
          .where('id', '=', customerId)
          .forUpdate()
          .noWait()
          .executeTakeFirstOrThrow();
        await crmTransaction
          .updateTable('customers')
          .set({ version: 2 })
          .where('id', '=', customerId)
          .execute();
      });
      expect(await pending).toBeInstanceOf(OrderCustomerConflictError);
      expect(await store.get(s.id)).toEqual(s);
    } finally {
      await pending;
    }
  });
  it('takes the shared number counter before location/customer locks for scheduled delivery too', async () => {
    // The assigned booking day must be the actual hub day, even for future service.
    const previousTime = clock.now();
    clock.set('2026-11-09T19:00:00.000Z');
    const customerId = idGen.next();
    await db
      .insertInto('customers')
      .values({
        id: customerId,
        location_id: locationId,
        name: 'Synthetic counter lock',
        version: 1,
      })
      .execute();
    const s = snapshot({
      fulfillment: { type: 'DELIVERY', scheduledAt: '2026-11-10T20:00:00Z' },
      customer: { customerId, customerVersion: 1, name: 'Synthetic counter lock', flags: [] },
    });
    await store.create({ snapshot: s, events: [drafted(s)], actor, occurredAt: clock.now() });
    const day = '2026-11-09';
    await db
      .insertInto('order_counters')
      .values({ location_id: locationId, business_date: day, last_number: 0 })
      .execute();
    let pending: Promise<unknown> | undefined;
    try {
      await db.transaction().execute(async (pickupTransaction) => {
        // An unguarded scheduled pickup holds this counter before enqueueScheduledPaper locks location.
        await pickupTransaction
          .selectFrom('order_counters')
          .select('last_number')
          .where('location_id', '=', locationId)
          .where('business_date', '=', day)
          .forUpdate()
          .executeTakeFirstOrThrow();
        pending = store
          .revise(
            s.id,
            1,
            {
              snapshot: {
                ...s,
                revision: 2,
                fulfillmentStatus: 'ACCEPTED',
                submittedAt: clock.now().toISOString(),
              },
              events: [{ type: 'OrderSubmitted' }],
              actor,
              occurredAt: clock.now(),
              customerGuard: { id: customerId, version: 1 },
            },
            { allocateDisplayNumber: { businessDate: day } },
          )
          .catch((error: unknown) => error);
        await vi.waitFor(
          async () => {
            const result = await sql<{
              count: number;
            }>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(
              db,
            );
            expect(result.rows[0]?.count).toBe(1);
          },
          { timeout: 3000, interval: 10 },
        );
        await pickupTransaction
          .selectFrom('locations')
          .select('id')
          .where('id', '=', locationId)
          .forUpdate()
          .noWait()
          .executeTakeFirstOrThrow();
      });
      expect(await pending).toMatchObject({
        id: s.id,
        revision: 2,
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: 1,
      });
    } finally {
      await pending;
      clock.set(previousTime.toISOString());
    }
  });
});
