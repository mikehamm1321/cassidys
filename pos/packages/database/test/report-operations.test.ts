import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { Adjustment, OrderEventBody, OrderSnapshot } from '@cassidys/contracts';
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
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { TenderCorrectionStore } from '../src/accounting/tender-correction';
import { RegisterStore } from '../src/register/drawer';
import { DailyCloseStore } from '../src/reports/daily-close';
import { SalesReportStore } from '../src/reports/sales';
import { OperationsReportStore } from '../src/reports/operations';

/**
 * Wave 10: the operations report against hand-counted figures. Orders follow their business
 * date (as the sales report), money the day it was recorded (as the daily close); the
 * tender mix of one day must equal that day's close.
 */
const TABLES = ['orders', 'order_events', 'payments', 'money_commands', 'audit_logs'] as const;
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('operations report (wave 10)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_operations'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function shop(at = '2026-11-10T20:00:00Z') {
    const clock = fakeClock(at), // 12:00 in Los Angeles: business date 2026-11-10
      locationId = systemIdGen.next(),
      deviceId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Synthetic operations',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Synthetic',
        token_hash: deviceId,
      })
      .execute();
    const employee = async (name: string, role: string) => {
      const id = systemIdGen.next();
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: locationId,
          display_name: name,
          role_id: role,
          pin_hash: 'fixture',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      return { employeeId: id, deviceId };
    };
    const ana = await employee('Ana', 'CASHIER'),
      ben = await employee('Ben', 'MANAGER');
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const orders = new OrderStore(db, clock, systemIdGen),
      tenders = new TenderStore(db, clock, systemIdGen);
    const today = () => businessDate(clock.now(), 'America/Los_Angeles', '04:00');

    const snapshotOf = (
      subtotalCents: number,
      opts: {
        channel?: OrderSnapshot['channel'];
        adjustments?: Adjustment[];
        status?: OrderSnapshot['fulfillmentStatus'];
        sent?: boolean;
      } = {},
    ): OrderSnapshot => {
      const discountCents = -(opts.adjustments ?? []).reduce((s, a) => s + a.cents, 0);
      return {
        id: systemIdGen.next(),
        locationId,
        revision: 1,
        channel: opts.channel ?? 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        fulfillmentStatus: opts.status ?? 'READY',
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: opts.sent === false ? null : today(),
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: clock.nowIso(),
        submittedAt: clock.nowIso(),
        createdBy: ana,
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [],
          adjustments: opts.adjustments ?? [],
          fees: [],
          taxes: [],
          subtotalCents,
          discountCents,
          feeCents: 0,
          taxCents: 0,
          totalCents: subtotalCents - discountCents,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
    };
    /** A sent order: drafted and submitted by `by` (null: the website). */
    const sentOrder = async (
      by: { employeeId: string | null; deviceId: string },
      subtotalCents: number,
      opts: Parameters<typeof snapshotOf>[1] = {},
    ) => {
      const snapshot = snapshotOf(subtotalCents, opts);
      const events: OrderEventBody[] = [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ];
      if (opts.sent !== false) events.push({ type: 'OrderSubmitted' });
      await orders.create({ snapshot, actor: by, occurredAt: clock.now(), events });
      return snapshot;
    };
    const revise = async (
      id: string,
      by: { employeeId: string; deviceId: string },
      change: Partial<OrderSnapshot>,
      events: OrderEventBody[],
    ) => {
      const current = await orders.get(id);
      if (!current) throw new Error('Missing fixture order');
      await orders.revise(id, current.revision, {
        snapshot: { ...current, ...change, revision: current.revision + 1 },
        actor: by,
        occurredAt: clock.now(),
        events,
      });
      return current.revision + 1;
    };
    const cancel = (id: string, by: { employeeId: string; deviceId: string }, reason: string) =>
      revise(id, by, { fulfillmentStatus: 'CANCELLED' }, [{ type: 'OrderCancelled', reason }]);
    const complete = (id: string, by: { employeeId: string; deviceId: string }) =>
      revise(id, by, { fulfillmentStatus: 'COMPLETED' }, [{ type: 'OrderCompleted' }]);
    const revisionOf = async (id: string) => (await orders.get(id))?.revision ?? 0;
    const pay = async (
      id: string,
      by: { employeeId: string; deviceId: string },
      tender: 'CASH' | 'CREDIT',
      amountCents: number,
    ) =>
      tenders.record(
        locationId,
        {
          orderId: id,
          expectedRevision: await revisionOf(id),
          tender,
          amountCents,
          ...(tender === 'CASH' ? { tenderedCents: amountCents } : {}),
        },
        { actor: by, key: systemIdGen.next(), canRecord: true },
      );
    const undo = async (
      id: string,
      paymentId: string,
      by: { employeeId: string; deviceId: string },
      reason: 'WRONG_BUTTON' | 'NOT_PAID' | 'MONEY_RETURNED',
    ) =>
      tenders.undo(
        locationId,
        { paymentId, orderId: id, expectedRevision: await revisionOf(id), reason },
        { actor: by, key: systemIdGen.next(), canRecord: true, canRefund: true },
      );
    const refund = async (
      id: string,
      paymentId: string,
      by: { employeeId: string; deviceId: string },
      amountCents: number,
      reason: string,
    ) =>
      new TenderRefundStore(db, clock, systemIdGen).refund(
        locationId,
        { paymentId, orderId: id, expectedRevision: await revisionOf(id), amountCents, reason },
        { actor: by, key: systemIdGen.next(), canRefund: true },
      );
    const correct = async (
      id: string,
      paymentId: string,
      by: { employeeId: string; deviceId: string },
      tender: 'CASH' | 'CREDIT',
    ) =>
      new TenderCorrectionStore(db, clock, systemIdGen).correct(
        locationId,
        {
          paymentId,
          orderId: id,
          expectedRevision: await revisionOf(id),
          tender,
          reason: 'Synthetic correction',
        },
        { actor: by, key: systemIdGen.next(), canCorrect: true },
      );
    const noSale = async (by: { employeeId: string; deviceId: string }) => {
      const register = new RegisterStore(db, clock, systemIdGen);
      const printerId = systemIdGen.next();
      await db
        .insertInto('printers')
        .values({
          id: printerId,
          location_id: locationId,
          name: `Drawer ${printerId}`,
          transport: 'TCP',
          profile: 'escpos',
          host: '192.0.2.1',
          port: 9100,
          enabled: true,
        })
        .execute();
      await register.setDrawer(locationId, { printerId }, ben);
      await register.noSale(
        locationId,
        {},
        { actor: by, key: systemIdGen.next(), canNoSale: true },
      );
    };
    const report = (from: string, to = from) =>
      new OperationsReportStore(db).report(locationId, { from, to }, clock.now());
    return {
      clock,
      locationId,
      ana,
      ben,
      web: { employeeId: null, deviceId },
      sentOrder,
      revise,
      cancel,
      complete,
      pay,
      undo,
      refund,
      correct,
      noSale,
      report,
      close: (date: string) => new DailyCloseStore(db).preview(locationId, date, clock.now()),
      sales: (from: string, to = from) =>
        new SalesReportStore(db).report(locationId, { from, to }, clock.now()),
    };
  }

  const manual = (cents: number): Adjustment => ({
    id: 'manual',
    kind: 'MANUAL',
    label: 'Manager discount',
    cents: -cents,
    lineIds: [],
    requiresManager: false,
  });
  const coupon = (cents: number): Adjustment => ({
    id: 'coupon',
    kind: 'COUPON',
    code: 'SAVE',
    label: 'Coupon',
    cents: -cents,
    lineIds: [],
    requiresManager: false,
  });

  /**
   * Monday 2026-11-10 (Los Angeles), hand-counted:
   *  A  Ana sent $20.00; Ben applied a $3.00 manual discount; Ana took $17.00 cash.
   *  B  Ana sent $10.00 with a $1.00 coupon; $9.00 credit; completed; Ben corrected it to cash.
   *  C  Ben sent $30.00; took cash, undid it (wrong button), took credit.
   *  D  Ana sent $5.00 and cancelled it: "Duplicate order".
   *  E  Ben sent $7.00 and cancelled it with a typed reason (counted as Other).
   *  F  A $4.00 draft thrown away before it was sent: not a cancellation.
   *  G  A $12.00 website order.
   *  H  Ana sent $25.00, took cash, completed; Ben recorded refunds of $5.00 ("Quality")
   *     and $2.00 (typed: Other).
   *  Ana pressed No sale once.
   * The day before (3:59 AM on the 10th is still the 9th): Ana sent $8.00 and took cash.
   */
  async function monday() {
    const f = await shop('2026-11-10T11:59:59Z');
    const early = await f.sentOrder(f.ana, 800);
    await f.pay(early.id, f.ana, 'CASH', 800);
    f.clock.set('2026-11-10T20:00:00Z');

    const a = await f.sentOrder(f.ana, 2000);
    await f.revise(
      a.id,
      f.ben,
      {
        quote: a.quote.ok
          ? { ...a.quote, adjustments: [manual(300)], discountCents: 300, totalCents: 1700 }
          : a.quote,
      },
      [
        {
          type: 'AdjustmentApplied',
          adjustment: {
            kind: 'MANUAL',
            discount: { kind: 'AMOUNT', cents: 300, reason: 'regular customer' },
          },
        },
      ],
    );
    await f.pay(a.id, f.ana, 'CASH', 1700);

    const b = await f.sentOrder(f.ana, 1000, { adjustments: [coupon(100)] });
    const bPaid = await f.pay(b.id, f.ana, 'CREDIT', 900);
    await f.complete(b.id, f.ana);
    await f.correct(b.id, bPaid.paymentId, f.ben, 'CASH');

    const c = await f.sentOrder(f.ben, 3000);
    const wrong = await f.pay(c.id, f.ben, 'CASH', 3000);
    await f.undo(c.id, wrong.paymentId, f.ben, 'WRONG_BUTTON');
    await f.pay(c.id, f.ben, 'CREDIT', 3000);

    const d = await f.sentOrder(f.ana, 500);
    await f.cancel(d.id, f.ana, 'Duplicate order');
    const e = await f.sentOrder(f.ben, 700);
    await f.cancel(e.id, f.ben, 'customer Smith said the pizza was cold');
    const draft = await f.sentOrder(f.ana, 400, { sent: false });
    await f.cancel(draft.id, f.ana, 'Entered by mistake');

    await f.sentOrder(f.web, 1200, { channel: 'WEB' });

    const h = await f.sentOrder(f.ana, 2500);
    const hPaid = await f.pay(h.id, f.ana, 'CASH', 2500);
    await f.complete(h.id, f.ana);
    await f.refund(h.id, hPaid.paymentId, f.ben, 500, 'Quality');
    await f.refund(h.id, hPaid.paymentId, f.ben, 200, 'he was rude to Maria');

    await f.noSale(f.ana);
    return f;
  }

  it('counts each figure by employee, as hand-counted', async () => {
    const f = await monday();
    const r = await f.report('2026-11-10');
    const zero = {
      discountCount: 0,
      discountCents: 0,
      cancelledCount: 0,
      cancelledCents: 0,
      undoneCount: 0,
      undoneCents: 0,
      refundCount: 0,
      refundCents: 0,
      noSaleCount: 0,
    };
    expect(r.employees).toEqual([
      {
        ...zero,
        id: f.ana.employeeId,
        kind: 'EMPLOYEE',
        name: 'Ana',
        orders: 3,
        netCents: 5100,
        averageCents: 1700,
        cancelledCount: 1,
        cancelledCents: 500,
        noSaleCount: 1,
        netAfterRefundsCents: 5100,
      },
      {
        ...zero,
        id: f.ben.employeeId,
        kind: 'EMPLOYEE',
        name: 'Ben',
        orders: 1,
        netCents: 3000,
        averageCents: 3000,
        discountCount: 1,
        discountCents: 300,
        cancelledCount: 1,
        cancelledCents: 700,
        undoneCount: 1,
        undoneCents: 3000,
        refundCount: 2,
        refundCents: 700,
        // Wave R1: his $30.00 of orders less the $7.00 he refunded.
        netAfterRefundsCents: 2300,
      },
      {
        ...zero,
        id: 'WEB',
        kind: 'CHANNEL',
        name: 'Website',
        orders: 1,
        netCents: 1200,
        averageCents: 1200,
        netAfterRefundsCents: 1200,
      },
    ]);
    expect(r.employeeTotals).toEqual({
      orders: 5,
      netCents: 9300,
      averageCents: 1860,
      discountCount: 1,
      discountCents: 300,
      cancelledCount: 2,
      cancelledCents: 1200,
      undoneCount: 1,
      undoneCents: 3000,
      refundCount: 2,
      refundCents: 700,
      noSaleCount: 1,
      // Wave R1: $93.00 less the $7.00 refunded, the sales report's net after refunds.
      netAfterRefundsCents: 8600,
    });
    expect(r.cancellations).toEqual({
      count: 2,
      cents: 1200,
      sentOrders: 7,
      shareBps: 2857, // 2 of 7
      byReason: [
        { label: 'Other', count: 1, cents: 700 },
        { label: 'Duplicate order', count: 1, cents: 500 },
      ],
    });
    expect(r.undone).toEqual({
      count: 1,
      cents: 3000,
      byReason: [{ reason: 'WRONG_BUTTON', label: 'Wrong button', count: 1, cents: 3000 }],
    });
    expect(r.refunds).toEqual({
      count: 2,
      cents: 700,
      byReason: [
        { label: 'Quality', count: 1, cents: 500 },
        { label: 'Other', count: 1, cents: 200 },
      ],
      byTender: [{ tender: 'CASH', count: 2, cents: 700 }],
    });
    // Cash: 1700 + 3000 − 3000 (undone) + 2500 + 900 (corrected in) − 700 (refunds) = 4400.
    // Credit: 900 + 3000 − 900 (corrected out) = 3000.
    expect(r.tenders).toEqual({
      rows: [
        { tender: 'CASH', count: 3, cents: 4400, shareBps: 5946 },
        { tender: 'CREDIT', count: 2, cents: 3000, shareBps: 4054 },
      ],
      cents: 7400,
      tipCents: 0,
    });
    expect(r.discounts).toEqual({
      manual: { count: 1, cents: 300 },
      coupons: { count: 1, cents: 100 },
      totalCents: 400,
      grossCents: 9700,
      shareBps: 412,
    });
    expect(r.noSaleCount).toBe(1);
    // No typed reason and no customer detail leaves the hub.
    expect(JSON.stringify(r)).not.toMatch(/Smith|Maria|rude|regular customer/);
  });

  it('agrees with the sales report and with the daily close of the same day', async () => {
    const f = await monday();
    const r = await f.report('2026-11-10');
    const sales = await f.sales('2026-11-10');
    expect(r.employeeTotals.orders).toBe(sales.totals.orders);
    expect(r.employeeTotals.netCents).toBe(sales.totals.netCents);
    expect(r.discounts.totalCents).toBe(sales.totals.discountCents);
    expect(r.discounts.grossCents).toBe(sales.totals.grossCents);
    const close = await f.close('2026-11-10');
    const t = close.totals.tenders;
    const row = (tender: string) => r.tenders.rows.find((x) => x.tender === tender);
    expect((row('CASH')?.cents ?? 0) + t.cash.tipCents).toBe(t.cash.netCents);
    expect((row('CREDIT')?.cents ?? 0) + t.credit.tipCents).toBe(t.credit.netCents);
    expect(t.online.netCents).toBe(0);
    expect(t.otherCard.netCents).toBe(0);
    // ADR-0019: customer credit has its own row and its own close line (none on this day; the
    // same checks on a day with credit: daily-close-customer-credit.test.ts).
    expect((row('CUSTOMER_CREDIT')?.cents ?? 0) + t.customerCredit.tipCents).toBe(
      t.customerCredit.netCents,
    );
    expect(r.tenders.cents + r.tenders.tipCents).toBe(t.shopNetCents + t.customerCredit.netCents);
    expect(t.customerCredit.netCents).toBe(0);
    expect(r.tenders.cents + r.tenders.tipCents).toBe(t.shopNetCents);
    expect(r.refunds.cents).toBe(
      t.cash.refundedCents +
        t.credit.refundedCents +
        t.customerCredit.refundedCents -
        r.undone.byReason
          .filter((u) => u.reason === 'MONEY_RETURNED')
          .reduce((s, u) => s + u.cents, 0),
    );
    expect(r.noSaleCount).toBe(close.noSaleCount);
    expect(r.cancellations.count).toBe(close.totals.sales.voidedOrders);
    expect(r.cancellations.cents).toBe(close.totals.sales.voidedCents);
  });

  it('keeps to the business days asked for (the 4 AM cutoff) and to its own shop', async () => {
    const f = await monday();
    const sunday = await f.report('2026-11-09');
    expect(sunday.employees).toEqual([
      expect.objectContaining({ name: 'Ana', orders: 1, netCents: 800, noSaleCount: 0 }),
    ]);
    expect(sunday.tenders.rows).toEqual([
      { tender: 'CASH', count: 1, cents: 800, shareBps: 10_000 },
      { tender: 'CREDIT', count: 0, cents: 0, shareBps: 0 },
    ]);
    expect(sunday.cancellations).toMatchObject({ count: 0, sentOrders: 1, shareBps: 0 });
    const both = await f.report('2026-11-09', '2026-11-10');
    expect(both.employeeTotals).toMatchObject({ orders: 6, netCents: 10_100 });
    expect(both.tenders.cents).toBe(8200);

    // Another shop on the same day: its own orders only.
    const other = await shop();
    const o = await other.sentOrder(other.ana, 999);
    await other.pay(o.id, other.ana, 'CASH', 999);
    const mine = await f.report('2026-11-10');
    expect(mine.employeeTotals.orders).toBe(5);
    expect(mine.tenders.cents).toBe(7400);
    // w53: against the day before (1 order, 8.00): 5 orders and 101.00 − 8.00 = 93.00.
    expect(mine.comparison?.previous).toEqual({ from: '2026-11-09', to: '2026-11-09' });
    expect(mine.comparison?.hadPrevious).toBe(true);
    expect(mine.comparison?.figures['orders']).toEqual({
      now: 5,
      before: 1,
      change: 4,
      changeBps: 40_000,
    });
    // 85.00 / 8.00 = 10.625 → 106250 bps.
    expect(mine.comparison?.figures['netCents']).toEqual({
      now: 9300,
      before: 800,
      change: 8500,
      changeBps: 106_250,
    });
    expect(mine.comparison?.figures['noSale']?.now).toBe(mine.noSaleCount);
    expect((await other.report('2026-11-10')).employeeTotals).toMatchObject({
      orders: 1,
      netCents: 999,
    });
  });

  it('is empty for a range with nothing in it, and writes nothing', async () => {
    const f = await monday();
    const counts = async () =>
      Promise.all(
        TABLES.map(async (t) =>
          Number(
            (await sql<{ n: string }>`SELECT count(*)::text AS n FROM ${sql.table(t)}`.execute(db))
              .rows[0]?.n,
          ),
        ),
      );
    const before = await counts();
    const r = await f.report('2026-11-01', '2026-11-07');
    expect(r.employees).toEqual([]);
    expect(r.cancellations).toEqual({
      count: 0,
      cents: 0,
      sentOrders: 0,
      shareBps: 0,
      byReason: [],
    });
    expect(r.tenders).toEqual({
      rows: [
        { tender: 'CASH', count: 0, cents: 0, shareBps: 0 },
        { tender: 'CREDIT', count: 0, cents: 0, shareBps: 0 },
      ],
      cents: 0,
      tipCents: 0,
    });
    expect(r.discounts.shareBps).toBe(0);
    expect(r.noSaleCount).toBe(0);
    expect(await counts()).toEqual(before);
  });

  it('counts an order cancelled after the sale under its own label, by who cancelled it (Q-81)', async () => {
    const f = await shop();
    const afterSale = async (cents: number, reason: string) => {
      const o = await f.sentOrder(f.ana, cents);
      await f.complete(o.id, f.ana);
      await f.revise(o.id, f.ben, { fulfillmentStatus: 'CANCELLED' }, [
        {
          type: 'OrderCancelledAfterSale',
          reason,
          from: 'COMPLETED',
          approvedBy: f.ben.employeeId,
        },
      ]);
    };
    await afterSale(1500, 'Customer complaint');
    // A typed reason is never shown: Other, still marked as after the sale.
    await afterSale(900, 'Synthetic typed reason');
    const before = await f.sentOrder(f.ana, 500);
    await f.cancel(before.id, f.ana, 'Duplicate order');
    const r = await f.report('2026-11-10');
    expect(r.cancellations).toEqual({
      count: 3,
      cents: 2900,
      sentOrders: 3,
      shareBps: 10_000,
      byReason: [
        { label: 'After the sale: Customer complaint', count: 1, cents: 1500 },
        { label: 'After the sale: Other', count: 1, cents: 900 },
        { label: 'Duplicate order', count: 1, cents: 500 },
      ],
    });
    const row = (id: string) => r.employees.find((e) => e.id === id);
    expect(row(f.ben.employeeId)).toMatchObject({ cancelledCount: 2, cancelledCents: 2400 });
    expect(row(f.ana.employeeId)).toMatchObject({ cancelledCount: 1, cancelledCents: 500 });
  });
});
