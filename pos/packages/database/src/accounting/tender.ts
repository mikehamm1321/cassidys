import { createHash } from 'node:crypto';
import {
  OrderSnapshotSchema,
  OrderTendersSchema,
  RecordTenderRequestSchema,
  RecordedTenderResultSchema,
  UndoTenderRequestSchema,
  UndoneTenderResultSchema,
  type LedgerPost,
  type OrderEventBody,
  type OrderTenders,
  type RecordedTenderResult,
  type UndoneTenderResult,
} from '@cassidys/contracts';
import { applyOrderEvent, cents, subtract, ZERO, type Clock, type IdGen } from '@cassidys/domain';
import { receiptPayments, type ReceiptPayments } from '@cassidys/printing';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { RegisterStore, type HeldDrawer } from '../register/drawer';
import { LedgerStore } from './ledger';
import { reservedBase } from './payment-attempts';

/** Q-81: driver cash is given back from the drawer, so only once the driver handed it in. */
export const DRIVER_NOT_SETTLED_MESSAGE =
  'A driver who collected cash on this order has not been cashed out yet. Cash the driver out first, then give the money back from the drawer.';

export class TenderError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'CONFLICT'
      | 'ORDER_UNAVAILABLE'
      | 'AMOUNT_MISMATCH'
      | 'DRIVER_COLLECTS'
      | 'CARD_PAYMENT_OPEN'
      | 'NOT_UNDOABLE'
      | 'DRIVER_SETTLED'
      | 'DRIVER_NOT_SETTLED'
      | 'DRIVER_CASH_RETURN_ONLY'
      | 'ALREADY_UNDONE'
      | 'APPROVAL_SPENT',
  ) {
    super(
      {
        FORBIDDEN: 'Recording a payment needs the payment permission',
        NOT_FOUND: 'Order not found',
        KEY_REUSED: 'This request was already used for a different payment',
        CONFLICT: 'The order changed; reload it and try again',
        ORDER_UNAVAILABLE: 'This order cannot take a payment now',
        AMOUNT_MISMATCH: 'The amount is not what is still due on this order; reload it',
        DRIVER_COLLECTS:
          "This delivery has left with its driver, so the driver collects its cash. Take Credit here, or record the cash on the driver's stop",
        CARD_PAYMENT_OPEN: 'A card payment is open on this order; finish or cancel it first',
        NOT_UNDOABLE:
          'Only a payment recorded at the counter can be undone here, and not on a completed order',
        DRIVER_SETTLED:
          "This delivery's driver has already settled; a payment on it can no longer be undone",
        DRIVER_NOT_SETTLED: DRIVER_NOT_SETTLED_MESSAGE,
        DRIVER_CASH_RETURN_ONLY:
          'Cash a driver collected is undone only as money given back from the drawer, on a cancelled order. To give back money on a finished order, complete it and record a refund.',
        ALREADY_UNDONE: 'This payment was already undone',
        APPROVAL_SPENT: 'The manager approval was used or has expired; ask again',
      }[kind],
    );
  }
}

/**
 * Whether a delivery is on a run that is out: its driver has left with it, and its cash is
 * the driver's. A delivery that is only planned for a driver has not left (Q-88).
 */
async function outWithDriver(trx: Db, locationId: string, orderId: string): Promise<boolean> {
  const row = await sql<{ yes: boolean }>`SELECT
      EXISTS(SELECT 1 FROM delivery_run_stops WHERE location_id=${locationId} AND order_id=${orderId} AND active)
      AS yes`.execute(trx);
  return row.rows[0]?.yes === true;
}

/**
 * Q-83, Q-88: counter cash is refused for a delivery whose driver has left with it
 * (DRIVER_COLLECTS); until then the counter may take it, planned for a driver or not. One
 * rule for the payment and for the pay sheet's `counterCashAllowed`, so the sheet never
 * offers what the payment would refuse.
 */
async function driverCollects(
  db: Db,
  locationId: string,
  orderId: string,
  fulfillmentType: string,
): Promise<boolean> {
  return fulfillmentType === 'DELIVERY' && (await outWithDriver(db, locationId, orderId));
}

/** Whether a driver shift is cashed out: its cash is then in the register drawer. */
export async function shiftSettled(trx: Db, shiftId: string): Promise<boolean> {
  return !!(await trx
    .selectFrom('driver_cash_states')
    .select('shift_id')
    .where('shift_id', '=', shiftId)
    .where('settled_at', 'is not', null)
    .executeTakeFirst());
}

