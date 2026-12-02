import { createHash } from 'node:crypto';
import type { OrderSnapshot, PricedLine } from '@cassidys/contracts';
import { businessDate, systemIdGen } from '@cassidys/domain';
import type { Db } from '../../src/db';
import { TenderRefundStore } from '../../src/accounting/tender-refund';
import { businessDayFixture } from './business-day-fixture';

const id = () => systemIdGen.next();

/** One priced line, so the journal export finds lines that add up to the order. */
function line(cents: number): PricedLine {
  return {
    lineId: id(),
    itemId: 'pizza',
    itemName: 'Pizza',
    variantId: 'large',
    variantName: 'Large',
    sizeKey: 'large',
    quantity: 1,
    taxCategoryId: 'food',
    components: [],
    unitCents: cents,
    extendedCents: cents,
    discountCents: 0,
    taxableCents: cents,
    toppingCount: 0,
    kitchen: { name: '', modifiers: [] },
  };
}

/**
 * ADR-0019 day fixture: the business-day fixture (Los Angeles, 04:00 cutoff, its MANAGER) plus
 * a customer's file with credit on it and every way to pay, undo, cancel and refund. Credit is
 * given by hand (another store's work), as `tender-customer-credit.test.ts` gives it; a payment
 * by credit goes through `TenderStore.recordCustomerCredit` with an approval written for it.
 */
