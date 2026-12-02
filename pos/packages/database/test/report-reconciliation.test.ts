import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  Adjustment,
  CartLine,
  OrderEventBody,
  OrderSnapshot,
  PricedLine,
} from '@cassidys/contracts';
import { businessDate, systemIdGen, type JournalAccount } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { sql } from 'kysely';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { TenderStore } from '../src/accounting/tender';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { inReportSnapshot } from '../src/reports/counted';
import { DailyCloseStore } from '../src/reports/daily-close';
import { JournalExportStore } from '../src/reports/journal';
import { OperationsReportStore } from '../src/reports/operations';
import { SalesReportStore } from '../src/reports/sales';
import { SummaryReportStore } from '../src/reports/summary';
import { TrendReportStore } from '../src/reports/trend';

/**
 * Wave R1 (C3, owner decision Q-128): one hard business day pushed through the order and money
 * stores, then every report held to the daily close and the bookkeeper's journal, to the cent.
 * Every expected number below is worked out by hand from the orders listed here (tax at
 * 8.25%, rounded half up, chosen by hand; the reports never price anything).
 *
 * The shop is in Los Angeles with the 4 AM cutoff. Saturday 2026-10-31 is the night clocks go
 * back (Sunday 2026-11-01, 2 AM PDT becomes 1 AM PST), so that business day runs 25 hours:
 * 2026-10-31T11:00Z to 2026-11-01T12:00Z, and 1:30 AM happens twice inside it.
 *
 * Friday 2026-10-30 (Y):
 *  Y1  6 PM: Large Combination 30.00, tax 2.48 (247.5 rounds up), total 32.48, cash 32.48,
 *      completed.
 * Saturday 2026-10-31 (D), orders taken by Ana (cashier); Ben (manager) refunds and cancels:
 *  D1  noon: Large ½ Combination / ½ Hawaiian 34.29 + 2 Liter Soda 4.99 = 39.28, tax 3.24,
 *      total 42.52; split tender 20.00 cash + 22.52 Credit; completed. 3 PM: Ben refunds
 *      5.00 of the Credit (a partial refund on today's order).
 *  D2  1 PM: Large Cheese 24.99 with a 3.00 manual discount + Bread Sticks 8.49: gross 33.48,
 *      net 30.48, tax 2.51, total 32.99; 10.00 customer credit + 22.99 cash; completed.
 *  Y1  2 PM: Ben refunds 10.00 cash of yesterday's order (a refund today on yesterday's).
 *  D3  5 PM: Large Combination 25.00, tax 2.06, total 27.06, cash, completed; 5:30 PM Ben
 *      cancels it after the sale ("Customer complaint") and gives the 27.06 cash back (an
 *      undo with "money given back").
 *  D6  6 PM: Large Combination 15.00, tax 1.24, total 16.24, never paid; Ana cancels it
 *      ("Duplicate order").
 *  D7  7 PM: a draft, never sent.
 *  D5  Sunday 1:30 AM PDT (08:30Z): Bread Sticks 8.49, tax 0.70, total 9.19, cash.
 *  D4  Sunday 1:30 AM PST (09:30Z, an hour later): Large Cheese 24.99, tax 2.06, total 27.05,
 *      Credit.
 *
 * By hand, for D: counted D1, D2, D4, D5 (D3 and D6 cancelled, D7 a draft).
 *  gross 39.28 + 33.48 + 24.99 + 8.49 = 106.24; discounts 3.00; net 103.24;
 *  tax 3.24 + 2.51 + 2.06 + 0.70 = 8.51; total 103.24 + 8.51 = 111.75.
 *  Refunds given on D (Q-128): 10.00 (on Y1) + 5.00 (on D1) = 15.00, 2 refunds.
 *  Net after refunds 103.24 − 15.00 = 88.24.
 *  Cash: in 20.00 + 22.99 + 27.06 + 9.19 = 79.24; given back 27.06 (D3's undo) + 10.00 (Y1's
 *  refund) = 37.06; net 42.18. Credit: in 22.52 + 27.05 = 49.57; given back 5.00; net 44.57.
 *  Customer credit: 10.00. Shop money net 42.18 + 44.57 = 86.75; shop money returned
 *  37.06 + 5.00 = 42.06 = refunds 15.00 + the undo 27.06.
 *  Voids: D3 27.06 + D6 16.24 = 43.30, 2 orders.
 */