/** Why an order may not be cancelled after the sale (Q-81); see TenderStore.cancelAfterSaleRefusal. */
export type CancelAfterSaleRefusal =
  'DAY_CLOSED' | 'ON_RUN' | 'DRIVER_CASH' | 'CARD_READER' | 'REFUNDED' | 'CORRECTED';

export interface TenderContext {
  actor: { employeeId: string; deviceId: string };
  /** One key per press, from the terminal; a repeat answers with the saved result. */
  key: string;
  canRecord: boolean;
  /**
   * M6-T11: whether a Credit payment at the counter opens this terminal's drawer (the card
   * slip goes into the register, as on SP-1). Default yes. Cash always opens it.
   */
  drawerOnCredit?: boolean;
}

/**
 * M6-T06 (ADR-0014): staff record how an order was paid. Nothing is charged here: cash goes
 * into the register and cards are charged on the shop's own card terminal. The record is
 * the employee's statement, written once with its journal, payment row, order event and
 * revision in one transaction; the database checks the set at commit.
 *
 * The whole balance due, or (M6-T07, a split check) a part of it when the terminal names the
 * balance it showed: each part is its own record, and the order is partly paid until the
 * parts reach the total. Cash for a delivery is the driver's and is collected on the shift
 * (CashStore), never here.
 */