export async function customerCreditDay(db: Db, at?: string) {
  const f = await businessDayFixture(db, at);
  const menuId = (
    await db
      .selectFrom('menu_versions')
      .select('id')
      .where('location_id', '=', f.locationId)
      .executeTakeFirstOrThrow()
  ).id;
  const sessionId = id();
  await db
    .insertInto('staff_sessions')
    .values({
      id: sessionId,
      location_id: f.locationId,
      employee_id: f.actor.employeeId,
      device_id: f.actor.deviceId,
      token_hash: createHash('sha256').update(sessionId).digest('hex'),
      created_at: f.clock.now(),
      last_seen_at: f.clock.now(),
      expires_at: new Date(f.clock.now().getTime() + 30 * 24 * 3_600_000),
      idle_timeout_seconds: 120,
      revoked_at: null,
      revoke_reason: null,
    })
    .execute();
  const approval = async () => {
    const overrideId = id();
    const challenge = createHash('sha256').update(`pay ${overrideId}`).digest('hex');
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: f.locationId,
        approved_by_employee_id: f.actor.employeeId,
        requested_by_session_id: sessionId,
        device_id: f.actor.deviceId,
        permission: 'CUSTOMER_CREDIT',
        reason: 'customer credit',
        created_at: f.clock.now(),
        expires_at: new Date(f.clock.now().getTime() + 90_000),
        consumed_at: null,
        challenge,
      })
      .execute();
    return { overrideId, sessionId, challenge };
  };

  async function customer(cents: number): Promise<string> {
    const customerId = id(),
      overrideId = id(),
      entryId = id();
    await db
      .insertInto('customers')
      .values({ id: customerId, location_id: f.locationId, name: 'Dana R.' })
      .execute();
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: f.locationId,
        approved_by_employee_id: f.actor.employeeId,
        requested_by_session_id: sessionId,
        device_id: f.actor.deviceId,
        permission: 'CUSTOMER_CREDIT',
        reason: 'synthetic grant',
        created_at: f.clock.now(),
        expires_at: new Date(f.clock.now().getTime() + 90_000),
        consumed_at: f.clock.now(),
        challenge: createHash('sha256').update(`grant ${entryId}`).digest('hex'),
      })
      .execute();
    await db
      .insertInto('customer_credit_entries')
      .values({
        id: entryId,
        location_id: f.locationId,
        customer_id: customerId,
        kind: 'GRANT',
        cents,
        order_id: null,
        payment_id: null,
        reason: 'burnt pizza',
        employee_id: f.actor.employeeId,
        approved_by_employee_id: f.actor.employeeId,
        override_id: overrideId,
        device_id: f.actor.deviceId,
        request_key: `grant:${entryId}`,
        created_at: f.clock.now(),
      })
      .execute();
    return customerId;
  }

  /** A sent order for `customerId`, priced at `totalCents` (no tax), today or taken ahead. */
  async function order(
    totalCents: number,
    customerId: string | null,
    ahead?: { scheduledAt: string },
  ): Promise<string> {
    const now = f.clock.nowIso();
    const snapshot: OrderSnapshot = {
      id: id(),
      locationId: f.locationId,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', ...(ahead ? { scheduledAt: ahead.scheduledAt } : {}) },
      fulfillmentStatus: ahead ? 'ACCEPTED' : 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: ahead ? null : businessDate(f.clock.now(), 'America/Los_Angeles', '04:00'),
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: f.actor,
      createdAt: now,
      updatedAt: now,
      ...(customerId === null
        ? {}
        : { customer: { customerId, customerVersion: 1, name: 'Dana R.', flags: [] } }),
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [line(totalCents)],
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
    await f.orders.create({
      snapshot,
      actor: f.actor,
      occurredAt: f.clock.now(),
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
    });
    return snapshot.id;
  }

  const current = async (orderId: string) => {
    const o = await f.orders.get(orderId);
    if (!o) throw new Error('Missing fixture order');
    return o;
  };
  const due = async (orderId: string) => {
    const o = await current(orderId);
    const paid = await db
      .selectFrom('payments')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount_cents'), eb.val('0')).as('paid'))
      .where('order_id', '=', orderId)
      .executeTakeFirstOrThrow();
    return {
      revision: o.revision,
      dueCents: (o.quote.ok ? o.quote.totalCents : 0) - Number(paid.paid),
    };
  };

  /** Pays `amountCents` of what the order owes now with its customer's credit. */
  async function payCredit(orderId: string, amountCents: number) {
    const { revision, dueCents } = await due(orderId);
    return f.tenders.recordCustomerCredit(
      f.locationId,
      { orderId, expectedRevision: revision, amountCents, dueCents },
      { actor: f.actor, key: id(), canRecord: true, approval: await approval() },
    );
  }
  /** Pays `amountCents` of what the order owes now in Cash or Credit (the card terminal). */
  async function pay(orderId: string, tender: 'CASH' | 'CREDIT', amountCents: number) {
    const { revision, dueCents } = await due(orderId);
    return f.tenders.record(
      f.locationId,
      {
        orderId,
        expectedRevision: revision,
        tender,
        amountCents,
        dueCents,
        ...(tender === 'CASH' ? { tenderedCents: amountCents } : {}),
      },
      { actor: f.actor, key: id(), canRecord: true },
    );
  }
  async function undo(
    orderId: string,
    paymentId: string,
    reason: 'WRONG_BUTTON' | 'NOT_PAID' | 'MONEY_RETURNED',
  ) {
    return f.tenders.undo(
      f.locationId,
      { paymentId, orderId, expectedRevision: (await current(orderId)).revision, reason },
      { actor: f.actor, key: id(), canRecord: true, canRefund: true },
    );
  }
  /** Cancels by hand; the hub's automatic return of credit is a separate step (returnCredit). */
  async function cancel(orderId: string) {
    const o = await current(orderId);
    return f.orders.revise(orderId, o.revision, {
      snapshot: { ...o, revision: o.revision + 1, fulfillmentStatus: 'CANCELLED' },
      events: [{ type: 'OrderCancelled', reason: 'customer left' }],
      actor: f.actor,
      occurredAt: f.clock.now(),
    });
  }
  const returnCredit = (orderId: string) =>
    f.tenders.returnCreditAfterCancel(f.locationId, orderId, f.actor);
  async function refund(orderId: string, paymentId: string, amountCents: number) {
    return new TenderRefundStore(db, f.clock, systemIdGen).refund(
      f.locationId,
      {
        paymentId,
        orderId,
        expectedRevision: (await current(orderId)).revision,
        amountCents,
        reason: 'Synthetic complaint',
      },
      { actor: f.actor, key: id(), canRefund: true },
    );
  }

  /**
   * The hand-worked day of ADR-0019's books (all amounts tax-free, cents):
   *  A 2000 whole by credit;           B 3000 = 1000 credit + 2000 cash;
   *  C 4000 = 1500 credit + 2500 Credit; D 2500 by credit, undone (wrong button), left owing;
   *  E 1500 by credit, cancelled, the credit put back (the hub's return after a cancel);
   *  F 5000 = 2000 credit + 3000 cash, completed, 1000 of the cash refunded.
   */
  async function sixOrders() {
    const dana = await customer(20_000);
    const a = await order(2000, dana);
    await payCredit(a, 2000);
    const b = await order(3000, dana);
    await payCredit(b, 1000);
    await pay(b, 'CASH', 2000);
    const c = await order(4000, dana);
    await payCredit(c, 1500);
    await pay(c, 'CREDIT', 2500);
    const d = await order(2500, dana);
    const dPaid = await payCredit(d, 2500);
    await undo(d, dPaid.paymentId, 'WRONG_BUTTON');
    const e = await order(1500, dana);
    await payCredit(e, 1500);
    await cancel(e);
    const back = await returnCredit(e);
    if (back.failed.length > 0 || back.returned.length !== 1) throw new Error('Return failed');
    const fo = await order(5000, dana);
    await payCredit(fo, 2000);
    const fCash = await pay(fo, 'CASH', 3000);
    await f.complete(fo);
    await refund(fo, fCash.paymentId, 1000);
    return { dana, a, b, c, d, e, f: fo };
  }

  return {
    ...f,
    customer,
    creditOrder: order,
    payCredit,
    pay,
    undo,
    cancel,
    returnCredit,
    refund,
    sixOrders,
  };
}
