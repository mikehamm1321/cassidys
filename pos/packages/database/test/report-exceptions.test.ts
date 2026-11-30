import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type {
  Adjustment,
  ExceptionKind,
  ExceptionsReport,
  OrderEventBody,
  OrderSnapshot,
} from '@cassidys/contracts';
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
import { StaffStore } from '../src/staff/store';
import { SalesReportStore } from '../src/reports/sales';
import { ExceptionsReportStore, exceptionSummary } from '../src/reports/exceptions';

/**
 * RPT-R4: the Exceptions report against hand-counted events. Orders and money are written
 * through the order, tender, refund, correction and register stores, as the operations report
 * tests do; every figure below is worked out by hand in the comments.
 */
const TABLES = ['orders', 'order_events', 'payments', 'money_commands', 'audit_logs'] as const;
const base = testDatabaseBaseUrl();
interface Actor {
  employeeId: string | null;
  deviceId: string;
}
interface Staff {
  employeeId: string;
  deviceId: string;
}

describe.skipIf(!base)('exceptions report (RPT-R4)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_exceptions'),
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
        name: 'Synthetic exceptions',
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
    const staffStore = new StaffStore(db);
    const employee = async (name: string, role: string): Promise<Staff> => {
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
      ben = await employee('Ben', 'MANAGER'),
      cal = await employee('Cal', 'COOK'),
      dee = await employee('Dee', 'CASHIER');
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const orders = new OrderStore(db, clock, systemIdGen),
      tenders = new TenderStore(db, clock, systemIdGen);
    const today = () => businessDate(clock.now(), 'America/Los_Angeles', '04:00');
    let number = 0;

    /** A priced line: `quantity` × `unitCents`. */
    const line = (lineId: string, quantity: number, unitCents: number) => ({
      lineId,
      itemId: 'x',
      itemName: 'Synthetic',
      variantId: 'regular',
      variantName: 'Regular',
      sizeKey: 'regular',
      quantity,
      taxCategoryId: 'food',
      components: [],
      unitCents,
      extendedCents: quantity * unitCents,
      discountCents: 0,
      taxableCents: quantity * unitCents,
      toppingCount: 0,
      kitchen: { name: 'Synthetic', modifiers: [] },
    });
    type Line = ReturnType<typeof line>;
    /** The quote for these lines and adjustments (no tax or fees: hand arithmetic only). */
    const quoteOf = (lines: Line[], adjustments: Adjustment[] = [], subtotal?: number) => {
      const subtotalCents = subtotal ?? lines.reduce((s, l) => s + l.extendedCents, 0);
      const discountCents = -adjustments.reduce((s, a) => s + a.cents, 0);
      return {
        ok: true as const,
        menuVersionId: menuId,
        lines,
        adjustments,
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
      };
    };
    /** A sent order by `by` (employee null: the website), numbered in turn. */
    const sentOrder = async (
      by: Actor,
      subtotalCents: number,
      opts: { channel?: OrderSnapshot['channel']; lines?: Line[] } = {},
    ): Promise<OrderSnapshot> => {
      const lines = opts.lines ?? [];
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId,
        revision: 1,
        channel: opts.channel ?? 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        fulfillmentStatus: 'READY',
        paymentStatus: 'UNPAID',
        displayNumber: ++number,
        businessDate: today(),
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: clock.nowIso(),
        submittedAt: clock.nowIso(),
        createdBy: by,
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        quote: quoteOf(lines, [], lines.length === 0 ? subtotalCents : undefined),
      };
      const events: OrderEventBody[] = [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
        { type: 'OrderSubmitted' },
      ];
      await orders.create({ snapshot, actor: by, occurredAt: clock.now(), events });
      return snapshot;
    };
    const many = async (by: Actor, count: number) => {
      for (let i = 0; i < count; i += 1) await sentOrder(by, 1000);
    };
    const revise = async (
      id: string,
      by: Actor,
      change: Partial<OrderSnapshot>,
      events: OrderEventBody[],
      approval?: { overrideId: string; permission: string; sessionId: string; challenge: string },
    ) => {
      const current = await orders.get(id);
      if (!current) throw new Error('Missing fixture order');
      clock.advanceMinutes(1);
      await orders.revise(id, current.revision, {
        snapshot: { ...current, ...change, revision: current.revision + 1 },
        actor: by,
        occurredAt: clock.now(),
        events,
        ...(approval === undefined ? {} : { approval }),
      });
    };
    const fire = (id: string, by: Actor) =>
      revise(id, by, { fulfillmentStatus: 'IN_PRODUCTION' }, [{ type: 'OrderFired' }]);
    const complete = (id: string, by: Staff) =>
      revise(id, by, { fulfillmentStatus: 'COMPLETED' }, [{ type: 'OrderCompleted' }]);
    const revisionOf = async (id: string) => (await orders.get(id))?.revision ?? 0;
    const pay = async (id: string, by: Staff, tender: 'CASH' | 'CREDIT', amountCents: number) => {
      clock.advanceMinutes(1);
      return tenders.record(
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
    };
    const undo = async (id: string, paymentId: string, by: Staff) => {
      clock.advanceMinutes(1);
      return tenders.undo(
        locationId,
        { paymentId, orderId: id, expectedRevision: await revisionOf(id), reason: 'WRONG_BUTTON' },
        { actor: by, key: systemIdGen.next(), canRecord: true, canRefund: true },
      );
    };
    const refund = async (
      id: string,
      paymentId: string,
      by: Staff,
      amountCents: number,
      reason: string,
    ) => {
      clock.advanceMinutes(1);
      return new TenderRefundStore(db, clock, systemIdGen).refund(
        locationId,
        { paymentId, orderId: id, expectedRevision: await revisionOf(id), amountCents, reason },
        { actor: by, key: systemIdGen.next(), canRefund: true },
      );
    };
    const correct = async (id: string, paymentId: string, by: Staff, tender: 'CASH' | 'CREDIT') => {
      clock.advanceMinutes(1);
      return new TenderCorrectionStore(db, clock, systemIdGen).correct(
        locationId,
        {
          paymentId,
          orderId: id,
          expectedRevision: await revisionOf(id),
          tender,
          reason: 'customer Smith paid with a card after all',
        },
        { actor: by, key: systemIdGen.next(), canCorrect: true },
      );
    };
    /** A session for `who` (an approval is spent only by the session that asked for it). */
    const session = async (who: Staff) => {
      const id = systemIdGen.next();
      await staffStore.createSession({
        id,
        locationId,
        employeeId: who.employeeId,
        deviceId,
        tokenHash: id,
        now: clock.now(),
        expiresAt: new Date(clock.now().getTime() + 3_600_000),
        idleTimeoutSeconds: 3600,
      });
      return id;
    };
    /** `approver` approves `permission` for `sessionId` (not yet spent). */
    const approve = async (approver: Staff, sessionId: string, permission: string) => {
      const id = systemIdGen.next(),
        challenge = 'c'.repeat(64);
      await staffStore.createOverride({
        id,
        locationId,
        approvedByEmployeeId: approver.employeeId,
        requestedBySessionId: sessionId,
        deviceId,
        permission: permission as 'NO_SALE',
        reason: 'synthetic approval text for Mrs Lopez',
        createdAt: clock.now(),
        expiresAt: new Date(clock.now().getTime() + 600_000),
        challenge,
      });
      return { overrideId: id, permission, sessionId, challenge };
    };
    const register = new RegisterStore(db, clock, systemIdGen);
    const printerId = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: locationId,
        name: 'Drawer',
        transport: 'TCP',
        profile: 'escpos',
        host: '192.0.2.1',
        port: 9100,
        enabled: true,
      })
      .execute();
    await register.setDrawer(locationId, { printerId }, ben);
    const noSale = async (
      by: Staff,
      opts: {
        note?: string;
        approval?: { overrideId: string; sessionId: string; challenge: string };
      } = {},
    ) => {
      clock.advanceMinutes(1);
      await register.noSale(locationId, opts.note === undefined ? {} : { note: opts.note }, {
        actor: by,
        key: systemIdGen.next(),
        canNoSale: opts.approval === undefined,
        ...(opts.approval === undefined ? {} : { approval: opts.approval }),
      });
    };
    const report = (from: string, to = from, rowLimit?: number) =>
      new ExceptionsReportStore(db, rowLimit === undefined ? {} : { rowLimit }).report(
        locationId,
        { from, to },
        clock.now(),
      );
    return {
      clock,
      locationId,
      ana,
      ben,
      cal,
      dee,
      web: { employeeId: null, deviceId } as Actor,
      line,
      quoteOf,
      sentOrder,
      many,
      revise,
      fire,
      complete,
      pay,
      undo,
      refund,
      correct,
      session,
      approve,
      noSale,
      report,
      sales: (from: string) =>
        new SalesReportStore(db).report(locationId, { from, to: from }, clock.now()),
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
   * Tuesday 2026-11-10 (Los Angeles), hand-counted. Orders taken (counted as the sales report
   * counts them): Ana 20, Ben 20, Dee 20, Cal 4, the website 1.
   *
   * Changed after the kitchen got it:
   *  K1 (Ana): L1 3 × $10.00, L2 1 × $5.00. Before the kitchen: Ana lowers L1 to 2 (not listed).
   *     Fired. Ben lowers L1 to 1: $25.00 → $15.00, $10.00 off. Ana adds L3 1 × $3.00 (an
   *     addition: not listed). Ana removes L2 with Ben's approval: $18.00 → $13.00, $5.00 off.
   *  W  (website): L1 2 × $6.00, fired; lowered to 1 with no employee recorded: $6.00 off,
   *     on the Website row.
   * Discount after payment: D1 (Ana) $20.00, Ana takes $20.00 cash, Ben undoes it (Wrong
   *  button: payment undone $20.00), Ben gives $5.00 off typed "friend of the owner" (Other),
   *  Ana takes $15.00 cash. D2 (Ben): a coupon before any payment: not listed.
   * Tender corrected: B (Dee) $10.00 credit, completed, Ben moves it to cash.
   * Cancelled after the sale: C1 (Ana) $15.00 completed, Ben cancels "Customer complaint";
   *  C2 (Ana) $9.00 completed, Ana cancels with Ben's approval, typed (Other). Neither counts
   *  as an order taken.
   * Refunds: H (Dee) $25.00 cash, completed; Ben refunds $5.00 Quality, $2.00 typed (Other),
   *  $3.00 Late.
   * No Sale: Ana 3 (the second with a typed note: Other), Dee 1, Cal 2, then Cal 1 more with
   *  Ben's approval. One more by Ana at 3:59 AM on the 10th belongs to the 9th.
   * Approvals spent: Ben's for K1's removal (asked by Ana), Ben's for Cal's No Sale. One
   *  approval never spent: not listed.
   */
  async function scenario() {
    // 3:58:00 AM in Los Angeles on the 10th, plus the helper's minute: 3:59 AM, the 9th.
    const f = await shop('2026-11-10T11:58:00Z');
    await f.noSale(f.ana);
    f.clock.set('2026-11-10T20:00:00Z');

    const anaSession = await f.session(f.ana),
      calSession = await f.session(f.cal);

    // K1
    const l1 = (q: number) => f.line('L1', q, 1000),
      l2 = f.line('L2', 1, 500),
      l3 = f.line('L3', 1, 300);
    const k1 = await f.sentOrder(f.ana, 0, { lines: [l1(3), l2] });
    await f.revise(k1.id, f.ana, { quote: f.quoteOf([l1(2), l2]) }, [lineChanged('L1')]);
    await f.fire(k1.id, f.ana);
    await f.revise(k1.id, f.ben, { quote: f.quoteOf([l1(1), l2]) }, [lineChanged('L1')]);
    await f.revise(k1.id, f.ana, { quote: f.quoteOf([l1(1), l2, l3]) }, [lineAdded('L3')]);
    const voidApproval = await f.approve(f.ben, anaSession, 'ORDER_VOID_SENT');
    await f.revise(
      k1.id,
      f.ana,
      { quote: f.quoteOf([l1(1), l3]) },
      [{ type: 'LineVoided', lineId: 'L2', reason: 'removed after sending' }],
      voidApproval,
    );

    // W: the website's order.
    const w = await f.sentOrder(f.web, 0, { channel: 'WEB', lines: [f.line('L1', 2, 600)] });
    await f.fire(w.id, f.web);
    await f.revise(w.id, f.web, { quote: f.quoteOf([f.line('L1', 1, 600)]) }, [lineChanged('L1')]);

    // D1 and D2
    const d1 = await f.sentOrder(f.ana, 2000);
    const d1Paid = await f.pay(d1.id, f.ana, 'CASH', 2000);
    await f.undo(d1.id, d1Paid.paymentId, f.ben);
    await f.revise(d1.id, f.ben, { quote: f.quoteOf([], [manual(500)], 2000) }, [
      {
        type: 'AdjustmentApplied',
        adjustment: {
          kind: 'MANUAL',
          discount: { kind: 'AMOUNT', cents: 500, reason: 'friend of the owner' },
        },
      },
    ]);
    await f.pay(d1.id, f.ana, 'CASH', 1500);
    const d2 = await f.sentOrder(f.ben, 1000);
    await f.revise(d2.id, f.ben, { quote: f.quoteOf([], [coupon(100)], 1000) }, [
      { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'SAVE' } },
    ]);
    await f.pay(d2.id, f.ben, 'CASH', 900);

    // B
    const b = await f.sentOrder(f.dee, 1000);
    const bPaid = await f.pay(b.id, f.dee, 'CREDIT', 1000);
    await f.complete(b.id, f.dee);
    await f.correct(b.id, bPaid.paymentId, f.ben, 'CASH');

    // C1 and C2
    const c1 = await f.sentOrder(f.ana, 1500);
    await f.complete(c1.id, f.ana);
    await f.revise(c1.id, f.ben, { fulfillmentStatus: 'CANCELLED' }, [
      {
        type: 'OrderCancelledAfterSale',
        reason: 'Customer complaint',
        from: 'COMPLETED',
        approvedBy: f.ben.employeeId,
      },
    ]);
    const c2 = await f.sentOrder(f.ana, 900);
    await f.complete(c2.id, f.ana);
    await f.revise(c2.id, f.ana, { fulfillmentStatus: 'CANCELLED' }, [
      {
        type: 'OrderCancelledAfterSale',
        reason: 'he was rude to Maria',
        from: 'COMPLETED',
        approvedBy: f.ben.employeeId,
      },
    ]);

    // H
    const h = await f.sentOrder(f.dee, 2500);
    const hPaid = await f.pay(h.id, f.dee, 'CASH', 2500);
    await f.complete(h.id, f.dee);
    await f.refund(h.id, hPaid.paymentId, f.ben, 500, 'Quality');
    await f.refund(h.id, hPaid.paymentId, f.ben, 200, 'customer Smith was unhappy');
    await f.refund(h.id, hPaid.paymentId, f.ben, 300, 'Late');

    // The rest of the orders taken: Ana 20 (K1, D1 + 18), Ben 20 (D2 + 19), Dee 20 (B, H + 18).
    await f.many(f.ana, 18);
    await f.many(f.ben, 19);
    await f.many(f.dee, 18);
    await f.many(f.cal, 4);

    // No Sale
    await f.noSale(f.ana);
    await f.noSale(f.ana, { note: 'change for the tip jar' });
    await f.noSale(f.ana);
    await f.noSale(f.dee);
    await f.noSale(f.cal);
    await f.noSale(f.cal);
    const drawerApproval = await f.approve(f.ben, calSession, 'NO_SALE');
    await f.noSale(f.cal, { approval: drawerApproval });
    await f.approve(f.ben, anaSession, 'REFUND'); // never spent
    return { f, k1, w, d1, b, c1, c2, h };
  }

  const lineChanged = (lineId: string): OrderEventBody => ({
    type: 'LineChanged',
    lineId,
    line: { lineId, itemId: 'x', variantId: 'regular', quantity: 1, modifiers: [] },
  });
  const lineAdded = (lineId: string): OrderEventBody => ({
    type: 'LineAdded',
    line: { lineId, itemId: 'x', variantId: 'regular', quantity: 1, modifiers: [] },
  });

  const rowsOf = (r: ExceptionsReport) =>
    r.rows.map((x) => [
      x.kind,
      x.orderNumber,
      x.employee.name,
      x.amountCents,
      x.reason,
      x.detail,
      x.action,
      x.approvedBy,
    ]);
  const kindsOf = (r: ExceptionsReport, name: string) => {
    const e = r.employees.find((x) => x.name === name);
    if (e === undefined) throw new Error(`No row for ${name}`);
    return Object.fromEntries(
      e.kinds.map((k) => [k.kind, [k.count, k.ratePer100Hundredths, k.aboveUsual]]),
    ) as Record<ExceptionKind, [number, number | null, boolean]>;
  };

  it('lists each kind by kind and time, with fixed reasons only, as hand-counted', async () => {
    const { f, k1, w, d1, b, c1, c2, h } = await scenario();
    const r = await f.report('2026-11-10');
    expect(r.label).toBe('TO_REVIEW');
    expect(rowsOf(r)).toEqual([
      [
        'CHANGED_AFTER_KITCHEN',
        k1.displayNumber,
        'Ben',
        1000,
        null,
        'Quantity lowered',
        null,
        null,
      ],
      ['CHANGED_AFTER_KITCHEN', k1.displayNumber, 'Ana', 500, null, 'Line removed', null, null],
      [
        'CHANGED_AFTER_KITCHEN',
        w.displayNumber,
        'Website',
        600,
        null,
        'Quantity lowered',
        null,
        null,
      ],
      [
        'DISCOUNT_AFTER_PAYMENT',
        d1.displayNumber,
        'Ben',
        500,
        'Other',
        'Manual discount',
        null,
        null,
      ],
      ['PAYMENT_UNDONE', d1.displayNumber, 'Ben', 2000, 'Wrong button', 'Cash', null, null],
      ['TENDER_CORRECTED', b.displayNumber, 'Ben', 1000, 'Other', 'Credit to Cash', null, null],
      [
        'CANCELLED_AFTER_SALE',
        c1.displayNumber,
        'Ben',
        1500,
        'Customer complaint',
        'Was completed',
        null,
        null,
      ],
      ['CANCELLED_AFTER_SALE', c2.displayNumber, 'Ana', 900, 'Other', 'Was completed', null, 'Ben'],
      ['REFUND', h.displayNumber, 'Ben', 500, 'Quality', 'Cash', null, null],
      ['REFUND', h.displayNumber, 'Ben', 200, 'Other', 'Cash', null, null],
      ['REFUND', h.displayNumber, 'Ben', 300, 'Late', 'Cash', null, null],
      ['NO_SALE', null, 'Ana', null, null, null, null, null],
      ['NO_SALE', null, 'Ana', null, 'Other', null, null, null],
      ['NO_SALE', null, 'Ana', null, null, null, null, null],
      ['NO_SALE', null, 'Dee', null, null, null, null, null],
      ['NO_SALE', null, 'Cal', null, null, null, null, null],
      ['NO_SALE', null, 'Cal', null, null, null, null, null],
      ['NO_SALE', null, 'Cal', null, null, null, null, 'Ben'],
      [
        'MANAGER_OVERRIDE',
        k1.displayNumber,
        'Ana',
        null,
        null,
        'Remove an item the kitchen had',
        'ORDER_VOID_SENT',
        'Ben',
      ],
      ['MANAGER_OVERRIDE', null, 'Cal', null, null, 'Open the register', 'NO_SALE', 'Ben'],
    ]);
    // Within a kind, earliest first; every row on the 10th.
    for (let i = 1; i < r.rows.length; i += 1) {
      const [a, z] = [r.rows[i - 1], r.rows[i]];
      if (a?.kind === z?.kind)
        expect(Date.parse(z?.at ?? '')).toBeGreaterThan(Date.parse(a?.at ?? ''));
    }
    expect(new Set(r.rows.map((x) => x.businessDate))).toEqual(new Set(['2026-11-10']));
    expect(r.rows[0]?.orderId).toBe(k1.id);
    expect(r.rows.find((x) => x.kind === 'NO_SALE')?.orderId).toBeNull();
    expect(r.truncated).toBe(false);
    expect(r.totalRows).toBe(20);
    expect(r.totals).toEqual([
      { kind: 'CHANGED_AFTER_KITCHEN', count: 3, amountCents: 2100 },
      { kind: 'DISCOUNT_AFTER_PAYMENT', count: 1, amountCents: 500 },
      { kind: 'PAYMENT_UNDONE', count: 1, amountCents: 2000 },
      { kind: 'TENDER_CORRECTED', count: 1, amountCents: 1000 },
      { kind: 'CANCELLED_AFTER_SALE', count: 2, amountCents: 2400 },
      { kind: 'REFUND', count: 3, amountCents: 1000 },
      { kind: 'NO_SALE', count: 7, amountCents: 0 },
      { kind: 'MANAGER_OVERRIDE', count: 2, amountCents: 0 },
    ]);
    // No typed reason, note or approval text, and no customer detail, leaves the hub.
    expect(JSON.stringify(r)).not.toMatch(/Smith|Maria|rude|friend|tip jar|Lopez|after sending/);
  });

  it('rates each employee per 100 orders against the median of those with 20 or more', async () => {
    const { f } = await scenario();
    const r = await f.report('2026-11-10');
    // The same orders as the sales report: 20 + 20 + 20 + 4 + 1 = 65.
    expect(r.employees.map((e) => [e.kind, e.name, e.orders])).toEqual([
      ['EMPLOYEE', 'Ana', 20],
      ['EMPLOYEE', 'Ben', 20],
      ['EMPLOYEE', 'Cal', 4],
      ['EMPLOYEE', 'Dee', 20],
      ['CHANNEL', 'Website', 1],
    ]);
    expect((await f.sales('2026-11-10')).totals.orders).toBe(65);
    expect(r.medianMinOrders).toBe(20);
    // Ana, Ben and Dee are compared (Cal took 4 orders). Rates in hundredths per 100 orders:
    // 1 of 20 = 5.00 per 100 = 500. Medians of three: the middle one.
    //   changed: Ana 500, Ben 500, Dee 0 → 500      cancelled: 500, 500, 0 → 500
    //   No Sale: Ana 1500, Ben 0, Dee 500 → 500      (with Cal's 7500 it would be 1000)
    //   approvals: Ana 500, Ben 0, Dee 0 → 0         (with Cal's 2500 it would be 250)
    //   discount, undone, corrected: 0, 0, 500 → 0   refunds: 0, 0, 1500 → 0
    expect(r.medians).toEqual([
      { kind: 'CHANGED_AFTER_KITCHEN', employeesCompared: 3, medianPer100Hundredths: 500 },
      { kind: 'DISCOUNT_AFTER_PAYMENT', employeesCompared: 3, medianPer100Hundredths: 0 },
      { kind: 'PAYMENT_UNDONE', employeesCompared: 3, medianPer100Hundredths: 0 },
      { kind: 'TENDER_CORRECTED', employeesCompared: 3, medianPer100Hundredths: 0 },
      { kind: 'CANCELLED_AFTER_SALE', employeesCompared: 3, medianPer100Hundredths: 500 },
      { kind: 'REFUND', employeesCompared: 3, medianPer100Hundredths: 0 },
      { kind: 'NO_SALE', employeesCompared: 3, medianPer100Hundredths: 500 },
      { kind: 'MANAGER_OVERRIDE', employeesCompared: 3, medianPer100Hundredths: 0 },
    ]);
    // Above usual: 3 or more events and at least twice the median.
    //   Ana No Sale 3, 1500 ≥ 2 × 500 → yes.  Ben refunds 3, 1500 ≥ 2 × 0 → yes.
    //   Cal No Sale 3 of 4 orders, 7500 ≥ 1000 → yes (outside the median, still rated).
    //   Everything else has fewer than 3 events.
    expect(kindsOf(r, 'Ana')).toEqual({
      CHANGED_AFTER_KITCHEN: [1, 500, false],
      DISCOUNT_AFTER_PAYMENT: [0, 0, false],
      PAYMENT_UNDONE: [0, 0, false],
      TENDER_CORRECTED: [0, 0, false],
      CANCELLED_AFTER_SALE: [1, 500, false],
      REFUND: [0, 0, false],
      NO_SALE: [3, 1500, true],
      MANAGER_OVERRIDE: [1, 500, false],
    });
    expect(kindsOf(r, 'Ben')).toEqual({
      CHANGED_AFTER_KITCHEN: [1, 500, false],
      DISCOUNT_AFTER_PAYMENT: [1, 500, false],
      PAYMENT_UNDONE: [1, 500, false],
      TENDER_CORRECTED: [1, 500, false],
      CANCELLED_AFTER_SALE: [1, 500, false],
      REFUND: [3, 1500, true],
      NO_SALE: [0, 0, false],
      MANAGER_OVERRIDE: [0, 0, false],
    });
    expect(kindsOf(r, 'Cal')).toEqual({
      CHANGED_AFTER_KITCHEN: [0, 0, false],
      DISCOUNT_AFTER_PAYMENT: [0, 0, false],
      PAYMENT_UNDONE: [0, 0, false],
      TENDER_CORRECTED: [0, 0, false],
      CANCELLED_AFTER_SALE: [0, 0, false],
      REFUND: [0, 0, false],
      NO_SALE: [3, 7500, true],
      MANAGER_OVERRIDE: [1, 2500, false],
    });
    expect(kindsOf(r, 'Dee')).toMatchObject({ NO_SALE: [1, 500, false] });
    // The website is never a person: its own row, never flagged (1 change of 1 order = 100.00).
    expect(kindsOf(r, 'Website')).toMatchObject({ CHANGED_AFTER_KITCHEN: [1, 10_000, false] });
    expect(r.employees.find((e) => e.name === 'Website')?.id).toBe('WEB');
  });

  it('keeps to the business days asked for, lists at most the row limit, and writes nothing', async () => {
    const { f } = await scenario();
    // The 3:59 AM No Sale on the 10th is the 9th's.
    const ninth = await f.report('2026-11-09');
    expect(rowsOf(ninth)).toEqual([['NO_SALE', null, 'Ana', null, null, null, null, null]]);
    expect(ninth.rows[0]?.businessDate).toBe('2026-11-09');
    expect(ninth.employees.map((e) => [e.name, e.orders])).toEqual([['Ana', 0]]);
    // No orders taken: a rate of nothing, and no one to compare with.
    expect(kindsOf(ninth, 'Ana').NO_SALE).toEqual([1, null, false]);
    expect(ninth.medians.every((m) => m.medianPer100Hundredths === null)).toBe(true);
    expect((await f.report('2026-11-09', '2026-11-10')).totalRows).toBe(21);

    // At most the row limit (500 in the route; 5 here), by kind then time; totals count all.
    const short = await f.report('2026-11-10', '2026-11-10', 5);
    expect(short.rows.map((x) => x.kind)).toEqual([
      'CHANGED_AFTER_KITCHEN',
      'CHANGED_AFTER_KITCHEN',
      'CHANGED_AFTER_KITCHEN',
      'DISCOUNT_AFTER_PAYMENT',
      'PAYMENT_UNDONE',
    ]);
    expect(short.truncated).toBe(true);
    expect(short.totalRows).toBe(20);
    expect(short.totals.find((t) => t.kind === 'NO_SALE')?.count).toBe(7);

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
    const empty = await f.report('2026-11-01', '2026-11-07');
    expect(empty.rows).toEqual([]);
    expect(empty.employees).toEqual([]);
    expect(empty.totals.every((t) => t.count === 0 && t.amountCents === 0)).toBe(true);
    expect(await counts()).toEqual(before);

    // Another shop's events are not this shop's.
    const other = await shop();
    await other.noSale(other.ana);
    expect((await f.report('2026-11-10')).totalRows).toBe(20);
    expect((await other.report('2026-11-10')).totalRows).toBe(1);
  });
});