const base = testDatabaseBaseUrl();
const TZ = 'America/Los_Angeles';
const Y = '2026-10-30';
const D = '2026-10-31';
/** Well after both days (the journal needs a finished day). */
const LATER = new Date('2026-11-02T20:00:00Z');

describe.skipIf(!base)('reports reconcile with the daily close and the journal (wave R1)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_reconcile'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function shop() {
    const clock = fakeClock('2026-10-30T18:00:00Z');
    const locationId = systemIdGen.next(),
      deviceId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Synthetic reconcile',
        timezone: TZ,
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
    await menus.saveDraft(locationId, cassidysMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const orders = new OrderStore(db, clock, systemIdGen),
      tenders = new TenderStore(db, clock, systemIdGen),
      refunds = new TenderRefundStore(db, clock, systemIdGen);

    // Ben's session and the customer's file with credit on it (ADR-0019), as the customer
    // credit fixture writes them.
    const sessionId = systemIdGen.next();
    await db
      .insertInto('staff_sessions')
      .values({
        id: sessionId,
        location_id: locationId,
        employee_id: ben.employeeId,
        device_id: deviceId,
        token_hash: createHash('sha256').update(sessionId).digest('hex'),
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 30 * 24 * 3_600_000),
        idle_timeout_seconds: 120,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    const override = async (consumed: boolean, what: string) => {
      const overrideId = systemIdGen.next();
      const challenge = createHash('sha256').update(`${what} ${overrideId}`).digest('hex');
      await db
        .insertInto('manager_overrides')
        .values({
          id: overrideId,
          location_id: locationId,
          approved_by_employee_id: ben.employeeId,
          requested_by_session_id: sessionId,
          device_id: deviceId,
          permission: 'CUSTOMER_CREDIT',
          reason: 'customer credit',
          created_at: clock.now(),
          expires_at: new Date(clock.now().getTime() + 90_000),
          consumed_at: consumed ? clock.now() : null,
          challenge,
        })
        .execute();
      return { overrideId, sessionId, challenge };
    };
    const customerId = systemIdGen.next(),
      grant = systemIdGen.next();
    await db
      .insertInto('customers')
      .values({ id: customerId, location_id: locationId, name: 'Dana R.' })
      .execute();
    const granted = await override(true, 'grant');
    await db
      .insertInto('customer_credit_entries')
      .values({
        id: grant,
        location_id: locationId,
        customer_id: customerId,
        kind: 'GRANT',
        cents: 5000,
        order_id: null,
        payment_id: null,
        reason: 'burnt pizza',
        employee_id: ben.employeeId,
        approved_by_employee_id: ben.employeeId,
        override_id: granted.overrideId,
        device_id: deviceId,
        request_key: `grant:${grant}`,
        created_at: clock.now(),
      })
      .execute();

    const line = (
      lineId: string,
      item: { id: string; name: string },
      size: { id: string; name: string },
      cents: number,
      discountCents = 0,
    ): PricedLine => ({
      lineId,
      itemId: item.id,
      itemName: item.name,
      variantId: size.id,
      variantName: size.name,
      sizeKey: size.id,
      quantity: 1,
      taxCategoryId: 'prepared_food',
      components: [{ kind: 'BASE', label: item.name, cents }],
      unitCents: cents,
      extendedCents: cents,
      discountCents,
      taxableCents: cents - discountCents,
      toppingCount: 0,
      kitchen: { name: item.name, modifiers: [] },
    });
    const cartOf = (lines: PricedLine[]): CartLine[] =>
      lines.map((l) => ({
        lineId: l.lineId,
        itemId: l.itemId,
        variantId: l.variantId,
        quantity: 1,
        modifiers: [],
      }));

    /** A sent order (or a draft) taken by `by` at the clock's time. */
    async function order(opts: {
      by: { employeeId: string; deviceId: string };
      lines: PricedLine[];
      cart?: CartLine[];
      taxCents: number;
      adjustments?: Adjustment[];
      draft?: boolean;
      customer?: boolean;
    }): Promise<string> {
      const now = clock.nowIso();
      const subtotalCents = opts.lines.reduce((s, l) => s + l.extendedCents, 0);
      const discountCents = -(opts.adjustments ?? []).reduce((s, a) => s + a.cents, 0);
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId,
        revision: 1,
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        fulfillmentStatus: opts.draft === true ? 'DRAFT' : 'READY',
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: opts.draft === true ? null : businessDate(clock.now(), TZ, '04:00'),
        cart: {
          lines: opts.cart ?? cartOf(opts.lines),
          couponCodes: [],
          declinedComplimentary: [],
        },
        menuVersionId: menuId,
        pricedAt: now,
        submittedAt: now,
        createdBy: opts.by,
        createdAt: now,
        updatedAt: now,
        ...(opts.customer === true
          ? { customer: { customerId, customerVersion: 1, name: 'Dana R.', flags: [] } }
          : {}),
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: opts.lines,
          adjustments: opts.adjustments ?? [],
          fees: [],
          taxes: [],
          subtotalCents,
          discountCents,
          feeCents: 0,
          taxCents: opts.taxCents,
          totalCents: subtotalCents - discountCents + opts.taxCents,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
      const events: OrderEventBody[] = [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ];
      if (opts.draft !== true) events.push({ type: 'OrderSubmitted' });
      await orders.create({ snapshot, actor: opts.by, occurredAt: clock.now(), events });
      return snapshot.id;
    }
    const current = async (id: string) => {
      const o = await orders.get(id);
      if (!o) throw new Error('Missing fixture order');
      return o;
    };
    const revise = async (
      id: string,
      by: { employeeId: string; deviceId: string },
      change: Partial<OrderSnapshot>,
      events: OrderEventBody[],
    ) => {
      const o = await current(id);
      await orders.revise(id, o.revision, {
        snapshot: { ...o, ...change, revision: o.revision + 1 },
        actor: by,
        occurredAt: clock.now(),
        events,
      });
    };
    const due = async (id: string) => {
      const o = await current(id);
      const paid = await db
        .selectFrom('payments')
        .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount_cents'), eb.val('0')).as('paid'))
        .where('order_id', '=', id)
        .executeTakeFirstOrThrow();
      return {
        revision: o.revision,
        dueCents: (o.quote.ok ? o.quote.totalCents : 0) - Number(paid.paid),
      };
    };
    const pay = async (
      id: string,
      by: { employeeId: string; deviceId: string },
      tender: 'CASH' | 'CREDIT',
      amountCents: number,
    ) => {
      const { revision, dueCents } = await due(id);
      return tenders.record(
        locationId,
        {
          orderId: id,
          expectedRevision: revision,
          tender,
          amountCents,
          dueCents,
          ...(tender === 'CASH' ? { tenderedCents: amountCents } : {}),
        },
        { actor: by, key: systemIdGen.next(), canRecord: true },
      );
    };
    const payCredit = async (id: string, amountCents: number) => {
      const { revision, dueCents } = await due(id);
      return tenders.recordCustomerCredit(
        locationId,
        { orderId: id, expectedRevision: revision, amountCents, dueCents },
        {
          actor: ben,
          key: systemIdGen.next(),
          canRecord: true,
          approval: await override(false, 'pay'),
        },
      );
    };
    const complete = (id: string, by: { employeeId: string; deviceId: string }) =>
      revise(id, by, { fulfillmentStatus: 'COMPLETED' }, [{ type: 'OrderCompleted' }]);
    const refund = async (id: string, paymentId: string, amountCents: number) =>
      refunds.refund(
        locationId,
        {
          paymentId,
          orderId: id,
          expectedRevision: (await current(id)).revision,
          amountCents,
          reason: 'Quality',
        },
        { actor: ben, key: systemIdGen.next(), canRefund: true },
      );
    const cancelAfterSale = (id: string) =>
      revise(id, ben, { fulfillmentStatus: 'CANCELLED' }, [
        {
          type: 'OrderCancelledAfterSale',
          reason: 'Customer complaint',
          from: 'COMPLETED',
          approvedBy: ben.employeeId,
        },
      ]);
    const moneyBack = async (id: string, paymentId: string) =>
      tenders.undo(
        locationId,
        {
          paymentId,
          orderId: id,
          expectedRevision: (await current(id)).revision,
          reason: 'MONEY_RETURNED',
        },
        { actor: ben, key: systemIdGen.next(), canRecord: true, canRefund: true },
      );

    const range = (from: string, to = from) => ({ from, to });
    return {
      clock,
      locationId,
      ana,
      ben,
      line,
      order,
      revise,
      pay,
      payCredit,
      complete,
      refund,
      cancelAfterSale,
      moneyBack,
      sales: (from: string, to = from) =>
        new SalesReportStore(db).report(locationId, range(from, to), LATER),
      summary: (from: string, to = from) =>
        new SummaryReportStore(db).report(locationId, range(from, to), LATER),
      trend: (from: string, to = from) =>
        new TrendReportStore(db).report(locationId, range(from, to), LATER),
      operations: (from: string, to = from) =>
        new OperationsReportStore(db).report(locationId, range(from, to), LATER),
      close: (date: string) => new DailyCloseStore(db).preview(locationId, date, LATER),
      journal: async (date: string) => {
        const out = await new JournalExportStore(db).export(locationId, range(date), LATER);
        const lines = out.days.find((d) => d.entry.date === date)?.entry.lines ?? [];
        /** Debits minus credits on one account (all its tax categories together). */
        return (account: JournalAccount) =>
          lines
            .filter((l) => l.account === account)
            .reduce((s, l) => s + l.debitCents - l.creditCents, 0);
      },
    };
  }

  const LARGE = { id: 'large', name: 'Large' };
  const REGULAR = { id: 'regular', name: 'Regular' };
  const COMBINATION = { id: 'pizza_combination', name: 'Combination' };
  const CHEESE = { id: 'pizza_cheese', name: 'Cheese Pizza' };
  const HALF = { id: 'pizza_cheese', name: '½ Combination / ½ Hawaiian' };
  const STICKS = { id: 'breadsticks', name: 'Bread Sticks' };
  const SODA = { id: 'soda_2l', name: '2 Liter Soda' };

  async function hardDay() {
    const f = await shop();
    const { ana } = f;

    // Friday 6 PM PDT.
    f.clock.set('2026-10-31T01:00:00Z');
    const y1 = await f.order({
      by: ana,
      lines: [f.line('l0', COMBINATION, LARGE, 3000)],
      taxCents: 248,
    });
    const y1Cash = await f.pay(y1, ana, 'CASH', 3248);
    await f.complete(y1, ana);

    // Saturday noon: the half-and-half, split cash and Credit.
    f.clock.set('2026-10-31T19:00:00Z');
    const d1 = await f.order({
      by: ana,
      lines: [f.line('l0', HALF, LARGE, 3429), f.line('l1', SODA, REGULAR, 499)],
      cart: [
        {
          lineId: 'l0',
          itemId: CHEESE.id,
          variantId: 'large',
          quantity: 1,
          modifiers: [],
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
              { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [] },
            ],
          },
        },
        { lineId: 'l1', itemId: SODA.id, variantId: 'regular', quantity: 1, modifiers: [] },
      ],
      taxCents: 324,
    });
    await f.pay(d1, ana, 'CASH', 2000);
    const d1Credit = await f.pay(d1, ana, 'CREDIT', 2252);
    await f.complete(d1, ana);

    // 1 PM: a manual discount, part customer credit, part cash.
    f.clock.set('2026-10-31T20:00:00Z');
    const d2 = await f.order({
      by: ana,
      lines: [f.line('l0', CHEESE, LARGE, 2499, 300), f.line('l1', STICKS, REGULAR, 849)],
      adjustments: [
        {
          id: 'manual',
          kind: 'MANUAL',
          label: 'Manager discount',
          cents: -300,
          lineIds: ['l0'],
          requiresManager: false,
        },
      ],
      taxCents: 251,
      customer: true,
    });
    await f.payCredit(d2, 1000);
    await f.pay(d2, ana, 'CASH', 2299);
    await f.complete(d2, ana);

    // 2 PM: 10.00 cash back on yesterday's order. 3 PM: 5.00 of D1's Credit back.
    f.clock.set('2026-10-31T21:00:00Z');
    await f.refund(y1, y1Cash.paymentId, 1000);
    f.clock.set('2026-10-31T22:00:00Z');
    await f.refund(d1, d1Credit.paymentId, 500);

    // 5 PM: sold and completed; 5:30 PM cancelled after the sale, the cash given back.
    f.clock.set('2026-11-01T00:00:00Z');
    const d3 = await f.order({
      by: ana,
      lines: [f.line('l0', COMBINATION, LARGE, 2500)],
      taxCents: 206,
    });
    const d3Cash = await f.pay(d3, ana, 'CASH', 2706);
    await f.complete(d3, ana);
    f.clock.set('2026-11-01T00:30:00Z');
    await f.cancelAfterSale(d3);
    await f.moneyBack(d3, d3Cash.paymentId);

    // 6 PM: cancelled before it was paid. 7 PM: a draft.
    f.clock.set('2026-11-01T01:00:00Z');
    const d6 = await f.order({
      by: ana,
      lines: [f.line('l0', COMBINATION, LARGE, 1500)],
      taxCents: 124,
    });
    await f.revise(d6, ana, { fulfillmentStatus: 'CANCELLED' }, [
      { type: 'OrderCancelled', reason: 'Duplicate order' },
    ]);
    f.clock.set('2026-11-01T02:00:00Z');
    await f.order({
      by: ana,
      lines: [f.line('l0', COMBINATION, LARGE, 4000)],
      taxCents: 330,
      draft: true,
    });

    // The two 1:30 AMs of the night the clocks go back: both Saturday's.
    f.clock.set('2026-11-01T08:30:00Z'); // 1:30 AM PDT
    const d5 = await f.order({
      by: ana,
      lines: [f.line('l0', STICKS, REGULAR, 849)],
      taxCents: 70,
    });
    await f.pay(d5, ana, 'CASH', 919);
    f.clock.set('2026-11-01T09:30:00Z'); // 1:30 AM PST
    const d4 = await f.order({
      by: ana,
      lines: [f.line('l0', CHEESE, LARGE, 2499)],
      taxCents: 206,
    });
    await f.pay(d4, ana, 'CREDIT', 2705);
    return f;
  }

  it('summary = sales = trend = operations = daily close = journal, for one hard day', async () => {
    const f = await hardDay();
    const [sales, summary, trend, ops, close, journal] = await Promise.all([
      f.sales(D),
      f.summary(D),
      f.trend(D),
      f.operations(D),
      f.close(D),
      f.journal(D),
    ]);

    // The daily close, by hand. The window really is 25 hours.
    expect(close.periodStart).toBe('2026-10-31T11:00:00.000Z');
    expect(close.periodEnd).toBe('2026-11-01T12:00:00.000Z');
    expect(close.totals.sales).toMatchObject({
      orders: 4,
      grossCents: 10624,
      discountCents: 300,
      netCents: 10324,
      taxCents: 851,
      feeCents: 0,
      totalCents: 11175,
      averageCents: 2581, // 103.24 / 4 = 25.81
      voidedOrders: 2,
      voidedCents: 4330,
    });
    expect(close.totals.earlierOrderChanges.orders).toBe(0);
    expect(close.totals.tenders.cash).toEqual({
      receivedCents: 7924,
      refundedCents: 3706,
      netCents: 4218,
      tipCents: 0,
    });
    expect(close.totals.tenders.credit).toEqual({
      receivedCents: 4957,
      refundedCents: 500,
      netCents: 4457,
      tipCents: 0,
    });
    expect(close.totals.tenders.customerCredit.netCents).toBe(1000);
    expect(close.totals.tenders.shopNetCents).toBe(8675);
    expect(close.totals.tenders.shopRefundedCents).toBe(4206);

    // The sales report: the close's sales, plus the refunds given today.
    expect(sales.totals).toEqual({
      orders: 4,
      grossCents: 10624,
      discountCents: 300,
      netCents: 10324,
      taxCents: 851,
      feeCents: 0,
      totalCents: 11175,
      refundCount: 2,
      refundCents: 1500,
      netAfterRefundsCents: 8824,
    });
    for (const key of ['orders', 'grossCents', 'discountCents', 'netCents', 'taxCents'] as const)
      expect(sales.totals[key]).toBe(close.totals.sales[key]);
    expect(sales.totals.totalCents).toBe(close.totals.sales.totalCents);

    // The journal: sales, discounts, tax and "Refunds given" as the reports have them.
    expect(-journal('SALES')).toBe(sales.totals.grossCents);
    expect(journal('DISCOUNTS')).toBe(sales.totals.discountCents);
    expect(-journal('SALES') - journal('DISCOUNTS')).toBe(sales.totals.netCents);
    expect(journal('REFUNDS')).toBe(1500);
    expect(journal('REFUNDS')).toBe(sales.totals.refundCents);
    expect(-journal('SALES') - journal('DISCOUNTS') - journal('REFUNDS')).toBe(
      sales.totals.netAfterRefundsCents,
    );
    expect(-journal('SALES_TAX')).toBe(851);
    // Its money: the close's net per tender.
    expect(journal('CASH')).toBe(close.totals.tenders.cash.netCents);
    expect(journal('CARD_TERMINAL')).toBe(close.totals.tenders.credit.netCents);
    expect(journal('CUSTOMER_CREDIT_REDEEMED')).toBe(close.totals.tenders.customerCredit.netCents);

    // The close's shop money returned is the refunds plus the "money given back" undo (D3).
    expect(close.totals.tenders.shopRefundedCents).toBe(
      (sales.totals.refundCents ?? 0) +
        (ops.undone.byReason.find((u) => u.reason === 'MONEY_RETURNED')?.cents ?? 0),
    );
    // Every order was paid in full on the day: the shop's money plus customer credit is the
    // day's total less the refunds given.
    expect(close.totals.tenders.shopNetCents + close.totals.tenders.customerCredit.netCents).toBe(
      sales.totals.totalCents - (sales.totals.refundCents ?? 0),
    );

    // The summary: the sales report's totals, and the figures against Friday.
    expect(summary.totals).toEqual(sales.totals);
    expect(summary.figures.netCents.now).toBe(10324);
    expect(summary.figures.taxCents.now).toBe(851);
    expect(summary.figures.refundCents).toEqual({
      now: 1500,
      before: 0, // Friday's own refund was given on Saturday.
      change: 1500,
      changeBps: null,
    });
    expect(summary.figures.refundCount).toEqual({ now: 2, before: 0, change: 2, changeBps: null });
    // 88.24 against Friday's 30.00: 58.24 / 30.00 = 1.94133… → 19413 bps.
    expect(summary.figures.netAfterRefundsCents).toEqual({
      now: 8824,
      before: 3000,
      change: 5824,
      changeBps: 19413,
    });

    // The trend's day.
    expect(trend.days).toEqual([
      {
        date: D,
        orders: 4,
        netCents: 10324,
        refundCount: 2,
        refundCents: 1500,
        netAfterRefundsCents: 8824,
      },
    ]);
    expect(trend.totals).toEqual({
      orders: 4,
      grossCents: 10624,
      discountCents: 300,
      netCents: 10324,
      refundCount: 2,
      refundCents: 1500,
      netAfterRefundsCents: 8824,
    });
    expect(trend.previous.days).toEqual([
      {
        date: Y,
        orders: 1,
        netCents: 3000,
        refundCount: 0,
        refundCents: 0,
        netAfterRefundsCents: 3000,
      },
    ]);

    // Operations: Ana took the orders; Ben recorded the refunds and gave D3's cash back.
    const ana = ops.employees.find((e) => e.id === f.ana.employeeId);
    const ben = ops.employees.find((e) => e.id === f.ben.employeeId);
    expect(ana).toMatchObject({
      orders: 4,
      netCents: 10324,
      discountCount: 1,
      discountCents: 300,
      cancelledCount: 1, // D6
      cancelledCents: 1624,
      refundCount: 0,
      netAfterRefundsCents: 10324,
    });
    expect(ben).toMatchObject({
      orders: 0,
      netCents: 0,
      cancelledCount: 1, // D3, after the sale
      cancelledCents: 2706,
      undoneCount: 1,
      undoneCents: 2706,
      refundCount: 2,
      refundCents: 1500,
      netAfterRefundsCents: -1500,
    });
    expect(ops.employeeTotals).toMatchObject({
      orders: sales.totals.orders,
      netCents: sales.totals.netCents,
      refundCount: sales.totals.refundCount,
      refundCents: sales.totals.refundCents,
      netAfterRefundsCents: sales.totals.netAfterRefundsCents,
    });
    expect(ops.refunds).toMatchObject({ count: 2, cents: 1500 });
    expect(ops.cancellations).toMatchObject({
      count: close.totals.sales.voidedOrders,
      cents: close.totals.sales.voidedCents,
      sentOrders: 6,
    });
    // Its tenders are the close's net per tender (tips apart, none here).
    const tender = (t: string) => ops.tenders.rows.find((r) => r.tender === t);
    expect(tender('CASH')).toMatchObject({ count: 4, cents: close.totals.tenders.cash.netCents });
    expect(tender('CREDIT')).toMatchObject({
      count: 2,
      cents: close.totals.tenders.credit.netCents,
    });
    expect(tender('CUSTOMER_CREDIT')).toMatchObject({
      count: 1,
      cents: close.totals.tenders.customerCredit.netCents,
    });
    expect(ops.tenders.cents).toBe(
      close.totals.tenders.shopNetCents + close.totals.tenders.customerCredit.netCents,
    );

    // The refunds are never taken off the items: the product mix stays as sold.
    expect(
      sales.productMix.map((p) => [p.itemName, p.variantName, p.quantity, p.netCents]),
    ).toEqual([
      ['Cheese Pizza', 'Large', 2, 4698],
      ['½ Combination / ½ Hawaiian', 'Large', 1, 3429],
      ['Bread Sticks', 'Regular', 2, 1698],
      ['2 Liter Soda', 'Regular', 1, 499],
    ]);
    expect(sales.productMix.reduce((s, p) => s + p.netCents, 0)).toBe(sales.totals.netCents);
    expect(summary.items.reduce((s, p) => s + p.netCents, 0)).toBe(sales.totals.netCents);
    expect(summary.groups.reduce((s, g) => s + g.netCents, 0)).toBe(sales.totals.netCents);

    // Both 1:30 AMs are in Saturday's 1 AM hour: Bread Sticks 8.49 and the Cheese 24.99.
    expect(sales.hourly[1]).toEqual({ hour: 1, orders: 2, netCents: 3348 });
    expect(sales.hourly[12]).toEqual({ hour: 12, orders: 1, netCents: 3928 });
    expect(sales.hourly[13]).toEqual({ hour: 13, orders: 1, netCents: 3048 });
    expect(sales.hourly.reduce((s, h) => s + h.netCents, 0)).toBe(sales.totals.netCents);
  });

  it("yesterday keeps its full sale; its refund is today's (Q-128)", async () => {
    const f = await hardDay();
    const [sales, close, journal, trend] = await Promise.all([
      f.sales(Y),
      f.close(Y),
      f.journal(Y),
      f.trend(Y, D),
    ]);
    expect(sales.totals).toEqual({
      orders: 1,
      grossCents: 3000,
      discountCents: 0,
      netCents: 3000,
      taxCents: 248,
      feeCents: 0,
      totalCents: 3248,
      refundCount: 0,
      refundCents: 0,
      netAfterRefundsCents: 3000,
    });
    expect(close.totals.sales).toMatchObject({ orders: 1, netCents: 3000, taxCents: 248 });
    expect(close.totals.tenders.cash).toMatchObject({ netCents: 3248, refundedCents: 0 });
    expect(journal('REFUNDS')).toBe(0);
    expect(-journal('SALES')).toBe(3000);
    expect(journal('CASH')).toBe(3248);
    // Over both days the refunds are the two given on Saturday.
    expect(trend.days.map((d) => [d.date, d.refundCents, d.netAfterRefundsCents])).toEqual([
      [Y, 0, 3000],
      [D, 1500, 8824],
    ]);
    expect(trend.totals).toMatchObject({ netCents: 13324, refundCents: 1500 });
    expect(trend.totals.netAfterRefundsCents).toBe(13324 - 1500);
    const both = await f.sales(Y, D);
    expect(both.totals).toMatchObject({
      orders: 5,
      netCents: 13324,
      refundCount: 2,
      refundCents: 1500,
      netAfterRefundsCents: 11824,
    });
  });

  it('a cancel after the sale on a later day: the close keeps the sale on its day and reverses it on the cancel day; the reports agree over both days', async () => {
    const f = await shop();
    // Friday 6 PM: 20.00 + tax 1.65 = 21.65 cash, completed.
    f.clock.set('2026-10-31T01:00:00Z');
    const x = await f.order({
      by: f.ana,
      lines: [f.line('l0', COMBINATION, LARGE, 2000)],
      taxCents: 165,
    });
    const paid = await f.pay(x, f.ana, 'CASH', 2165);
    await f.complete(x, f.ana);
    // Saturday 1 PM: cancelled after the sale, the cash given back.
    f.clock.set('2026-10-31T20:00:00Z');
    await f.cancelAfterSale(x);
    await f.moneyBack(x, paid.paymentId);

    const [closeY, closeD, journalY, journalD, salesY, salesD, salesBoth, opsD] = await Promise.all(
      [
        f.close(Y),
        f.close(D),
        f.journal(Y),
        f.journal(D),
        f.sales(Y),
        f.sales(D),
        f.sales(Y, D),
        f.operations(D),
      ],
    );
    // The close: Friday's sale stays as Friday ended; Saturday reverses it.
    expect(closeY.totals.sales).toMatchObject({ orders: 1, netCents: 2000, taxCents: 165 });
    expect(closeD.totals.sales).toMatchObject({ orders: 0, netCents: 0 });
    expect(closeD.totals.earlierOrderChanges).toMatchObject({
      orders: 1,
      netCents: -2000,
      taxCents: -165,
      totalCents: -2165,
      voidedOrders: 1,
      voidedCents: 2165,
    });
    expect(closeD.totals.tenders.cash).toMatchObject({ netCents: -2165, refundedCents: 2165 });
    // The journal the same: Friday's sale, Saturday's reversal; not a refund.
    expect(-journalY('SALES')).toBe(2000);
    expect(journalD('SALES')).toBe(2000);
    expect(journalD('SALES_TAX')).toBe(165);
    expect(journalD('REFUNDS')).toBe(0);
    expect(journalD('CASH')).toBe(-2165);
    // The reports read the order as it is now: cancelled, so on no day; the money given back
    // is an undo, not a refund.
    expect(salesY.totals).toMatchObject({ orders: 0, netCents: 0, refundCents: 0 });
    expect(salesD.totals).toMatchObject({ orders: 0, netCents: 0, refundCents: 0 });
    expect(opsD.undone).toMatchObject({ count: 1, cents: 2165 });
    expect(opsD.refunds).toMatchObject({ count: 0, cents: 0 });
    // Over both days they agree: the close's net plus its earlier-order changes.
    const closeNet =
      closeY.totals.sales.netCents +
      closeY.totals.earlierOrderChanges.netCents +
      closeD.totals.sales.netCents +
      closeD.totals.earlierOrderChanges.netCents;
    expect(salesBoth.totals.netCents).toBe(closeNet);
    expect(salesBoth.totals.netCents).toBe(-journalY('SALES') - journalD('SALES'));
    expect(salesBoth.totals.netAfterRefundsCents).toBe(0);
  });

  it('reads in one read-only repeatable-read snapshot, or inside the one it is given (C4)', async () => {
    const seen = await inReportSnapshot(db, async (trx) => {
      const ro = await sql<{ transaction_read_only: string }>`SHOW transaction_read_only`.execute(
        trx,
      );
      const level = await sql<{
        transaction_isolation: string;
      }>`SHOW transaction_isolation`.execute(trx);
      // Inside a report's snapshot, a store run with it does not open another.
      const nested = await inReportSnapshot(trx, (inner) => Promise.resolve(inner === trx));
      return [ro.rows[0]?.transaction_read_only, level.rows[0]?.transaction_isolation, nested];
    });
    expect(seen).toEqual(['on', 'repeatable read', true]);
    await expect(
      inReportSnapshot(db, (trx) => sql`UPDATE locations SET name = name WHERE false`.execute(trx)),
    ).rejects.toThrow(/read-only transaction/);
  });
});
