import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MenuDocumentSchema,
  QuoteOkSchema,
  type OrderEventBody,
  type OrderSnapshot,
  type PricedLine,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  testDatabaseBaseUrl,
  fakeClock,
  placeholderMenuInput,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OrderStore } from '../src/orders/store';
import { PrintJobStore } from '../src/production/print-jobs';
import { KitchenStore } from '../src/production/kitchen';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { textPreview, type TicketDocument } from '@cassidys/printing';
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: production routing tests skipped');
describe.skipIf(!base)('atomic production routing', () => {
  let db: Db, store: OrderStore;
  const clock = fakeClock('2026-11-07T19:00:00Z');
  const loc = systemIdGen.next(),
    menu = systemIdGen.next(),
    make = systemIdGen.next(),
    expo = systemIdGen.next(),
    primary = systemIdGen.next(),
    backup = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: null };
  let displayNumber = 142;
  function line(lineId: string, itemId: string, name: string): PricedLine {
    return {
      lineId,
      itemId,
      itemName: name,
      variantId: 'large',
      variantName: 'Large',
      sizeKey: 'large',
      quantity: 1,
      taxCategoryId: 'prepared_food',
      components: [],
      unitCents: 100,
      extendedCents: 100,
      discountCents: 0,
      taxableCents: 100,
      toppingCount: 0,
      kitchen: { name, modifiers: [] },
    };
  }
  async function draft(): Promise<OrderSnapshot> {
    const s: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: loc,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus: 'DRAFT',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menu,
      pricedAt: clock.nowIso(),
      submittedAt: null,
      quote: {
        ok: true,
        menuVersionId: menu,
        lines: [line('pizza', 'pizza_cheese', 'LG PIZZA'), line('wings', 'wings', 'WINGS')],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 200,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 200,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
    };
    return store.create({
      snapshot: s,
      events: [
        { type: 'OrderDrafted', channel: s.channel, fulfillment: s.fulfillment, cart: s.cart },
      ],
      actor,
      occurredAt: clock.now(),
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
  const fire = async () => {
    const s = await draft();
    const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-07',
    });
    return change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
  };
  const tickets = (id: string) =>
    db
      .selectFrom('production_tickets')
      .selectAll()
      .where('order_id', '=', id)
      .orderBy('order_revision')
      .execute();
  const jobs = (id: string) =>
    db
      .selectFrom('print_jobs')
      .innerJoin('production_tickets', 'production_tickets.id', 'print_jobs.ticket_id')
      .select(['print_jobs.id', 'printer_id', 'document', 'job_key', 'production_tickets.kind'])
      .where('order_id', '=', id)
      .orderBy('order_revision')
      .execute();
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_routing'),
      max: 5,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'routing',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        // These tests read the CANCELLED paper, so this shop prints it (D-4a: off by default,
        // see cancel-tickets.test.ts).
        settings: JSON.stringify({ cancelTickets: true }),
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: loc,
        kind: 'TERMINAL',
        name: 'Routing test',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    await db
      .insertInto('menu_versions')
      .values({
        id: menu,
        location_id: loc,
        version: 1,
        document: JSON.stringify(MenuDocumentSchema.parse(placeholderMenuInput(loc))),
        checksum: 'test',
        published_by: null,
        notes: null,
      })
      .execute();
    for (const id of [primary, backup])
      await db
        .insertInto('printers')
        .values({
          id,
          location_id: loc,
          name: id,
          profile: 'escpos',
          transport: 'TCP',
          host: '127.0.0.1',
          queue_name: null,
          enabled: true,
        })
        .execute();
    await db
      .insertInto('kitchen_stations')
      .values([
        {
          id: make,
          location_id: loc,
          name: 'Make',
          mode: 'BOTH',
          primary_printer_id: primary,
          backup_printer_id: backup,
          enabled: true,
          sort: 1,
        },
        {
          id: expo,
          location_id: loc,
          name: 'Expo',
          mode: 'KDS',
          primary_printer_id: null,
          backup_printer_id: null,
          enabled: true,
          sort: 2,
        },
      ])
      .execute();
    await db
      .insertInto('routing_rules')
      .values([
        {
          id: systemIdGen.next(),
          location_id: loc,
          station_id: make,
          target_type: 'CATEGORY',
          target_id: 'pizza',
        },
        {
          id: systemIdGen.next(),
          location_id: loc,
          station_id: make,
          target_type: 'ITEM',
          target_id: 'pizza_cheese',
        },
        {
          id: systemIdGen.next(),
          location_id: loc,
          station_id: expo,
          target_type: 'ALL',
          target_id: null,
        },
      ])
      .execute();
    store = new OrderStore(db, clock, systemIdGen);
  });
  beforeEach(async () => {
    await db.updateTable('printers').set({ enabled: true, columns: 48 }).execute();
    await db.updateTable('routing_rules').set({ enabled: true }).execute();
    await db.updateTable('kitchen_stations').set({ enabled: true }).execute();
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('serves station-scoped price-free snapshots and publishes station topics', async () => {
    const s = await fire();
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const makeQueue = await kitchen.queue(loc, make);
    const expoQueue = await kitchen.queue(loc, expo);
    expect(
      makeQueue.tickets.find((t) => t.orderId === s.id)?.order.lines.map((l) => l.lineId),
    ).toEqual(['pizza']);
    expect(expoQueue.tickets.find((t) => t.orderId === s.id)?.order.lines).toHaveLength(2);
    expect(JSON.stringify(makeQueue)).not.toMatch(/Cents|unitPrice|subtotal/);
    const events = await db
      .selectFrom('outbox_events')
      .select(['topic', 'payload'])
      .where('event_type', '=', 'production.changed')
      .execute();
    expect(
      events
        .filter((e) => (e.payload as { orderId: string }).orderId === s.id)
        .map((e) => e.topic)
        .sort(),
    ).toEqual([`kitchen.${make}`, `kitchen.${expo}`].sort());
    await expect(kitchen.queue(systemIdGen.next(), make)).rejects.toThrow(/not found/i);
  });
  it('bumps and recalls atomically with events, versions and durable replay', async () => {
    const s = await fire();
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const ticket = (await tickets(s.id)).find((t) => t.station_id === make)!;
    const input = {
      locationId: loc,
      ticketId: ticket.id,
      action: 'BUMP' as const,
      expectedVersion: 1,
      key: 'bump-1',
      actor,
    };
    expect(await kitchen.act(input)).toMatchObject({
      ticketId: ticket.id,
      status: 'DONE',
      version: 2,
    });
    expect(await kitchen.act(input)).toMatchObject({
      ticketId: ticket.id,
      status: 'DONE',
      version: 2,
    });
    await expect(kitchen.act({ ...input, action: 'RECALL' })).rejects.toThrow(/key/i);
    await expect(kitchen.act({ ...input, key: 'other' })).rejects.toThrow(/version/i);
    expect(
      await kitchen.act({ ...input, action: 'RECALL', expectedVersion: 2, key: 'recall' }),
    ).toMatchObject({ status: 'QUEUED', version: 3 });
    const events = await db
      .selectFrom('production_events')
      .select(['seq', 'type', 'device_id'])
      .where('ticket_id', '=', ticket.id)
      .orderBy('seq')
      .execute();
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'FIRED'],
      [2, 'BUMPED'],
      [3, 'RECALLED'],
    ]);
    expect(events[1]?.device_id).toBe(actor.deviceId);
    expect((await tickets(s.id)).find((t) => t.station_id === expo)?.status).toBe('QUEUED');
    expect((await store.get(s.id))?.fulfillmentStatus).toBe('IN_PRODUCTION');
  });
  it('permits one concurrent bump and rejects stale, cancelled or superseded work', async () => {
    const s = await fire();
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const ticket = (await tickets(s.id)).find((t) => t.station_id === make)!;
    const input = {
      locationId: loc,
      ticketId: ticket.id,
      action: 'BUMP' as const,
      expectedVersion: 1,
      key: 'parallel-a',
      actor,
    };
    const attempts = await Promise.allSettled([
      kitchen.act(input),
      kitchen.act({ ...input, key: 'parallel-b' }),
    ]);
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const changed = await change(
      s,
      [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'New note' } }],
      { fulfillment: { type: 'PICKUP', note: 'New note' } },
    );
    const current = (await kitchen.queue(loc, make)).tickets.filter((t) => t.orderId === s.id);
    expect(current).toHaveLength(1);
    expect(current[0]?.kind).toBe('MODIFIED');
    await expect(
      kitchen.act({ ...input, key: 'stale', expectedVersion: 2, action: 'RECALL' }),
    ).rejects.toThrow(/superseded/i);
    await change(changed, [{ type: 'OrderCancelled', reason: 'test' }], {
      fulfillmentStatus: 'CANCELLED',
    });
    const cancelled = (await kitchen.queue(loc, make)).tickets.find((t) => t.orderId === s.id)!;
    expect(cancelled.status).toBe('CANCELLED');
    await expect(
      kitchen.act({
        ...input,
        key: 'cancelled',
        ticketId: cancelled.id,
        expectedVersion: cancelled.version,
      }),
    ).rejects.toThrow(/cancelled/i);
  });
  it('starts work and counts only the latest unbumped snapshot without crossing locations', async () => {
    const s = await fire();
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const revised = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], {
      quote: {
        ...QuoteOkSchema.parse(s.quote),
        lines: [
          {
            ...QuoteOkSchema.parse(s.quote).lines[0]!,
            quantity: 3,
            kitchen: { name: 'KDS COUNT TEST', modifiers: [] },
          },
        ],
      },
    });
    const q = await kitchen.queue(loc, make);
    const ticket = q.tickets.find((t) => t.orderId === revised.id)!;
    expect(q.allDay.find((l) => l.label === 'KDS COUNT TEST')?.quantity).toBe(3);
    const input = {
      locationId: loc,
      ticketId: ticket.id,
      expectedVersion: 1,
      action: 'START' as const,
      key: 'start-test',
      actor,
    };
    await expect(kitchen.act({ ...input, locationId: systemIdGen.next() })).rejects.toThrow(
      /not found/i,
    );
    await expect(kitchen.act({ ...input, action: 'RECALL' })).rejects.toThrow(/state/i);
    expect(await kitchen.act(input)).toMatchObject({ status: 'IN_PROGRESS', version: 2 });
    await kitchen.act({ ...input, action: 'BUMP', expectedVersion: 2, key: 'bump-count' });
    expect(
      (await kitchen.queue(loc, make)).allDay.find((l) => l.label === 'KDS COUNT TEST'),
    ).toBeUndefined();
  });
  it('fires one ticket per matching station, deduplicates overlapping rules and queues paper only for paper modes', async () => {
    const s = await fire();
    const rows = await tickets(s.id);
    expect(rows).toHaveLength(2);
    const makeTicket = rows.find((r) => r.station_id === make)!;
    expect(
      (
        await db
          .selectFrom('production_items')
          .selectAll()
          .where('ticket_id', '=', makeTicket.id)
          .execute()
      ).map((i) => i.line_id),
    ).toEqual(['pizza']);
    const printed = await jobs(s.id);
    expect(printed).toHaveLength(1);
    expect(printed[0]?.job_key).toBe(`${s.id}/${make}/3`);
    const preview = textPreview(printed[0]!.document as TicketDocument);
    expect(preview).toContain('LG PIZZA');
    expect(preview).not.toContain('WINGS');
    expect(preview).not.toContain('$');
    expect(
      await db
        .selectFrom('production_events')
        .selectAll()
        .where('ticket_id', '=', makeTicket.id)
        .execute(),
    ).toHaveLength(1);
  });
  it('emits only changed work on revisions and ignores lifecycle-only/price-only changes', async () => {
    let s = await fire();
    s = await change(s, [{ type: 'OrderReady' }], { fulfillmentStatus: 'READY' });
    expect(await tickets(s.id)).toHaveLength(2);
    const quote = {
      ...QuoteOkSchema.parse(s.quote),
      lines: QuoteOkSchema.parse(s.quote).lines.map((l) =>
        l.lineId === 'pizza' ? { ...l, quantity: 2 } : l,
      ),
    };
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], { quote });
    const printed = await jobs(s.id);
    expect(printed).toHaveLength(2);
    const preview = textPreview(printed[1]!.document as TicketDocument);
    expect(preview).toContain('MODIFIED');
    expect(preview).toContain('REMOVE 1x LG PIZZA');
    expect(preview).toContain('ADD 2x LG PIZZA');
    expect(preview).not.toContain('WINGS');
    await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], {
      quote: { ...QuoteOkSchema.parse(s.quote), totalCents: 999 },
    });
    expect(await tickets(s.id)).toHaveLength(4);
  });
  // Risk R-08 (playbook KT-05): a change after the kitchen started must be seen. A changed
  // ticket is acknowledged ("Got it", the START action, recorded with who) before it can be
  // bumped; an original ticket bumps straight from the queue as before.
  it('needs a changed ticket acknowledged before it can be bumped', async () => {
    let s = await fire();
    const quote = {
      ...QuoteOkSchema.parse(s.quote),
      lines: QuoteOkSchema.parse(s.quote).lines.map((l) =>
        l.lineId === 'pizza' ? { ...l, quantity: 2 } : l,
      ),
    };
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], { quote });
    const changed = (await tickets(s.id)).find(
      (t) => t.station_id === make && t.kind === 'MODIFIED',
    )!;
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const base = { locationId: loc, ticketId: changed.id, actor };
    await expect(
      kitchen.act({ ...base, action: 'BUMP', expectedVersion: 1, key: 'r08-bump' }),
    ).rejects.toThrow(/changed.*Got it/);
    expect(
      await kitchen.act({ ...base, action: 'START', expectedVersion: 1, key: 'r08-ack' }),
    ).toMatchObject({ status: 'IN_PROGRESS', version: 2 });
    expect(
      await kitchen.act({ ...base, action: 'BUMP', expectedVersion: 2, key: 'r08-bump-2' }),
    ).toMatchObject({ status: 'DONE' });
  });
  it('cancels every previously routed station even if a routing rule was disabled', async () => {
    const s = await fire();
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('station_id', '=', make)
      .execute();
    await change(s, [{ type: 'OrderCancelled', reason: 'Mistake' }], {
      fulfillmentStatus: 'CANCELLED',
    });
    const rows = await tickets(s.id);
    expect(rows.filter((r) => r.kind === 'CANCELLED')).toHaveLength(2);
    expect(rows.every((r) => r.status === 'CANCELLED')).toBe(true);
    expect(textPreview((await jobs(s.id))[1]!.document as TicketDocument)).toContain('CANCELLED');
  });
  it('routes failed-delivery cancellation to the kitchen without changing a paid balance', async () => {
    let s = await fire();
    s = await change(s, [{ type: 'OrderOutForDelivery' }], {
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
      paymentStatus: 'PAID',
    });
    const runId = systemIdGen.next();
    s = await change(s, [{ type: 'OrderDeliveryFailed', runId, reason: 'No answer' }]);
    expect(await tickets(s.id)).toHaveLength(2);
    const cancelled = await change(
      s,
      [{ type: 'OrderDeliveryCancelled', runId, reason: 'Manager cancelled' }],
      {
        fulfillmentStatus: 'CANCELLED',
      },
    );
    expect(cancelled).toMatchObject({ paymentStatus: 'PAID', quote: s.quote });
    const rows = await tickets(s.id);
    expect(rows.filter((r) => r.kind === 'CANCELLED')).toHaveLength(2);
    expect(rows.every((r) => r.status === 'CANCELLED')).toBe(true);
    expect(textPreview((await jobs(s.id))[1]!.document as TicketDocument)).toContain('CANCELLED');
  });
  it('keeps manager-confirmed ready food out of production when retry routing has changed', async () => {
    let s = await fire();
    s = await change(s, [{ type: 'OrderOutForDelivery' }], {
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
    });
    const runId = systemIdGen.next();
    s = await change(s, [{ type: 'OrderDeliveryFailed', runId, reason: 'No answer' }]);
    const beforeTickets = await tickets(s.id),
      beforeJobs = await jobs(s.id);
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('location_id', '=', loc)
      .execute();
    const ready = await change(
      s,
      [{ type: 'OrderDeliveryRetryAuthorized', runId, reason: 'Food confirmed ready' }],
      {
        fulfillmentStatus: 'READY',
      },
    );
    expect(ready.fulfillmentStatus).toBe('READY');
    expect(await tickets(s.id)).toEqual(beforeTickets);
    expect(await jobs(s.id)).toEqual(beforeJobs);
  });
  it('books a card refund without touching the kitchen, whatever the routing is now (M6-T09)', async () => {
    const refund = (s: OrderSnapshot) =>
      change(
        s,
        [
          {
            type: 'OrderCardRefunded',
            refundId: systemIdGen.next(),
            paymentId: systemIdGen.next(),
            amountCents: 100,
            refundedCents: 100,
            capturedCents: 100,
          },
        ],
        { paymentStatus: 'REFUNDED' },
      );
    // Routing switched off since the order fired: the refund must still be recorded.
    const off = await fire();
    const ticketsBefore = await tickets(off.id),
      jobsBefore = await jobs(off.id);
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('location_id', '=', loc)
      .execute();
    expect((await refund(off)).paymentStatus).toBe('REFUNDED');
    expect(await tickets(off.id)).toEqual(ticketsBefore);
    expect(await jobs(off.id)).toEqual(jobsBefore);
    // Routing moved to another station: no "remove" and "remake" tickets for a refund.
    await db.updateTable('routing_rules').set({ enabled: true }).execute();
    const moved = await fire();
    const movedTickets = await tickets(moved.id),
      movedJobs = await jobs(moved.id);
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('station_id', '=', make)
      .execute();
    await refund(moved);
    expect(await tickets(moved.id)).toEqual(movedTickets);
    expect(await jobs(moved.id)).toEqual(movedJobs);
  });
  it('does not print scheduled food again when the paper worker runs after retry authorization', async () => {
    let s = await draft();
    s = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillment: { type: 'DELIVERY', scheduledAt: clock.nowIso() },
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-07',
    });
    await store.openKitchenDay(loc, actor);
    await store.releaseScheduledPaper(loc, s.id);
    expect(await jobs(s.id)).toHaveLength(1);
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }]);
    await store.releaseScheduledPaper(loc, s.id);
    expect(await jobs(s.id)).toHaveLength(1);
    s = await change(s, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
    s = await change(s, [{ type: 'OrderOutForDelivery' }], {
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
    });
    const runId = systemIdGen.next();
    s = await change(s, [{ type: 'OrderDeliveryFailed', runId, reason: 'No answer' }]);
    const beforeTickets = await tickets(s.id),
      beforeJobs = await jobs(s.id);
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('location_id', '=', loc)
      .execute();
    s = await change(s, [{ type: 'OrderDeliveryRetryAuthorized', runId, reason: 'Ready' }], {
      fulfillmentStatus: 'READY',
    });
    await store.releaseScheduledPaper(loc, s.id);
    await store.releaseScheduledPaper(loc, s.id);
    s = await change(s, [{ type: 'OrderOutForDelivery' }], {
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
    });
    await store.releaseScheduledPaper(loc, s.id);
    expect(await tickets(s.id)).toEqual(beforeTickets);
    expect(await jobs(s.id)).toEqual(beforeJobs);
    await db
      .updateTable('routing_rules')
      .set({ enabled: true })
      .where('location_id', '=', loc)
      .execute();
    const fulfillment = { ...s.fulfillment, note: 'Kitchen correction after retry' };
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment }], { fulfillment });
    await store.releaseScheduledPaper(loc, s.id);
    expect(await jobs(s.id)).toHaveLength(beforeJobs.length + 1);
    expect(textPreview((await jobs(s.id)).at(-1)!.document as TicketDocument)).toContain(
      'Kitchen correction after retry',
    );
    await change(s, [{ type: 'OrderDeliveryCancelled', runId, reason: 'Manager cancelled' }], {
      fulfillmentStatus: 'CANCELLED',
    });
    await store.releaseScheduledPaper(loc, s.id);
    expect(
      (await tickets(s.id))
        .filter((t) => t.purpose === 'SCHEDULED_PAPER')
        .every((t) => t.status === 'CANCELLED'),
    ).toBe(true);
  });
  it('uses the enabled backup when the primary is explicitly disabled', async () => {
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', primary).execute();
    const s = await fire();
    expect((await jobs(s.id))[0]?.printer_id).toBe(backup);
  });
  // Owner 2026-11-14 (wave20 w67): "a line with no rule must still never stop an order".
  it('sends a line with no route to the first station instead of stopping the order', async () => {
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('station_id', '=', expo)
      .execute();
    const s = await fire();
    expect(s.fulfillmentStatus).toBe('IN_PRODUCTION');
    // Wings (kitchenStation "fryer", no such station) go to Make, the first station.
    const made = await tickets(s.id);
    expect(made.map((t) => t.station_id)).toEqual([make]);
    expect(textPreview((await jobs(s.id))[0]!.document as TicketDocument)).toContain('1x WINGS');
  });
  it('rejects routing that was never set up and rolls back the order revision and all production work', async () => {
    await db.updateTable('routing_rules').set({ enabled: false }).execute();
    const s = await draft();
    const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: 142,
    });
    await expect(
      change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' }),
    ).rejects.toThrow(/routing/i);
    expect((await store.get(s.id))?.revision).toBe(2);
    expect(await tickets(s.id)).toHaveLength(0);
    expect(await jobs(s.id)).toHaveLength(0);
  });
  it('competing fire attempts produce one revision, one job and one ticket per station', async () => {
    const s = await draft();
    const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: 142,
    });
    const outcomes = await Promise.allSettled(
      [1, 2].map(() =>
        change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' }),
      ),
    );
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(await tickets(s.id)).toHaveLength(2);
    expect(await jobs(s.id)).toHaveLength(1);
  });
  it('preserves dev ordering when no stations have been configured', async () => {
    await db.updateTable('kitchen_stations').set({ enabled: false }).execute();
    const s = await fire();
    expect(await tickets(s.id)).toHaveLength(0);
  });
  // Risk R-01 (playbook KT-01): on a live hub, sending food nowhere is refused, and the
  // order stays accepted so it can be sent again once a station is turned on.
  it('refuses to fire on a live hub with no station turned on, and fires once one is', async () => {
    const live = new OrderStore(db, clock, systemIdGen, { requireKitchenStation: true });
    await db.updateTable('kitchen_stations').set({ enabled: false }).execute();
    const s = await draft();
    const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-07',
    });
    const firing = {
      snapshot: {
        ...accepted,
        revision: accepted.revision + 1,
        fulfillmentStatus: 'IN_PRODUCTION' as const,
      },
      events: [{ type: 'OrderFired' as const }],
      actor,
      occurredAt: clock.now(),
    };
    await expect(live.revise(accepted.id, accepted.revision, firing)).rejects.toThrow(
      /No kitchen station is turned on/,
    );
    expect((await live.get(accepted.id))?.fulfillmentStatus).toBe('ACCEPTED');
    expect(await tickets(accepted.id)).toHaveLength(0);
    // Accepting an order without sending it to the kitchen is never blocked.
    const other = await draft();
    await expect(
      live.revise(other.id, other.revision, {
        snapshot: {
          ...other,
          revision: other.revision + 1,
          fulfillmentStatus: 'ACCEPTED',
          displayNumber: displayNumber++,
          businessDate: '2026-11-07',
        },
        events: [{ type: 'OrderSubmitted' }],
        actor,
        occurredAt: clock.now(),
      }),
    ).resolves.toMatchObject({ fulfillmentStatus: 'ACCEPTED' });
    // Cancelling an order that never reached the kitchen is never blocked either.
    const accepted2 = (await live.get(other.id))!;
    await expect(
      live.revise(accepted2.id, accepted2.revision, {
        snapshot: {
          ...accepted2,
          revision: accepted2.revision + 1,
          fulfillmentStatus: 'CANCELLED',
        },
        events: [{ type: 'OrderCancelled', reason: 'customer left' }],
        actor,
        occurredAt: clock.now(),
      }),
    ).resolves.toMatchObject({ fulfillmentStatus: 'CANCELLED' });
    await db.updateTable('kitchen_stations').set({ enabled: true }).execute();
    await live.revise(accepted.id, accepted.revision, firing);
    expect((await tickets(accepted.id)).length).toBeGreaterThan(0);
  });
  it('reroutes a queued job to the configured backup once, reflows narrow paper and audits the reason', async () => {
    const s = await fire();
    const job = (await jobs(s.id))[0]!;
    await db.updateTable('printers').set({ columns: 16 }).where('id', '=', backup).execute();
    const request = {
      jobId: job.id,
      locationId: loc,
      key: 'reroute-1',
      reason: 'Kitchen paper out',
      actor,
      now: clock.now(),
      auditId: systemIdGen.next(),
    };
    const queue = new PrintJobStore(db);
    await queue.rerouteToBackup(request);
    await queue.rerouteToBackup({ ...request, auditId: systemIdGen.next() });
    const changed = (await jobs(s.id))[0]!;
    expect(changed.id).toBe(job.id);
    expect(changed.printer_id).toBe(backup);
    const doc = changed.document as TicketDocument;
    expect(doc.columns).toBe(16);
    expect(doc.lines.every((l) => l.text.length * l.scale <= 16)).toBe(true);
    expect(
      await db
        .selectFrom('audit_logs')
        .selectAll()
        .where('action', '=', 'PRINT_REROUTED')
        .where('target_id', '=', job.id)
        .execute(),
    ).toHaveLength(1);
    await expect(queue.rerouteToBackup({ ...request, reason: 'different' })).rejects.toThrow(
      /idempotency/i,
    );
  });
  it('refuses rerouting a potentially delivered job', async () => {
    const s = await fire();
    const job = (await jobs(s.id))[0]!;
    for (const status of ['SENDING', 'UNKNOWN', 'SENT'] as const) {
      await db.updateTable('print_jobs').set({ status }).where('id', '=', job.id).execute();
      await expect(
        new PrintJobStore(db).rerouteToBackup({
          jobId: job.id,
          locationId: loc,
          key: status,
          reason: 'test',
          actor,
          now: clock.now(),
          auditId: systemIdGen.next(),
        }),
      ).rejects.toThrow(/queued/i);
    }
    expect((await jobs(s.id))[0]?.printer_id).toBe(primary);
  });
  it('sends removed work to its previous station and sends note-only changes', async () => {
    let s = await fire();
    const quote = {
      ...QuoteOkSchema.parse(s.quote),
      lines: QuoteOkSchema.parse(s.quote).lines.filter((l) => l.lineId !== 'pizza'),
    };
    s = await change(s, [{ type: 'LineVoided', lineId: 'pizza', reason: 'Changed mind' }], {
      quote,
    });
    const printed = await jobs(s.id);
    expect(textPreview(printed[1]!.document as TicketDocument)).toContain('REMOVE 1x LG PIZZA');
    const fulfillment = { ...s.fulfillment, note: 'ALLERGY: NUTS' };
    await change(s, [{ type: 'FulfillmentSet', fulfillment }], { fulfillment });
    expect(textPreview((await jobs(s.id))[2]!.document as TicketDocument)).toContain(
      'ALLERGY: NUTS',
    );
  });
  it('rolls back tickets already inserted if the paper station has no printer', async () => {
    await db
      .updateTable('kitchen_stations')
      .set({ primary_printer_id: null, backup_printer_id: null })
      .where('id', '=', make)
      .execute();
    try {
      const s = await draft();
      const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: displayNumber++,
      });
      await expect(
        change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' }),
      ).rejects.toThrow(/no printer/i);
      expect(await tickets(s.id)).toHaveLength(0);
      expect((await store.get(s.id))?.revision).toBe(2);
    } finally {
      await db
        .updateTable('kitchen_stations')
        .set({ primary_printer_id: primary, backup_printer_id: backup })
        .where('id', '=', make)
        .execute();
    }
  });
  it.each(['disabled', 'added'] as const)(
    'records payment without consulting changed kitchen routing (%s)',
    async (changeKind) => {
      let s = await fire();
      s = await change(s, [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } }], {
        fulfillment: { type: 'DELIVERY' },
      });
      s = await change(s, [{ type: 'OrderReady' }], { fulfillmentStatus: 'READY' });
      const beforeTickets = await tickets(s.id),
        beforeJobs = await jobs(s.id);
      if (changeKind === 'disabled')
        await db
          .updateTable('routing_rules')
          .set({ enabled: false })
          .where('location_id', '=', loc)
          .execute();
      else {
        const id = systemIdGen.next();
        await db
          .insertInto('kitchen_stations')
          .values({
            id,
            location_id: loc,
            name: 'New paper route',
            mode: 'BOTH',
            primary_printer_id: primary,
            backup_printer_id: backup,
            enabled: true,
          })
          .execute();
        await db
          .insertInto('routing_rules')
          .values({
            id: systemIdGen.next(),
            location_id: loc,
            station_id: id,
            target_type: 'ALL',
            target_id: null,
          })
          .execute();
      }
      await new ConfirmedCardStore(db, clock, systemIdGen).record(
        loc,
        {
          status: 'CAPTURED',
          orderId: s.id,
          expectedRevision: s.revision,
          providerAccountId: 'synthetic',
          providerRef: systemIdGen.next(),
          amountCents: 200,
          tipCents: 35,
          capturedAt: clock.nowIso(),
        },
        { actor: { ...actor, employeeId: systemIdGen.next() } },
      );
      expect(await store.get(s.id)).toMatchObject({
        paymentStatus: 'PAID',
        fulfillmentStatus: 'READY',
        quote: s.quote,
      });
      expect(await tickets(s.id)).toEqual(beforeTickets);
      expect(await jobs(s.id)).toEqual(beforeJobs);
    },
  );
  it('prints recipe ounces on the kitchen ticket when recipes are loaded (Q-67)', async () => {
    await db
      .insertInto('recipe_portions')
      .values([
        {
          location_id: loc,
          recipe_key: 'byo',
          ingredient_key: 'Dough',
          size_key: 'large',
          position: 0,
          milli_ounces: 21000,
        },
        {
          location_id: loc,
          recipe_key: 'byo',
          ingredient_key: 'Cheese',
          size_key: 'large',
          position: 1,
          milli_ounces: 6000,
        },
      ])
      .execute();
    try {
      const s = await draft();
      const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
        cart: {
          lines: [
            {
              lineId: 'pizza',
              itemId: 'pizza_cheese',
              variantId: 'large',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
          declinedComplimentary: [],
        },
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: displayNumber++,
        businessDate: '2026-11-07',
      });
      const fired = await change(accepted, [{ type: 'OrderFired' }], {
        fulfillmentStatus: 'IN_PRODUCTION',
      });
      const printed = await jobs(fired.id);
      const preview = textPreview(printed[0]!.document as TicketDocument);
      // The tag lists the cheese in the amount column and leaves the dough out (owner's SP-1 tag).
      expect(preview).toMatch(/^ {4}6\.00 CHEESE$/m);
      expect(preview).not.toMatch(/Dough/i);
    } finally {
      await db.deleteFrom('recipe_portions').where('location_id', '=', loc).execute();
    }
  });
  it('the kitchen screen reads only open or recent tickets and shows the same as reading them all', async () => {
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const hoursAgo = (h: number) => new Date(clock.now().getTime() - h * 3600000);
    const revise = (s: OrderSnapshot, quantity: number) =>
      change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], {
        quote: {
          ...QuoteOkSchema.parse(s.quote),
          lines: [{ ...QuoteOkSchema.parse(s.quote).lines[0]!, quantity }],
        },
      });
    const atMake = async (id: string) => (await tickets(id)).filter((t) => t.station_id === make);
    const set = (id: string, status: 'QUEUED' | 'DONE', updatedAt: Date) =>
      db
        .updateTable('production_tickets')
        .set({ status, updated_at: updatedAt })
        .where('id', '=', id)
        .execute();
    // A: old closed ticket, newer open revision: only the newer one shows.
    const a = await fire();
    await revise(a, 2);
    const [aOld, aNew] = await atMake(a.id);
    await set(aOld!.id, 'DONE', hoursAgo(30));
    // B: the newest revision was closed long ago while an older one still looks open: the
    // order shows nothing (bounding the latest-revision step itself would show the old one).
    const b = await fire();
    await revise(b, 3);
    const [bOld, bNew] = await atMake(b.id);
    await set(bOld!.id, 'QUEUED', clock.now());
    await set(bNew!.id, 'DONE', hoursAgo(30));
    // C: one ticket, closed long ago: gone. D: closed an hour ago: still shown.
    const c = await fire();
    await set((await atMake(c.id))[0]!.id, 'DONE', hoursAgo(25));
    const d = await fire();
    const dTicket = (await atMake(d.id))[0]!;
    await set(dTicket.id, 'DONE', hoursAgo(1));

    const shown = (await kitchen.queue(loc, make)).tickets.map((t) => t.id);
    expect(shown).toContain(aNew!.id);
    expect(shown).not.toContain(aOld!.id);
    expect(shown).not.toContain(bOld!.id);
    expect(shown).not.toContain(bNew!.id);
    expect(shown.some((id) => id === dTicket.id)).toBe(true);
    expect((await atMake(c.id)).some((t) => shown.includes(t.id))).toBe(false);
    // The same set the old query found by reading every ticket the station ever had.
    const reference = await db
      .selectFrom('production_tickets as t')
      .select('t.id')
      .where(
        't.id',
        'in',
        db
          .selectFrom('production_tickets')
          .select('id')
          .distinctOn('order_id')
          .where('location_id', '=', loc)
          .where('station_id', '=', make)
          .where('purpose', '=', 'PRODUCTION')
          .orderBy('order_id')
          .orderBy('order_revision', 'desc'),
      )
      .where((eb) =>
        eb.or([
          eb('t.status', 'in', ['QUEUED', 'IN_PROGRESS']),
          eb('t.updated_at', '>=', hoursAgo(24)),
        ]),
      )
      .execute();
    expect([...shown].sort()).toEqual(reference.map((r) => r.id).sort());
  });

  /** Sends an order to the kitchen with its own lines or fulfillment. */
  const fireWith = async (updates: Partial<OrderSnapshot>) => {
    const s = await draft();
    const accepted = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-07',
      ...updates,
    });
    return change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
  };
  const withLines = (s: OrderSnapshot, lines: PricedLine[]) => ({
    quote: { ...QuoteOkSchema.parse(s.quote), lines },
  });
  const payloadOf = async (ticketId: string) =>
    (
      (
        await db
          .selectFrom('production_events')
          .select('payload')
          .where('ticket_id', '=', ticketId)
          .where('seq', '=', 1)
          .executeTakeFirstOrThrow()
      ).payload as {
        order: {
          lines: {
            lineId: string;
            amounts?: { recipe: { label: string; milliOunces: number }[] };
          }[];
          complimentary: { ruleId: string; quantity: number }[];
        };
      }
    ).order;

  /** Make's paper for one revision (another test adds a second paper station). */
  const makePaper = async (s: OrderSnapshot) => {
    const job = (await jobs(s.id)).find((j) => j.job_key === `${s.id}/${make}/${s.revision}`);
    if (!job) throw new Error('No paper at Make for this revision');
    return textPreview(job.document as TicketDocument);
  };

  // A3-01: an order changed while in the kitchen keeps its place and its real age.
  it('keeps an edited order in its place on the kitchen screen, aged from its first send', async () => {
    const firstAt = clock.nowIso();
    let a = await fire();
    clock.advance(15 * 60000);
    const b = await fire();
    clock.advance(60000);
    const editedAt = clock.nowIso();
    a = await change(a, [{ type: 'FulfillmentSet', fulfillment: a.fulfillment }], {
      quote: {
        ...QuoteOkSchema.parse(a.quote),
        lines: QuoteOkSchema.parse(a.quote).lines.map((l) =>
          l.lineId === 'pizza' ? { ...l, quantity: 2 } : l,
        ),
      },
    });
    const shown = (await new KitchenStore(db, clock, systemIdGen).queue(loc, make)).tickets.filter(
      (t) => t.orderId === a.id || t.orderId === b.id,
    );
    expect(shown.map((t) => t.orderId)).toEqual([a.id, b.id]);
    expect(shown[0]).toMatchObject({ kind: 'MODIFIED', firedAt: editedAt, firstFiredAt: firstAt });
    expect(shown[1]?.firstFiredAt).toBe(shown[1]?.firedAt);
  });

  // A3-02: a revision that changes nothing this station's cooks see makes no ticket and no paper.
  it('makes no new ticket when only the delivery zone changes after the kitchen finished', async () => {
    const zoneA = { type: 'DELIVERY' as const, deliveryZoneId: 'zone_a' };
    let s = await fireWith({ fulfillment: zoneA });
    const first = (await tickets(s.id)).find((t) => t.station_id === make)!;
    await new KitchenStore(db, clock, systemIdGen).act({
      locationId: loc,
      ticketId: first.id,
      action: 'BUMP',
      expectedVersion: 1,
      key: 'zone-bump',
      actor,
    });
    const before = await tickets(s.id),
      paperBefore = await jobs(s.id);
    const zoneB = { type: 'DELIVERY' as const, deliveryZoneId: 'zone_b' };
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: zoneB }], { fulfillment: zoneB });
    expect(await tickets(s.id)).toEqual(before);
    expect(await jobs(s.id)).toEqual(paperBefore);
    // What the cooks do see still makes a changed ticket.
    const note = { ...zoneB, note: 'Leave at the side door' };
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: note }], { fulfillment: note });
    expect(
      (await tickets(s.id))
        .filter((t) => t.order_revision === s.revision)
        .map((t) => [t.station_id, t.kind]),
    ).toEqual(expect.arrayContaining([[make, 'MODIFIED']]));
  });

  it('keeps printed recipe ounces on unchanged lines after a manager edits the recipe', async () => {
    await db
      .insertInto('recipe_portions')
      .values([
        {
          location_id: loc,
          recipe_key: 'byo',
          ingredient_key: 'Cheese',
          size_key: 'large',
          position: 1,
          milli_ounces: 6000,
        },
      ])
      .execute();
    try {
      const cartLine = (lineId: string) => ({
        lineId,
        itemId: 'pizza_cheese',
        variantId: 'large',
        quantity: 1,
        modifiers: [],
      });
      const d = await draft();
      let s = await fireWith({
        cart: {
          lines: [cartLine('pizza'), cartLine('pizza2')],
          couponCodes: [],
          declinedComplimentary: [],
        },
        ...withLines(d, [
          line('pizza', 'pizza_cheese', 'LG PIZZA'),
          line('pizza2', 'pizza_cheese', 'LG PIZZA TWO'),
        ]),
      });
      const before = await tickets(s.id),
        paperBefore = await jobs(s.id);
      expect(await makePaper(s)).toMatch(/6\.00 CHEESE/);
      await db
        .updateTable('recipe_portions')
        .set({ milli_ounces: 9000 })
        .where('location_id', '=', loc)
        .execute();
      // An unrelated revision: nothing the cooks see changed, so no ticket anywhere.
      s = await change(s, [{ type: 'OrderReady' }], { fulfillmentStatus: 'READY' });
      expect(await tickets(s.id)).toEqual(before);
      expect(await jobs(s.id)).toEqual(paperBefore);
      // A real change to one line: a changed ticket with that line only, at today's ounces;
      // the other line keeps the ounces already printed.
      s = await change(
        s,
        [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }],
        withLines(s, [
          line('pizza', 'pizza_cheese', 'LG PIZZA'),
          { ...line('pizza2', 'pizza_cheese', 'LG PIZZA TWO'), quantity: 2 },
        ]),
      );
      const changed = (await tickets(s.id)).find(
        (t) => t.station_id === make && t.order_revision === s.revision,
      )!;
      expect(changed.kind).toBe('MODIFIED');
      const order = await payloadOf(changed.id);
      const cheese = (lineId: string) =>
        order.lines
          .find((l) => l.lineId === lineId)
          ?.amounts?.recipe.find((r) => /cheese/i.test(r.label))?.milliOunces;
      expect(cheese('pizza')).toBe(6000);
      expect(cheese('pizza2')).toBe(9000);
      const items = await db
        .selectFrom('production_items')
        .select(['line_id', 'action'])
        .where('ticket_id', '=', changed.id)
        .execute();
      expect(items.map((i) => i.line_id).sort()).toEqual(['pizza2']);
      const paper = await makePaper(s);
      expect(paper).toContain('*** MODIFIED ***');
      expect(paper).toContain('ADD 2x LG PIZZA TWO');
      expect(paper).toMatch(/9\.00 CHEESE/);
      expect(paper).not.toMatch(/x LG PIZZA$/m);
    } finally {
      await db.deleteFrom('recipe_portions').where('location_id', '=', loc).execute();
    }
  });

  // Owner 2026-11-24: free items are named on the driver's receipt only. No station's
  // ticket carries one, and a change in them alone changes no ticket. (Until then a free item
  // was on the ticket of the station making the item it names, and compared there.)
  it('puts free items on no station ticket, and a change in them alone makes no ticket', async () => {
    const free = (quantity: number, itemId?: string) => ({
      ruleId: itemId ? 'wing_ranch' : 'house_mints',
      label: itemId ? 'RANCH' : 'MINTS',
      ...(itemId ? { itemId } : {}),
      quantity,
      declined: false,
      reasons: [],
    });
    const d = await draft();
    const quoteWith = (s: OrderSnapshot, ranch: number) => ({
      quote: {
        ...QuoteOkSchema.parse(s.quote),
        complimentary: [free(ranch, 'wings'), free(1)],
      },
    });
    let s = await fireWith(quoteWith(d, 1));
    const fired = await tickets(s.id);
    const at = (station: string) => fired.find((t) => t.station_id === station)!;
    // Wings are made at Expo here; their ranch names the wings item, the mints no item.
    expect((await payloadOf(at(make).id)).complimentary).toEqual([]);
    expect((await payloadOf(at(expo).id)).complimentary).toEqual([]);
    for (const job of await jobs(s.id))
      expect(textPreview(job.document as TicketDocument)).not.toMatch(/RANCH|MINTS|FREE/);
    const before = (await tickets(s.id)).length;
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }], quoteWith(s, 2));
    // One more ranch, the same food: no station has anything new to read.
    expect(await tickets(s.id)).toHaveLength(before);
    expect((await tickets(s.id)).filter((t) => t.order_revision === s.revision)).toEqual([]);
  });

  it('a ticket stored before 2026-11-24, listing a free item, is not printed again for that alone', async () => {
    let s = await fire();
    // A write that changes nothing a cook reads makes no ticket; the old copies take its revision.
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }]);
    const real = await tickets(s.id);
    expect(real.length).toBeGreaterThan(0);
    expect(real.every((t) => t.order_revision === s.revision - 1)).toBe(true);
    // As the hub stored a station's copy of the order before that day: each station's latest
    // ticket lists the free item it was told of. (Events are append-only, so these are new
    // rows, written as that hub wrote them.)
    const old = [{ ruleId: 'wing_ranch', label: 'RANCH', quantity: 2, declined: false }];
    for (const ticket of real) {
      const event = await db
        .selectFrom('production_events')
        .selectAll()
        .where('ticket_id', '=', ticket.id)
        .where('seq', '=', 1)
        .executeTakeFirstOrThrow();
      const id = systemIdGen.next();
      await db
        .insertInto('production_tickets')
        .values({ ...ticket, id, order_revision: s.revision, kind: 'MODIFIED' })
        .execute();
      await db
        .insertInto('production_events')
        .values({
          ...event,
          id: systemIdGen.next(),
          ticket_id: id,
          payload: JSON.stringify({
            order: { ...(event.payload as { order: object }).order, complimentary: old },
            previousTicketId: ticket.id,
          }),
          idempotency_key: `${s.id}/${ticket.station_id}/${String(s.revision)}`,
        })
        .execute();
      expect((await payloadOf(id)).complimentary).toEqual(old);
    }
    const before = (await tickets(s.id)).length;
    expect(before).toBe(real.length * 2);
    // The same order saved again: this station's new copy would list no free item, and that
    // alone is nothing a cook reads. No new ticket.
    s = await change(s, [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }]);
    expect(await tickets(s.id)).toHaveLength(before);
    // A real change still prints, and its paper says nothing of the free item going away.
    s = await change(
      s,
      [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }],
      withLines(s, [line('pizza', 'pizza_cheese', 'LG PIZZA'), line('wings', 'wings', 'WINGS X')]),
    );
    const changed = (await tickets(s.id)).filter((t) => t.order_revision === s.revision);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((t) => t.kind === 'MODIFIED')).toBe(true);
    for (const job of await jobs(s.id))
      expect(textPreview(job.document as TicketDocument)).not.toMatch(/RANCH|FREE/);
  });

  // A3-07: a cancelled card stays where the cook was looking until someone taps "Got it".
  it('keeps a cancelled ticket in place until a cook acknowledges it, once, with who', async () => {
    const firstAt = clock.nowIso();
    const a = await fire();
    clock.advance(60000);
    const b = await fire();
    clock.advance(60000);
    await change(a, [{ type: 'OrderCancelled', reason: 'Customer left' }], {
      fulfillmentStatus: 'CANCELLED',
    });
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const mine = async () =>
      (await kitchen.queue(loc, make)).tickets.filter(
        (t) => t.orderId === a.id || t.orderId === b.id,
      );
    const shown = await mine();
    expect(shown.map((t) => [t.orderId, t.status])).toEqual([
      [a.id, 'CANCELLED'],
      [b.id, 'QUEUED'],
    ]);
    const cancelled = shown[0]!;
    expect(cancelled.firstFiredAt).toBe(firstAt);
    expect(cancelled.acknowledgedAt).toBeNull();
    const ack = {
      locationId: loc,
      ticketId: cancelled.id,
      action: 'START' as const,
      expectedVersion: cancelled.version,
      key: 'ack-cancel',
      actor,
    };
    await expect(kitchen.act({ ...ack, action: 'BUMP', key: 'bump-cancel' })).rejects.toThrow(
      /cancelled/i,
    );
    const result = await kitchen.act(ack);
    expect(result).toMatchObject({ status: 'CANCELLED', version: cancelled.version + 1 });
    // The same tap replayed, and a second cook's tap at once: no second record.
    expect(await kitchen.act(ack)).toEqual(result);
    expect(await kitchen.act({ ...ack, key: 'ack-cancel-2' })).toEqual(result);
    const events = await db
      .selectFrom('production_events')
      .select(['type', 'device_id'])
      .where('ticket_id', '=', cancelled.id)
      .orderBy('seq')
      .execute();
    expect(events).toEqual([
      { type: 'CANCELLED', device_id: actor.deviceId },
      { type: 'STARTED', device_id: actor.deviceId },
    ]);
    const after = await mine();
    expect(after.map((t) => t.orderId)).toEqual([b.id, a.id]);
    expect(after[1]?.acknowledgedAt).toBe(clock.nowIso());
    expect(after[1]?.status).toBe('CANCELLED');
  });

  // Regression pins (audit 2026-11-19, item 4).
  it('prints a topping moved from the left half to the right as removed LEFT, added RIGHT', async () => {
    const pizza = (portion: 'LEFT' | 'RIGHT'): PricedLine => ({
      ...line('pizza', 'pizza_cheese', 'LG PIZZA'),
      kitchen: {
        name: 'LG PIZZA',
        modifiers: [{ label: 'MUSHROOM', portion, action: 'ADD' }],
      },
    });
    const d = await draft();
    let s = await fireWith(withLines(d, [pizza('LEFT')]));
    s = await change(
      s,
      [{ type: 'FulfillmentSet', fulfillment: s.fulfillment }],
      withLines(s, [pizza('RIGHT')]),
    );
    const paper = await makePaper(s);
    expect(paper).toContain('*** MODIFIED ***');
    expect(paper).toMatch(/REMOVE 1x LG PIZZA\n\s+LEFT: MUSHROOM\n/);
    expect(paper).toMatch(/ADD 1x LG PIZZA\n\s+RIGHT: MUSHROOM/);
  });

  it('makes one morning-paper ticket and one print job however often the release is delivered', async () => {
    let s = await draft();
    s = await change(s, [{ type: 'OrderSubmitted' }], {
      fulfillment: { type: 'PICKUP', scheduledAt: clock.nowIso() },
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-07',
    });
    await store.openKitchenDay(loc, actor);
    await Promise.all([1, 2, 3, 4, 5].map(() => store.releaseScheduledPaper(loc, s.id)));
    for (let i = 0; i < 5; i++) await store.releaseScheduledPaper(loc, s.id);
    const paper = (await tickets(s.id)).filter((t) => t.purpose === 'SCHEDULED_PAPER');
    expect(paper.filter((t) => t.station_id === make)).toHaveLength(1);
    // One job per paper ticket (another test adds a second paper station).
    expect(new Set(paper.map((t) => t.station_id)).size).toBe(paper.length);
    expect(await jobs(s.id)).toHaveLength(paper.length);
  });

  it('records one bump when two cooks bump the same ticket at once', async () => {
    const other = { deviceId: systemIdGen.next(), employeeId: null };
    await db
      .insertInto('devices')
      .values({
        id: other.deviceId,
        location_id: loc,
        kind: 'TERMINAL',
        name: 'Second screen',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    const s = await fire();
    const ticket = (await tickets(s.id)).find((t) => t.station_id === make)!;
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    const bump = {
      locationId: loc,
      ticketId: ticket.id,
      action: 'BUMP' as const,
      expectedVersion: 1,
    };
    await Promise.allSettled([
      kitchen.act({ ...bump, key: 'cook-a', actor }),
      kitchen.act({ ...bump, key: 'cook-b', actor: other }),
    ]);
    const bumped = await db
      .selectFrom('production_events')
      .select('type')
      .where('ticket_id', '=', ticket.id)
      .where('type', '=', 'BUMPED')
      .execute();
    expect(bumped).toHaveLength(1);
  });
});