describe('exception rates and medians (RPT-R4, by hand)', () => {
  const person = (name: string, kind: 'EMPLOYEE' | 'CHANNEL' = 'EMPLOYEE') => ({
    id: name,
    kind,
    name,
  });
  const noSale = (summary: ReturnType<typeof exceptionSummary>, name: string) =>
    summary.employees.find((e) => e.name === name)?.kinds.find((k) => k.kind === 'NO_SALE');
  const medianOf = (summary: ReturnType<typeof exceptionSummary>) =>
    summary.medians.find((m) => m.kind === 'NO_SALE');

  it('takes the mean of the middle two for an even number, exactly', () => {
    // A 1 of 20 (5.00 per 100), B 1 of 40 (2.50): median (1/20 + 1/40) / 2 = 3/80 = 3.75.
    // C 3 of 10 is under 20 orders: not in the median, 30.00 ≥ 7.50 and 3 events: above usual.
    // D 3 events and no orders: no rate, never flagged. The website's 25 orders: never compared.
    const s = exceptionSummary([
      { person: person('A'), orders: 20, counts: { NO_SALE: 1 } },
      { person: person('B'), orders: 40, counts: { NO_SALE: 1 } },
      { person: person('C'), orders: 10, counts: { NO_SALE: 3 } },
      { person: person('D'), orders: 0, counts: { NO_SALE: 3 } },
      { person: person('Website', 'CHANNEL'), orders: 25, counts: { NO_SALE: 25 } },
    ]);
    expect(medianOf(s)).toEqual({
      kind: 'NO_SALE',
      employeesCompared: 2,
      medianPer100Hundredths: 375,
    });
    expect(noSale(s, 'A')).toMatchObject({ ratePer100Hundredths: 500, aboveUsual: false });
    expect(noSale(s, 'B')).toMatchObject({ ratePer100Hundredths: 250, aboveUsual: false });
    expect(noSale(s, 'C')).toMatchObject({ ratePer100Hundredths: 3000, aboveUsual: true });
    expect(noSale(s, 'D')).toMatchObject({
      count: 3,
      ratePer100Hundredths: null,
      aboveUsual: false,
    });
    expect(noSale(s, 'Website')).toMatchObject({ ratePer100Hundredths: 10_000, aboveUsual: false });
    expect(s.employees.map((e) => e.name)).toEqual(['A', 'B', 'C', 'D', 'Website']);
  });

  it('flags a rate of exactly twice the median, and rounds half up', () => {
    // A 1 of 60 (1.666… → 167), B 3 of 30 (10.00), C 2 of 40 (5.00): median 1/20 (500).
    // B is exactly twice it with 3 events: above usual. 1 of 20000 = 0.005 → 0.01 (half up).
    const s = exceptionSummary([
      { person: person('A'), orders: 60, counts: { NO_SALE: 1 } },
      { person: person('B'), orders: 30, counts: { NO_SALE: 3 } },
      { person: person('C'), orders: 40, counts: { NO_SALE: 2 } },
      { person: person('E'), orders: 19, counts: {} },
    ]);
    expect(medianOf(s)?.medianPer100Hundredths).toBe(500);
    expect(noSale(s, 'A')?.ratePer100Hundredths).toBe(167);
    expect(noSale(s, 'B')).toMatchObject({ ratePer100Hundredths: 1000, aboveUsual: true });
    expect(noSale(s, 'E')).toMatchObject({ count: 0, ratePer100Hundredths: 0 });
    const tiny = exceptionSummary([
      { person: person('F'), orders: 20_000, counts: { NO_SALE: 1 } },
    ]);
    expect(noSale(tiny, 'F')?.ratePer100Hundredths).toBe(1);
    // Nobody with 20 orders: no median, nobody flagged.
    const none = exceptionSummary([{ person: person('G'), orders: 5, counts: { NO_SALE: 5 } }]);
    expect(medianOf(none)).toEqual({
      kind: 'NO_SALE',
      employeesCompared: 0,
      medianPer100Hundredths: null,
    });
    expect(noSale(none, 'G')).toMatchObject({ ratePer100Hundredths: 10_000, aboveUsual: false });
  });
});