export class TenderStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async record(
    locationId: string,
    raw: unknown,
    context: TenderContext,
  ): Promise<RecordedTenderResult> {
    if (!context.canRecord) throw new TenderError('FORBIDDEN');
    const request = RecordTenderRequestSchema.parse(raw);
    if (!context.key.trim() || context.key.length > 512) throw new TenderError('KEY_REUSED');
    return this.db
      .transaction()
      .execute((trx) => this.recordInTransaction(trx, locationId, request, context));
  }

  private async recordInTransaction(
    trx: Transaction<Database>,
    locationId: string,
    request: ReturnType<typeof RecordTenderRequestSchema.parse>,
    context: TenderContext,
  ): Promise<RecordedTenderResult> {
    const actor = context.actor;
    const key = `tender:${createHash('sha256').update(context.key).digest('hex')}`;
    const hash = createHash('sha256').update(JSON.stringify({ request, actor })).digest('hex');
    // The order first, then the location: the order every money write takes them in.
    const locked = await trx
      .selectFrom('orders')
      .select('revision')
      .where('location_id', '=', locationId)
      .where('id', '=', request.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw new TenderError('NOT_FOUND');
    // M6-T11: the register's drawer, found (and its rows held) before the location is
    // locked: see RegisterStore.hold for why the order matters.
    const drawer: HeldDrawer | null =
      request.tender === 'CASH' || context.drawerOnCredit !== false
        ? await RegisterStore.hold(trx, locationId, actor)
        : null;
    await trx
      .selectFrom('locations')
      .select('id')
      .where('id', '=', locationId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const prior = await trx
      .selectFrom('money_commands')
      .select(['command_hash', 'result'])
      .where('location_id', '=', locationId)
      .where('command_key', '=', key)
      .executeTakeFirst();
    if (prior) {
      if (prior.command_hash !== hash) throw new TenderError('KEY_REUSED');
      return RecordedTenderResultSchema.parse(prior.result);
    }
    if (locked.revision !== request.expectedRevision) throw new TenderError('CONFLICT');
    const row = await trx
      .selectFrom('order_revisions')
      .select('snapshot')
      .where('order_id', '=', request.orderId)
      .where('revision', '=', locked.revision)
      .executeTakeFirstOrThrow();
    const order = OrderSnapshotSchema.parse(row.snapshot);
    if (
      !order.quote.ok ||
      ['DRAFT', 'CANCELLED', 'COMPLETED'].includes(order.fulfillmentStatus) ||
      !['UNPAID', 'PARTIALLY_PAID'].includes(order.paymentStatus)
    )
      throw new TenderError('ORDER_UNAVAILABLE');
    // Q-83, Q-88: delivery cash is the driver's only once the order is on a run that is out.
    // Read under the order lock, which DEPART also takes first, so a departure written
    // meanwhile is seen here (and the database checks it at commit).
    if (
      request.tender === 'CASH' &&
      (await driverCollects(trx, locationId, order.id, order.fulfillment.type))
    )
      throw new TenderError('DRIVER_COLLECTS');
    // A card payment the hub itself is running holds part of the balance: never beside it.
    if ((await reservedBase(trx, order.id)) > 0) throw new TenderError('CARD_PAYMENT_OPEN');
    const sum = await trx
      .selectFrom('payments')
      .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('amount'))
      .where('order_id', '=', order.id)
      .executeTakeFirstOrThrow();
    const total = cents(order.quote.totalCents),
      amount = cents(request.amountCents),
      due = subtract(total, cents(Number(sum.amount)));
    // What the cashier saw must be exactly what is due, and never more is recorded. A part
    // of it (M6-T07, a split check) only when the terminal named that balance as `dueCents`;
    // without it the payment is the whole balance or nothing.
    if (request.dueCents === undefined ? amount !== due : request.dueCents !== due || amount > due)
      throw new TenderError('AMOUNT_MISMATCH');
    const capturedAfter = subtract(total, subtract(due, amount)),
      remainingCents = subtract(due, amount);
    const cash = request.tender === 'CASH';
    const tendered = cash ? cents(request.tenderedCents ?? request.amountCents) : null;
    const changeCents = tendered === null ? ZERO : subtract(tendered, amount);
    const commandId = this.ids.next(),
      paymentId = this.ids.next(),
      now = this.clock.now(),
      orderRevision = order.revision + 1;
    const postings: LedgerPost['postings'] = [
      { account: { kind: cash ? 'REGISTER_CASH' : 'EXTERNAL_CARD' }, deltaCents: amount },
      { account: { kind: 'ORDER_CLEARING' }, deltaCents: subtract(ZERO, amount) },
    ];
    const journal = await new LedgerStore(this.db, this.clock, this.ids).postInTransaction(
      trx,
      locationId,
      {
        sourceType: cash ? 'COUNTER_CASH_RECORDED' : 'EXTERNAL_CARD_RECORDED',
        sourceId: paymentId,
        reason: cash
          ? 'Cash taken at the counter, recorded by staff'
          : "Card charged on the shop's card terminal, recorded by staff",
        postings,
      },
      { actor, key },
    );
    await trx
      .insertInto('payments')
      .values({
        id: paymentId,
        location_id: locationId,
        order_id: order.id,
        shift_id: null,
        command_id: commandId,
        journal_id: journal.transactionId,
        tender_type: cash ? 'CASH' : 'CARD_EXTERNAL',
        state: 'CAPTURED',
        amount_cents: amount,
        tip_cents: 0,
        tendered_cents: tendered,
        change_cents: cash ? changeCents : null,
        provider_account_id: null,
        provider_ref: null,
        provider_name: null,
        provider_environment: null,
        attempt_id: null,
        order_revision: orderRevision,
        captured_at: now,
      })
      .execute();
    // M6-T11: the register opens for the money: cash always; a card slip at the counter by
    // default. Not for a delivery marked Credit (its slip travels with the driver), and
    // never from a terminal without a drawer. The payment is recorded either way.
    if (cash || (order.fulfillment.type !== 'DELIVERY' && context.drawerOnCredit !== false))
      await RegisterStore.requestOpen(trx, this.ids, {
        locationId,
        drawer,
        actor,
        reason: cash ? 'CASH_PAYMENT' : 'CREDIT_PAYMENT',
        paymentId,
        key: `payment:${paymentId}`,
        now,
      });
    const event: OrderEventBody = {
      type: cash ? 'OrderCashCaptured' : 'OrderExternalCardRecorded',
      paymentId,
      amountCents: amount,
      capturedCents: capturedAfter,
      totalCents: total,
    };
    const state = applyOrderEvent(
      {
        channel: order.channel,
        cart: order.cart,
        fulfillment: order.fulfillment,
        fulfillmentStatus: order.fulfillmentStatus,
        paymentStatus: order.paymentStatus,
      },
      event,
    );
    await new OrderStore(this.db, this.clock, this.ids).reviseInTransaction(
      trx,
      order.id,
      order.revision,
      {
        snapshot: {
          ...order,
          revision: orderRevision,
          paymentStatus: state.paymentStatus,
          updatedAt: now.toISOString(),
        },
        events: [event],
        actor,
        occurredAt: now,
      },
    );
    const result: RecordedTenderResult = {
      paymentId,
      orderId: order.id,
      orderRevision,
      tender: request.tender,
      amountCents: amount,
      changeCents,
      remainingCents,
    };
    await trx
      .insertInto('money_commands')
      .values({
        id: commandId,
        location_id: locationId,
        shift_id: null,
        command_key: key,
        command_hash: hash,
        type: 'RECORD_TENDER',
        request: JSON.stringify({ type: 'RECORD_TENDER', ...request }),
        result: JSON.stringify(result),
        actor_id: actor.employeeId,
        device_id: actor.deviceId,
        recorded_at: now,
      })
      .execute();
    await OutboxQueue.enqueue(trx, {
      id: this.ids.next(),
      locationId,
      topic: `money.${locationId}`,
      eventType: 'tender.recorded',
      payload: { commandId, paymentId, orderId: order.id, orderRevision },
      availableAt: now,
    });
    return result;
  }

  /**
   * M6-T06b: take back one recorded payment in full: the wrong button, recorded by mistake,
   * or the money was given back. The caller checked the authority: REFUND held by the
   * session, or a manager's approval bound to exactly this undo, which is spent here.
   * Written like the payment itself: a reversal row (the same kind, amount negative), a
   * two-line journal, the order event and revision, the command and an audit row, in one
   * transaction the database checks at commit. Never a card the hub's own reader took, never
   * on a completed order; driver cash only as money given back on a cancelled order once the
   * driver is cashed out (Q-81).
   */
  async undo(
    locationId: string,
    raw: unknown,
    context: TenderContext & {
      canRefund: boolean;
      approval?: { overrideId: string; sessionId: string; challenge: string };
    },
  ): Promise<UndoneTenderResult> {
    if (!context.canRecord) throw new TenderError('FORBIDDEN');
    if (!context.canRefund && context.approval === undefined) throw new TenderError('FORBIDDEN');
    const { overrideId: _spent, ...request } = UndoTenderRequestSchema.parse(raw);
    if (!context.key.trim() || context.key.length > 512) throw new TenderError('KEY_REUSED');
    const actor = context.actor;
    const key = `tender-undo:${createHash('sha256').update(context.key).digest('hex')}`;
    const hash = createHash('sha256').update(JSON.stringify({ request, actor })).digest('hex');
    return this.db.transaction().execute(async (trx) => {
      const locked = await trx
        .selectFrom('orders')
        .select('revision')
        .where('location_id', '=', locationId)
        .where('id', '=', request.orderId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) throw new TenderError('NOT_FOUND');
      // M6-T11: cash handed back comes out of the register; its drawer is found before the
      // location is locked (RegisterStore.hold).
      const drawer: HeldDrawer | null =
        request.reason === 'MONEY_RETURNED'
          ? await RegisterStore.hold(trx, locationId, actor)
          : null;
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const prior = await trx
        .selectFrom('money_commands')
        .select(['command_hash', 'result'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', key)
        .executeTakeFirst();
      if (prior) {
        if (prior.command_hash !== hash) throw new TenderError('KEY_REUSED');
        return UndoneTenderResultSchema.parse(prior.result);
      }
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('id', '=', request.paymentId)
        .where('order_id', '=', request.orderId)
        .executeTakeFirst();
      if (!payment) throw new TenderError('NOT_FOUND');
      if (
        await trx
          .selectFrom('payments')
          .select('id')
          .where('reverses_payment_id', '=', payment.id)
          .executeTakeFirst()
      )
        throw new TenderError('ALREADY_UNDONE');
      if (locked.revision !== request.expectedRevision) throw new TenderError('CONFLICT');
      const row = await trx
        .selectFrom('order_revisions')
        .select('snapshot')
        .where('order_id', '=', request.orderId)
        .where('revision', '=', locked.revision)
        .executeTakeFirstOrThrow();
      const order = OrderSnapshotSchema.parse(row.snapshot);
      const counter =
        payment.reverses_payment_id === null &&
        payment.shift_id === null &&
        (payment.tender_type === 'CASH' || payment.tender_type === 'CARD_EXTERNAL');
      const driverCash =
        payment.reverses_payment_id === null &&
        payment.shift_id !== null &&
        payment.tender_type === 'CASH';
      if (
        !(counter || driverCash) ||
        !order.quote.ok ||
        ['DRAFT', 'COMPLETED'].includes(order.fulfillmentStatus) ||
        !['PAID', 'PARTIALLY_PAID'].includes(order.paymentStatus)
      )
        throw new TenderError('NOT_UNDOABLE');
      // Q-81: cash a driver collected comes back out of the register drawer, so only once the
      // driver handed it in (cashed out), only as money given back (anything else would take
      // handed-in cash out of the books), and only on a cancelled order (a finished one is
      // refunded instead). The reversal is a register payout, like a counter undo.
      if (driverCash) {
        if (payment.shift_id === null || !(await shiftSettled(trx, payment.shift_id)))
          throw new TenderError('DRIVER_NOT_SETTLED');
        if (request.reason !== 'MONEY_RETURNED' || order.fulfillmentStatus !== 'CANCELLED')
          throw new TenderError('DRIVER_CASH_RETURN_ONLY');
      }
      // A delivery that owes money again is the driver's to collect. Once that driver has
      // settled, nobody could record the cash any more and the order could never be
      // completed: the undo is refused (a cancelled order needs no payment, so it may).
      if (
        order.fulfillment.type === 'DELIVERY' &&
        order.fulfillmentStatus !== 'CANCELLED' &&
        (await trx
          .selectFrom('delivery_run_stops as s')
          .innerJoin('delivery_runs as r', 'r.id', 's.run_id')
          .innerJoin('driver_cash_states as d', 'd.shift_id', 'r.shift_id')
          .select('s.order_id')
          .where('s.location_id', '=', locationId)
          .where('s.order_id', '=', order.id)
          .where('s.failed_at', 'is', null)
          .where('s.resolved_at', 'is', null)
          .where('d.settled_at', 'is not', null)
          .executeTakeFirst())
      )
        throw new TenderError('DRIVER_SETTLED');
      const now = this.clock.now();
      let approvedBy = actor.employeeId;
      if (!context.canRefund) {
        const a = context.approval;
        const used =
          a === undefined
            ? undefined
            : await trx
                .updateTable('manager_overrides')
                .set({ consumed_at: now })
                .where('id', '=', a.overrideId)
                .where('location_id', '=', locationId)
                .where('permission', '=', 'REFUND')
                .where('requested_by_session_id', '=', a.sessionId)
                .where('challenge', '=', a.challenge)
                .where('consumed_at', 'is', null)
                .where('expires_at', '>', now)
                .returning('approved_by_employee_id')
                .executeTakeFirst();
        if (used === undefined) throw new TenderError('APPROVAL_SPENT');
        approvedBy = used.approved_by_employee_id;
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            actor_employee_id: approvedBy,
            device_id: actor.deviceId,
            action: 'MANAGER_OVERRIDE_USED',
            target_type: 'payment',
            target_id: payment.id,
            reason: null,
            details: JSON.stringify({ overrideId: a?.overrideId ?? null, permission: 'REFUND' }),
            request_id: null,
          })
          .execute();
      }
      const sum = await trx
        .selectFrom('payments')
        .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('amount'))
        .where('order_id', '=', order.id)
        .executeTakeFirstOrThrow();
      const cash = payment.tender_type === 'CASH';
      const total = cents(order.quote.totalCents),
        amount = cents(payment.amount_cents),
        captured = subtract(cents(Number(sum.amount)), amount),
        minus = subtract(ZERO, amount);
      const commandId = this.ids.next(),
        reversalId = this.ids.next(),
        orderRevision = order.revision + 1;
      const journal = await new LedgerStore(this.db, this.clock, this.ids).postInTransaction(
        trx,
        locationId,
        {
          sourceType: 'TENDER_REVERSED',
          sourceId: reversalId,
          reason: `Recorded payment undone: ${request.reason}`,
          postings: [
            { account: { kind: cash ? 'REGISTER_CASH' : 'EXTERNAL_CARD' }, deltaCents: minus },
            { account: { kind: 'ORDER_CLEARING' }, deltaCents: amount },
          ],
        },
        { actor, key },
      );
      await trx
        .insertInto('payments')
        .values({
          id: reversalId,
          location_id: locationId,
          order_id: order.id,
          shift_id: null,
          command_id: commandId,
          journal_id: journal.transactionId,
          tender_type: payment.tender_type,
          state: 'CAPTURED',
          amount_cents: minus,
          tip_cents: 0,
          tendered_cents: cash ? minus : null,
          change_cents: cash ? 0 : null,
          provider_account_id: null,
          provider_ref: null,
          provider_name: null,
          provider_environment: null,
          attempt_id: null,
          reverses_payment_id: payment.id,
          order_revision: orderRevision,
          captured_at: now,
        })
        .execute();
      // M6-T11: cash handed back comes out of the register.
      if (cash && request.reason === 'MONEY_RETURNED')
        await RegisterStore.requestOpen(trx, this.ids, {
          locationId,
          drawer,
          actor,
          reason: 'CASH_RETURNED',
          paymentId: reversalId,
          key: `payment:${reversalId}`,
          now,
        });
      const event: OrderEventBody = {
        type: 'OrderPaymentReversed',
        paymentId: payment.id,
        reversalId,
        amountCents: amount,
        capturedCents: captured,
        totalCents: total,
      };
      const state = applyOrderEvent(
        {
          channel: order.channel,
          cart: order.cart,
          fulfillment: order.fulfillment,
          fulfillmentStatus: order.fulfillmentStatus,
          paymentStatus: order.paymentStatus,
        },
        event,
      );
      await new OrderStore(this.db, this.clock, this.ids).reviseInTransaction(
        trx,
        order.id,
        order.revision,
        {
          snapshot: {
            ...order,
            revision: orderRevision,
            paymentStatus: state.paymentStatus,
            updatedAt: now.toISOString(),
          },
          events: [event],
          actor,
          occurredAt: now,
        },
      );
      const result: UndoneTenderResult = {
        reversalId,
        paymentId: payment.id,
        orderId: order.id,
        orderRevision,
        tender: cash ? 'CASH' : 'CREDIT',
        amountCents: amount,
      };
      await trx
        .insertInto('money_commands')
        .values({
          id: commandId,
          location_id: locationId,
          shift_id: null,
          command_key: key,
          command_hash: hash,
          type: 'REVERSE_TENDER',
          request: JSON.stringify({ type: 'REVERSE_TENDER', ...request }),
          result: JSON.stringify(result),
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      // Who undid it, who approved it and why: a payment taken back is always on record.
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'TENDER_UNDONE',
          target_type: 'payment',
          target_id: payment.id,
          reason: request.note ?? request.reason,
          details: JSON.stringify({
            orderId: order.id,
            reversalId,
            tender: result.tender,
            amountCents: amount,
            reason: request.reason,
            approvedBy,
            overrideId: context.canRefund ? null : (context.approval?.overrideId ?? null),
          }),
          request_id: null,
        })
        .execute();
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId,
        topic: `money.${locationId}`,
        eventType: 'tender.undone',
        payload: { commandId, paymentId: payment.id, reversalId, orderId: order.id, orderRevision },
        availableAt: now,
      });
      return result;
    });
  }

  /**
   * Q-81: why an order that left the shop may not be re-opened and cancelled, or null. The
   * cancel moves no money; the payment record undoes each payment next, so every payment
   * still on the order must be one that can be undone there (a whole counter Cash or Credit
   * record, or driver cash of a driver already cashed out). Read-only; the cancel's own
   * write is refused if anything changes meanwhile, because every money write revises the
   * order (a shift once cashed out stays so).
   */
  async cancelAfterSaleRefusal(
    locationId: string,
    orderId: string,
    businessDate: string | null,
  ): Promise<CancelAfterSaleRefusal | null> {
    // A closed day's sales stay as closed; a refund there is recorded on today.
    if (
      businessDate !== null &&
      (await this.db
        .selectFrom('business_days')
        .select('id')
        .where('location_id', '=', locationId)
        .where(sql<boolean>`business_date = ${businessDate}::date`)
        .executeTakeFirst())
    )
      return 'DAY_CLOSED';
    if (
      await this.db
        .selectFrom('delivery_run_stops')
        .select('order_id')
        .where('location_id', '=', locationId)
        .where('order_id', '=', orderId)
        .where('active', '=', true)
        .executeTakeFirst()
    )
      return 'ON_RUN';
    const live = await this.db
      .selectFrom('payments as p')
      .select(['p.id', 'p.shift_id', 'p.tender_type'])
      .where('p.location_id', '=', locationId)
      .where('p.order_id', '=', orderId)
      .where('p.reverses_payment_id', 'is', null)
      .where(sql<boolean>`NOT EXISTS(SELECT 1 FROM payments r WHERE r.reverses_payment_id = p.id)`)
      .execute();
    // Driver cash is undone from the drawer, so only once its driver is cashed out (Q-81).
    for (const p of live)
      if (p.shift_id !== null && !(await shiftSettled(this.db, p.shift_id))) return 'DRIVER_CASH';
    if (live.some((p) => p.tender_type !== 'CASH' && p.tender_type !== 'CARD_EXTERNAL'))
      return 'CARD_READER';
    // Money already given back by refund can only be refunded further on a completed sale.
    const refunded = await this.db
      .selectFrom('tender_refunds')
      .select('id')
      .where('order_id', '=', orderId)
      .unionAll(this.db.selectFrom('card_refunds').select('id').where('order_id', '=', orderId))
      .executeTakeFirst();
    if (refunded) return 'REFUNDED';
    // An undo goes back through the payment's first tender; a corrected one would post wrong.
    if (
      live.length > 0 &&
      (await this.db
        .selectFrom('tender_corrections')
        .select('id')
        .where(
          'payment_id',
          'in',
          live.map((p) => p.id),
        )
        .executeTakeFirst())
    )
      return 'CORRECTED';
    return null;
  }

  /**
   * The customer receipt's payments block (`receiptTicket` option `payments`). Read through
   * `forOrder`, the same list the pay sheet gets, so the receipt's paid and balance due can
   * never differ from what the counter was shown. Read-only: printing it twice changes nothing.
   */
  async forReceipt(locationId: string, orderId: string): Promise<ReceiptPayments | null> {
    const list = await this.forOrder(locationId, orderId);
    return list === null ? null : receiptPayments(list);
  }

  /** The payments on one order, oldest first, for the payment sheet. Reversal rows are folded in. */
  async forOrder(locationId: string, orderId: string): Promise<OrderTenders | null> {
    const order = await this.db
      .selectFrom('orders')
      .select([
        'fulfillment_type',
        'fulfillment_status',
        'payment_status',
        'total_cents',
        // Read in the same statement as the sums below: the balance belongs to this revision.
        'revision',
        // What is still due: the total less every payment row (an undo is a negative row)
        // and less what a card payment in progress holds.
        sql<string>`(SELECT COALESCE(sum(p.amount_cents),0) FROM payments p WHERE p.order_id=orders.id)::text`.as(
          'captured',
        ),
        sql<string>`(SELECT COALESCE(sum(a.base_cents),0) FROM payment_attempts a WHERE a.order_id=orders.id AND a.state='RESERVED')::text`.as(
          'reserved',
        ),
      ])
      .where('location_id', '=', locationId)
      .where('id', '=', orderId)
      .executeTakeFirst();
    if (!order) return null;
    const rows = await this.db
      .selectFrom('payments as p')
      .innerJoin('money_commands as c', 'c.id', 'p.command_id')
      .leftJoin('employees as e', 'e.id', 'c.actor_id')
      .select([
        'p.id',
        'p.tender_type',
        'p.shift_id',
        'p.amount_cents',
        'p.tendered_cents',
        'p.change_cents',
        'p.captured_at',
        'e.display_name',
        sql<boolean>`EXISTS(SELECT 1 FROM payments r WHERE r.reverses_payment_id=p.id)`.as(
          'undone',
        ),
        // Driver cash: its driver is cashed out, so it is in the drawer (Q-81).
        sql<boolean>`EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=p.shift_id AND d.settled_at IS NOT NULL)`.as(
          'settled',
        ),
      ])
      .where('p.location_id', '=', locationId)
      .where('p.order_id', '=', orderId)
      .where('p.reverses_payment_id', 'is', null)
      .orderBy('p.captured_at')
      .orderBy('p.id')
      .execute();
    const open =
      !['DRAFT', 'COMPLETED'].includes(order.fulfillment_status) &&
      ['PAID', 'PARTIALLY_PAID'].includes(order.payment_status);
    const corrections = await this.db
      .selectFrom('tender_corrections as t')
      .innerJoin('money_commands as c', 'c.id', 't.command_id')
      .leftJoin('employees as e', 'e.id', 'c.actor_id')
      .select([
        't.id',
        't.payment_id',
        't.from_tender',
        't.to_tender',
        't.amount_cents',
        't.recorded_at',
        'e.display_name',
        sql<string>`c.request->>'reason'`.as('reason'),
      ])
      .where('t.location_id', '=', locationId)
      .where('t.order_id', '=', orderId)
      .orderBy('t.order_revision')
      .execute();
    const refunds = await this.db
      .selectFrom('tender_refunds as t')
      .innerJoin('money_commands as c', 'c.id', 't.command_id')
      .leftJoin('employees as e', 'e.id', 'c.actor_id')
      .select([
        't.id',
        't.payment_id',
        't.amount_cents',
        't.recorded_at',
        'e.display_name',
        sql<string>`c.request->>'reason'`.as('reason'),
      ])
      .where('t.location_id', '=', locationId)
      .where('t.order_id', '=', orderId)
      .orderBy('t.order_revision')
      .execute();
    // The rules TenderRefundStore enforces, so the sheet offers only what the hub will take:
    // a completed order whose payments were all recorded at the counter or collected in cash
    // by a driver. Cash a driver still holds is given back off that driver's hand-in (Q-89);
    // anything else comes from the register, once every driver on the order is cashed out.
    const refundableSale =
      order.fulfillment_status === 'COMPLETED' &&
      ['PAID', 'PARTIALLY_REFUNDED'].includes(order.payment_status) &&
      rows.every(
        (r) =>
          (r.shift_id === null &&
            (r.tender_type === 'CASH' || r.tender_type === 'CARD_EXTERNAL')) ||
          (r.shift_id !== null && r.tender_type === 'CASH'),
      );
    const allInTheDrawer = rows.every((r) => r.shift_id === null || r.settled);
    const owes =
      order.total_cents !== null &&
      !['DRAFT', 'CANCELLED', 'COMPLETED'].includes(order.fulfillment_status) &&
      ['UNPAID', 'PARTIALLY_PAID'].includes(order.payment_status);
    const dueCents = owes
      ? Math.max(0, Number(order.total_cents) - Number(order.captured) - Number(order.reserved))
      : 0;
    const counterCashAllowed = !(await driverCollects(
      this.db,
      locationId,
      orderId,
      order.fulfillment_type,
    ));
    return OrderTendersSchema.parse({
      dueCents,
      orderRevision: order.revision,
      counterCashAllowed,
      payments: rows.map((r) => {
        const counter =
          r.shift_id === null && (r.tender_type === 'CASH' || r.tender_type === 'CARD_EXTERNAL');
        const driverCash = r.shift_id !== null && r.tender_type === 'CASH';
        // TenderStore.undo's driver-cash rule: cashed out, on a cancelled order.
        const driverUndo = driverCash && r.settled && order.fulfillment_status === 'CANCELLED';
        const history = corrections.filter((c) => c.payment_id === r.id);
        const returned = refunds.filter((x) => x.payment_id === r.id);
        const refundedCents = returned.reduce((n, x) => n + x.amount_cents, 0);
        const undoable = (counter || driverUndo) && !r.undone && open && history.length === 0;
        // Cash still in the driver's hand: only as cash (a payment corrected to Credit is not).
        const heldByDriver =
          driverCash && !r.settled && (history.at(-1)?.to_tender ?? 'CASH') === 'CASH';
        const canRefund =
          refundableSale &&
          (heldByDriver || allInTheDrawer) &&
          !r.undone &&
          refundedCents < r.amount_cents;
        const refundsFromDriver = canRefund && heldByDriver;
        const originalTender =
          r.tender_type === 'CARD_PRESENT'
            ? 'CARD_READER'
            : r.tender_type === 'CARD_EXTERNAL'
              ? 'CREDIT'
              : r.shift_id === null
                ? 'CASH'
                : 'DRIVER_CASH';
        return {
          paymentId: r.id,
          tender: history.at(-1)?.to_tender ?? originalTender,
          originalTender,
          corrections: history.map((c) => ({
            correctionId: c.id,
            from: c.from_tender,
            to: c.to_tender,
            amountCents: c.amount_cents,
            reason: c.reason,
            correctedAt: new Date(c.recorded_at).toISOString(),
            correctedBy: c.display_name,
          })),
          amountCents: r.amount_cents,
          // For the receipt: counter cash still recorded as cash, as the hub saved it.
          ...(originalTender === 'CASH' &&
          (history.at(-1)?.to_tender ?? 'CASH') === 'CASH' &&
          r.tendered_cents !== null &&
          r.change_cents !== null
            ? { tenderedCents: r.tendered_cents, changeCents: r.change_cents }
            : {}),
          recordedAt: new Date(r.captured_at).toISOString(),
          recordedBy: r.display_name,
          undone: r.undone,
          canUndo: undoable,
          // TenderStore.undo's reason rule: driver cash only as money given back (Q-81).
          undoReasons: undoable
            ? counter
              ? ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED']
              : ['MONEY_RETURNED']
            : [],
          // An undo of driver cash waits for the driver's cash-out (DRIVER_NOT_SETTLED); a
          // refund before it comes off what the driver hands in (Q-89).
          driverNotCashedOut: driverCash && !r.undone && !r.settled,
          ...(refundsFromDriver ? { refundFromDriver: true } : {}),
          refunds: returned.map((x) => ({
            refundId: x.id,
            amountCents: x.amount_cents,
            reason: x.reason,
            refundedAt: new Date(x.recorded_at).toISOString(),
            refundedBy: x.display_name,
          })),
          refundedCents,
          canRefund,
        };
      }),
    });
  }
}
