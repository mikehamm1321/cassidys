import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KyselyPlugin } from 'kysely';
import { type OrderSnapshot } from '@cassidys/contracts';
import { businessDate, systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { TenderStore } from '../src/accounting/tender';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { RegisterStore } from '../src/register/drawer';
import { DailyCloseStore } from '../src/reports/daily-close';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('daily close preview from the ledger and order history', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_daily_close'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function fixture(at = '2026-11-10T20:00:00Z') {
    const clock = fakeClock(at),
      locationId = systemIdGen.next();
    const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Synthetic close',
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
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Synthetic',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: locationId,
        display_name: 'Synthetic manager',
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
    const orders = new OrderStore(db, clock, systemIdGen),
      tenders = new TenderStore(db, clock, systemIdGen);
    const context = () => ({ actor, key: systemIdGen.next(), canRecord: true, canRefund: true });
    const order = async (
      totalCents: number,
      status: OrderSnapshot['fulfillmentStatus'] = 'READY',
      channel: OrderSnapshot['channel'] = 'COUNTER',
      type: OrderSnapshot['fulfillment']['type'] = 'PICKUP',
    ) => {
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId,
        revision: 1,
        channel,
        fulfillment: { type },
        fulfillmentStatus: status,
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: businessDate(clock.now(), 'America/Los_Angeles', '04:00'),
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: clock.nowIso(),
        submittedAt: clock.nowIso(),
        createdBy: actor,
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: totalCents,
          discountCents: 0,
          feeCents: 0,
          taxCents: 0,
          totalCents,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
      await orders.create({
        snapshot,
        actor,
        occurredAt: clock.now(),
        events: [
          { type: 'OrderDrafted', channel, fulfillment: snapshot.fulfillment, cart: snapshot.cart },
        ],
      });
      return snapshot;
    };
    const record = (snapshot: OrderSnapshot, tender: 'CASH' | 'CREDIT') =>
      tenders.record(
        locationId,
        {
          orderId: snapshot.id,
          expectedRevision: snapshot.revision,
          tender,
          amountCents: snapshot.quote.ok ? snapshot.quote.totalCents : 0,
          ...(tender === 'CASH' && snapshot.quote.ok
            ? { tenderedCents: snapshot.quote.totalCents }
            : {}),
        },
        context(),
      );
    return {
      locationId,
      clock,
      actor,
      order,
      record,
      context,
      tenders,
      orders,
      report: (date = businessDate(clock.now(), 'America/Los_Angeles', '04:00')) =>
        new DailyCloseStore(db).preview(locationId, date, clock.now()),
    };
  }

  it('counts actual payments, wrong-button undos, returned money and No sale exactly once', async () => {
    const f = await fixture();
    await f.record(await f.order(1000), 'CASH');
    await f.record(await f.order(2000), 'CREDIT');
    const wrong = await f.order(3000),
      returned = await f.order(4000);
    const p = await f.record(wrong, 'CASH');
    await f.tenders.undo(
      f.locationId,
      { paymentId: p.paymentId, orderId: wrong.id, expectedRevision: 2, reason: 'WRONG_BUTTON' },
      f.context(),
    );
    await f.record({ ...wrong, revision: 3 }, 'CREDIT');
    const back = await f.record(returned, 'CASH');
    await f.tenders.undo(
      f.locationId,
      {
        paymentId: back.paymentId,
        orderId: returned.id,
        expectedRevision: 2,
        reason: 'MONEY_RETURNED',
      },
      f.context(),
    );
    await f.order(5000, 'DRAFT');
    await f.order(6000, 'CANCELLED');
    const printerId = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: f.locationId,
        name: 'Synthetic drawer',
        transport: 'TCP',
        profile: 'escpos',
        host: '192.0.2.1',
        port: 9100,
        enabled: true,
      })
      .execute();
    const register = new RegisterStore(db, f.clock, systemIdGen);
    await register.setDrawer(f.locationId, { printerId }, f.actor);
    const press = { actor: f.actor, key: systemIdGen.next(), canNoSale: true };
    await register.noSale(f.locationId, {}, press);
    await register.noSale(f.locationId, {}, press);
    const r = await f.report();
    expect(r.status).toBe('PREVIEW');
    expect(r.totals.sales).toMatchObject({
      orders: 4,
      grossCents: 10000,
      netCents: 10000,
      totalCents: 10000,
      averageCents: 2500,
      voidedOrders: 1,
      voidedCents: 6000,
    });
    expect(r.totals.tenders.cash).toEqual({
      receivedCents: 5000,
      refundedCents: 4000,
      netCents: 1000,
      tipCents: 0,
    });
    expect(r.totals.tenders.credit.netCents).toBe(5000);
    expect(r.totals.tenders.online.netCents).toBe(0);
    expect(r.totals.register.movementCents).toBe(1000);
    expect(r.noSaleCount).toBe(1);
  });

  it('uses payment business date and preserves historical snapshots after a later cancellation', async () => {
    const f = await fixture('2026-11-10T11:59:59Z'); // 03:59:59: still November 9.
    const order = await f.order(1234);
    const before = await f.report('2026-11-09');
    expect(before.totals.sales.totalCents).toBe(1234);
    f.clock.set('2026-11-10T12:00:00Z');
    await f.record(order, 'CREDIT');
    const paid = await f.orders.get(order.id);
    if (!paid) throw new Error('Missing test order');
    await f.orders.revise(order.id, 2, {
      snapshot: { ...paid, revision: 3, fulfillmentStatus: 'CANCELLED' },
      events: [{ type: 'OrderCancelled', reason: 'Synthetic later cancellation' }],
      actor: f.actor,
      occurredAt: f.clock.now(),
    });
    const yesterday = await f.report('2026-11-09'),
      today = await f.report('2026-11-10');
    expect(yesterday.totals.sales).toEqual(before.totals.sales);
    expect(yesterday.totals.tenders.credit.netCents).toBe(0);
    expect(today.totals.tenders.credit.netCents).toBe(1234);
    expect(today.totals.sales.orders).toBe(0);
    expect(today.totals.earlierOrderChanges).toEqual({
      orders: 1,
      netCents: -1234,
      taxCents: 0,
      feeCents: 0,
      totalCents: -1234,
      voidedOrders: 1,
      voidedCents: 1234,
    });
    expect(yesterday.totals.earlierOrderChanges.orders).toBe(0);
    expect(today.periodStart).toBe('2026-11-10T12:00:00.000Z');
  });

  it('shows repricing on its change day and excludes the next days cancellation', async () => {
    const f = await fixture('2026-11-09T20:00:00Z');
    const order = await f.order(1200);
    if (!order.quote.ok) throw new Error('Unpriced fixture');
    f.clock.set('2026-11-10T20:00:00Z');
    const edited = {
      ...order,
      revision: 2,
      quote: { ...order.quote, subtotalCents: 1600, taxCents: 100, totalCents: 1700 },
    };
    await f.orders.revise(order.id, 1, {
      snapshot: edited,
      events: [{ type: 'FulfillmentSet', fulfillment: edited.fulfillment }],
      actor: f.actor,
      occurredAt: f.clock.now(),
    });
    f.clock.set('2026-11-11T20:00:00Z');
    await f.orders.revise(order.id, 2, {
      snapshot: { ...edited, revision: 3, fulfillmentStatus: 'CANCELLED' },
      events: [{ type: 'OrderCancelled', reason: 'Synthetic cancellation next day' }],
      actor: f.actor,
      occurredAt: f.clock.now(),
    });
    expect((await f.report('2026-11-09')).totals.sales.totalCents).toBe(1200);
    expect((await f.report('2026-11-10')).totals.earlierOrderChanges).toEqual({
      orders: 1,
      netCents: 400,
      taxCents: 100,
      feeCents: 0,
      totalCents: 500,
      voidedOrders: 0,
      voidedCents: 0,
    });
    expect((await f.report('2026-11-11')).totals.earlierOrderChanges).toEqual({
      orders: 1,
      netCents: -1600,
      taxCents: -100,
      feeCents: 0,
      totalCents: -1700,
      voidedOrders: 1,
      voidedCents: 1700,
    });
  });

  it('reads one database snapshot when a payment commits between preview queries', async () => {
    const f = await fixture();
    const order = await f.order(1200);
    let first: Parameters<KyselyPlugin['transformQuery']>[0]['queryId'] | undefined;
    let entered: () => void = () => undefined,
      release: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const plugin: KyselyPlugin = {
      transformQuery(args) {
        first ??= args.queryId;
        return args.node;
      },
      async transformResult(args) {
        if (args.queryId === first) {
          entered();
          await proceed;
        }
        return args.result;
      },
    };
    const reading = new DailyCloseStore(db.withPlugin(plugin)).preview(
      f.locationId,
      '2026-11-10',
      f.clock.now(),
    );
    try {
      await started;
      await f.record(order, 'CREDIT');
    } finally {
      release();
    }
    expect((await reading).totals.tenders.credit.netCents).toBe(0);
    expect((await f.report()).totals.tenders.credit.netCents).toBe(1200);
  });

  it('keeps TEST card facts separate and never calls a reader payment Online just because its order is WEB', async () => {
    const f = await fixture();
    const cards = new ConfirmedCardStore(db, f.clock, systemIdGen);
    for (const test of [true, false]) {
      const order = await f.order(1000, 'READY', 'WEB', 'DELIVERY');
      await cards.record(
        f.locationId,
        {
          status: 'CAPTURED',
          orderId: order.id,
          expectedRevision: 1,
          providerAccountId: 'synthetic-account',
          providerRef: systemIdGen.next(),
          amountCents: 1000,
          tipCents: 200,
          capturedAt: f.clock.nowIso(),
          ...(test ? { providerScope: { provider: 'fixture', environment: 'TEST' as const } } : {}),
        },
        { actor: f.actor },
      );
    }
    const r = await f.report();
    expect(r.totals.tenders.testCard.netCents).toBe(1200);
    expect(r.totals.tenders.otherCard.netCents).toBe(1200);
    expect(r.totals.tenders.shopNetCents).toBe(1200);
    expect(r.totals.tenders.online.netCents).toBe(0);
  });

  it('uses local DST cutoffs, isolates locations and refuses future business days', async () => {
    const f = await fixture();
    expect((await f.report()).totals.sales.orders).toBe(0);
    const fall = await f.report('2026-10-31');
    expect(fall.periodStart).toBe('2026-10-31T11:00:00.000Z');
    expect(fall.periodEnd).toBe('2026-11-01T12:00:00.000Z');
    const spring = await f.report('2026-03-07');
    expect(spring.periodStart).toBe('2026-03-07T12:00:00.000Z');
    expect(spring.periodEnd).toBe('2026-03-08T11:00:00.000Z');
    await expect(f.report('2026-11-11')).rejects.toMatchObject({ kind: 'FUTURE_DAY' });
  });
});
