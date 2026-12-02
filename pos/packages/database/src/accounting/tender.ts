import { createHash } from 'node:crypto';
import {
  CompleteTicketRequestSchema,
  OrderSnapshotSchema,
  OrderTendersSchema,
  RecordCustomerCreditRequestSchema,
  RecordTenderRequestSchema,
  RecordedCustomerCreditResultSchema,
  RecordedTenderResultSchema,
  UndoTenderRequestSchema,
  UndoneTenderResultSchema,
  type CompletedTicketResult,
  type LedgerPost,
  type OrderEventBody,
  type OrderSnapshot,
  type OrderTenders,
  type RecordedCustomerCreditResult,
  type RecordedTenderResult,
  type UndoTenderRequest,
  type UndoneTenderResult,
} from '@cassidys/contracts';
import {
  applyOrderEvent,
  applyOrderEvents,
  cents,
  SETTLED_PAYMENT_STATUSES,
  subtract,
  ZERO,
  type Cents,
  type Clock,
  type IdGen,
} from '@cassidys/domain';
import { receiptPayments, type ReceiptPayments } from '@cassidys/printing';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import {
  CreditLedgerRefusal,
  CreditPaymentError,
  creditBalance,
  creditPaidBy,
  lockedCreditBalance,
  usedOtherCustomersCredit,
  writeCreditReturn,
  writeCreditUse,
} from '../customers/credit-payments';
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
      | 'APPROVAL_SPENT'
      | 'TICKET_NOT_SENT'
      | 'TICKET_NOT_COMPLETABLE'
      | 'TICKET_PAYMENT_DUE',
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
        TICKET_NOT_SENT:
          'This order has not gone to the kitchen yet, so it cannot be completed. Send it to the kitchen first; an order for later is completed once it is made.',
        TICKET_NOT_COMPLETABLE:
          'Only a pickup or dine-in order that is in the kitchen, ready or handed over can be completed here.',
        TICKET_PAYMENT_DUE: 'This order still owes money: take the payment to complete it.',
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

/**
 * Note 5: the order's cancel is the plain one (OrderCancelled: before the food left the shop),
 * not a manager's cancel after the sale (Q-81) nor a failed delivery's.
 */
async function cancelledBeforeLeaving(trx: Db, orderId: string): Promise<boolean> {
  const last = await trx
    .selectFrom('order_events')
    .select('type')
    .where('order_id', '=', orderId)
    .where('type', 'in', ['OrderCancelled', 'OrderCancelledAfterSale', 'OrderDeliveryCancelled'])
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  return last?.type === 'OrderCancelled';
}

/** Note 12: the statuses Complete ticket finishes from (the kitchen has the order). */
const TICKET_FROM: ReadonlySet<string> = new Set(['IN_PRODUCTION', 'READY', 'PICKED_UP', 'SERVED']);

/** Why an order cannot be finished by Complete ticket, before anything is written. */
function refuseIncompletable(order: OrderSnapshot): void {
  const type = order.fulfillment.type;
  if (type !== 'PICKUP' && type !== 'DINE_IN') throw new TenderError('TICKET_NOT_COMPLETABLE');
  // ACCEPTED is an order the kitchen has never been sent (an order for later, or a send that
  // failed): there is nothing made to hand over yet.
  if (order.fulfillmentStatus === 'ACCEPTED') throw new TenderError('TICKET_NOT_SENT');
  if (!TICKET_FROM.has(order.fulfillmentStatus)) throw new TenderError('TICKET_NOT_COMPLETABLE');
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
 * A manager approval the terminal names (POST /v1/auth/override): spent in the same
 * transaction as the change, only from the session that asked, only for the change it hashes.
 */
export interface TenderApproval {
  overrideId: string;
  sessionId: string;
  challenge: string;
}

/**
 * ADR-0019: a payment by customer credit always spends a manager's approval of exactly that
 * payment (permission CUSTOMER_CREDIT), whoever is signed in. There is no session that skips it.
 */
export interface CreditPaymentContext extends TenderContext {
  approval: TenderApproval;
}

/** Who may take a recorded payment back (TenderStore.undo and the return after a cancel). */
type UndoAuthority =
  | { by: 'REFUND' }
  | { by: 'APPROVAL'; approval: TenderApproval | undefined }
  /** ADR-0019: the hub's own step right after a cancel; a payment by customer credit only. */
  | { by: 'CANCELLED_ORDER' };

/**
 * How each recorded tender is written: its payment row, the account its journal adds to, the
 * journal's source and reason, its order event, and what the payment list calls it. One entry
 * per kind and no default: a payment by customer credit (ADR-0019) has its own account and
 * source, and is never written, undone or listed as "cash, otherwise card".
 */
const RECORDED = {
  CASH: {
    row: 'CASH',
    tender: 'CASH',
    account: 'REGISTER_CASH',
    source: 'COUNTER_CASH_RECORDED',
    reason: 'Cash taken at the counter, recorded by staff',
    event: 'OrderCashCaptured',
  },
  CREDIT: {
    row: 'CARD_EXTERNAL',
    tender: 'CREDIT',
    account: 'EXTERNAL_CARD',
    source: 'EXTERNAL_CARD_RECORDED',
    reason: "Card charged on the shop's card terminal, recorded by staff",
    event: 'OrderExternalCardRecorded',
  },
  CUSTOMER_CREDIT: {
    row: 'CUSTOMER_CREDIT',
    tender: 'CUSTOMER_CREDIT',
    account: 'CUSTOMER_CREDIT_REDEEMED',
    source: 'CUSTOMER_CREDIT_RECORDED',
    reason: "Paid with the credit on the customer's file, recorded by staff",
    event: 'OrderCustomerCreditRecorded',
  },
} as const;
type RecordedKind = (typeof RECORDED)[keyof typeof RECORDED];
/** The same table by the payment row's own kind, for taking a recorded payment back. */
const RECORDED_ROW = {
  CASH: RECORDED.CASH,
  CARD_EXTERNAL: RECORDED.CREDIT,
  CUSTOMER_CREDIT: RECORDED.CUSTOMER_CREDIT,
} as const;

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
 *
 * ADR-0019: the credit on a customer's file is a third way to pay (`recordCustomerCredit`):
 * the same record plus the credit ledger's entry, with a manager's approval every time. It
 * comes back by `undo`, or by `returnCreditAfterCancel` when its order is cancelled.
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
    const lockedRevision = await this.lockOrder(trx, locationId, request.orderId);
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
    const prior = await this.savedCommand(trx, locationId, key);
    if (prior) {
      if (prior.command_hash !== hash) throw new TenderError('KEY_REUSED');
      return RecordedTenderResultSchema.parse(prior.result);
    }
    const cash = request.tender === 'CASH';
    const { order, total, amount, capturedAfter, remainingCents } = await this.balanceDue(
      trx,
      locationId,
      lockedRevision,
      request,
      cash,
    );
    const tendered = cash ? cents(request.tenderedCents ?? request.amountCents) : null;
    const changeCents = tendered === null ? ZERO : subtract(tendered, amount);
    const commandId = this.ids.next(),
      paymentId = this.ids.next(),
      now = this.clock.now(),
      orderRevision = order.revision + 1;
    const kind = RECORDED[request.tender];
    await this.postPayment(trx, locationId, {
      kind,
      actor,
      key,
      commandId,
      paymentId,
      orderId: order.id,
      orderRevision,
      amount,
      tendered,
      changeCents: cash ? changeCents : null,
      now,
    });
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
    await this.reviseForMoney(
      trx,
      order,
      {
        type: kind.event,
        paymentId,
        amountCents: amount,
        capturedCents: capturedAfter,
        totalCents: total,
      },
      actor,
      now,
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
    await this.saveCommand(trx, locationId, {
      id: commandId,
      key,
      hash,
      type: 'RECORD_TENDER',
      request,
      result,
      actor,
      now,
    });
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
   * Note 12 (owner, 2026-11-25): "complete ticket - cash/credit, amount, done". A pickup or
   * dine-in order the kitchen has (IN_PRODUCTION, READY, PICKED_UP or SERVED): the payment it
   * names is recorded exactly as `record` does (same checks, drawer and key), and once the
   * order is paid it is walked on to COMPLETED in the same transaction with the lifecycle's
   * own events (Ready, Picked up or Served, Completed), so everything that reads them sees a
   * normal finish. All or nothing. A part payment completes nothing; an order already paid
   * completes with no payment; an order not yet sent to the kitchen is refused. No manager:
   * whoever may record a payment.
   */
  async completeTicket(
    locationId: string,
    raw: unknown,
    context: TenderContext,
  ): Promise<CompletedTicketResult> {
    if (!context.canRecord) throw new TenderError('FORBIDDEN');
    const request = CompleteTicketRequestSchema.parse(raw);
    if (!context.key.trim() || context.key.length > 512) throw new TenderError('KEY_REUSED');
    const requestKey = `complete-ticket:${createHash('sha256').update(context.key).digest('hex')}`;
    return this.db.transaction().execute(async (trx) => {
      const lockedRevision = await this.lockOrder(trx, locationId, request.orderId);
      const snapshotAt = async (revision: number) =>
        OrderSnapshotSchema.parse(
          (
            await trx
              .selectFrom('order_revisions')
              .select('snapshot')
              .where('order_id', '=', request.orderId)
              .where('revision', '=', revision)
              .executeTakeFirstOrThrow()
          ).snapshot,
        );
      // The same press again, after its completion was written: the order as it is now.
      const done = await trx
        .selectFrom('order_revisions')
        .select('revision')
        .where('order_id', '=', request.orderId)
        .where('request_key', '=', requestKey)
        .executeTakeFirst();
      const tenderKey = `tender:${createHash('sha256').update(context.key).digest('hex')}`;
      const paidBefore =
        request.payment === undefined
          ? undefined
          : await this.savedCommand(trx, locationId, tenderKey);
      if (done === undefined && paidBefore === undefined) {
        if (lockedRevision !== request.expectedRevision) throw new TenderError('CONFLICT');
        refuseIncompletable(await snapshotAt(lockedRevision));
      }
      let payment: RecordedTenderResult | undefined;
      if (request.payment !== undefined)
        payment = await this.recordInTransaction(
          trx,
          locationId,
          {
            orderId: request.orderId,
            expectedRevision: request.expectedRevision,
            ...request.payment,
          },
          context,
        );
      const revision = (
        await trx
          .selectFrom('orders')
          .select('revision')
          .where('id', '=', request.orderId)
          .executeTakeFirstOrThrow()
      ).revision;
      const order = await snapshotAt(revision);
      const answer = (completed: boolean, orderRevision: number): CompletedTicketResult => ({
        orderId: order.id,
        orderRevision,
        completed,
        remainingCents: completed ? 0 : (payment?.remainingCents ?? 0),
        ...(payment === undefined ? {} : { payment }),
      });
      if (order.fulfillmentStatus === 'COMPLETED') return answer(true, revision);
      if (!SETTLED_PAYMENT_STATUSES.includes(order.paymentStatus)) {
        if (payment === undefined) throw new TenderError('TICKET_PAYMENT_DUE');
        return answer(false, revision);
      }
      // The steps left, by the lifecycle's own table: the reducer refuses any it does not allow.
      const events: OrderEventBody[] = [
        ...(order.fulfillmentStatus === 'IN_PRODUCTION' ? [{ type: 'OrderReady' } as const] : []),
        ...(['IN_PRODUCTION', 'READY'].includes(order.fulfillmentStatus)
          ? [
              order.fulfillment.type === 'DINE_IN'
                ? ({ type: 'OrderServed' } as const)
                : ({ type: 'OrderPickedUp' } as const),
            ]
          : []),
        { type: 'OrderCompleted' },
      ];
      const state = applyOrderEvents(
        {
          channel: order.channel,
          cart: order.cart,
          fulfillment: order.fulfillment,
          fulfillmentStatus: order.fulfillmentStatus,
          paymentStatus: order.paymentStatus,
        },
        events,
      );
      const now = this.clock.now();
      await new OrderStore(this.db, this.clock, this.ids).reviseInTransaction(
        trx,
        order.id,
        order.revision,
        {
          snapshot: {
            ...order,
            revision: order.revision + 1,
            fulfillmentStatus: state.fulfillmentStatus,
            paymentStatus: state.paymentStatus,
            updatedAt: now.toISOString(),
          },
          events,
          actor: context.actor,
          occurredAt: now,
          requestKey,
        },
      );
      return answer(true, order.revision + 1);
    });
  }

  // ---- what every recorded payment shares (Cash, Credit, customer credit) ------------------

  /** The order's row, locked: the first lock of every money write. Answers its revision. */
  private async lockOrder(
    trx: Transaction<Database>,
    locationId: string,
    orderId: string,
  ): Promise<number> {
    const locked = await trx
      .selectFrom('orders')
      .select('revision')
      .where('location_id', '=', locationId)
      .where('id', '=', orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw new TenderError('NOT_FOUND');
    return locked.revision;
  }

  /** The command this key already wrote, if any: the same press again answers with it. */
  private savedCommand(db: Db, locationId: string, key: string) {
    return db
      .selectFrom('money_commands')
      .select(['command_hash', 'result'])
      .where('location_id', '=', locationId)
      .where('command_key', '=', key)
      .executeTakeFirst();
  }

  /**
   * What the order owes at the revision the terminal named, or why it cannot take a payment:
   * the checks every recorded payment makes, in their order. `db` is the payment's own
   * transaction (the order row locked, so `revision` is current) or the read-only check made
   * before a manager is asked for a PIN.
   */
  private async balanceDue(
    db: Transaction<Database>,
    locationId: string,
    revision: number,
    request: {
      orderId: string;
      expectedRevision: number;
      amountCents: number;
      dueCents?: number | undefined;
    },
    /** Counter cash: the one tender a delivery out with its driver refuses. */
    cash: boolean,
  ): Promise<{
    order: OrderSnapshot;
    total: Cents;
    amount: Cents;
    capturedAfter: Cents;
    remainingCents: Cents;
  }> {
    if (revision !== request.expectedRevision) throw new TenderError('CONFLICT');
    const row = await db
      .selectFrom('order_revisions')
      .select('snapshot')
      .where('order_id', '=', request.orderId)
      .where('revision', '=', revision)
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
    if (cash && (await driverCollects(db, locationId, order.id, order.fulfillment.type)))
      throw new TenderError('DRIVER_COLLECTS');
    // A card payment the hub itself is running holds part of the balance: never beside it.
    if ((await reservedBase(db, order.id)) > 0) throw new TenderError('CARD_PAYMENT_OPEN');
    const sum = await db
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
    return {
      order,
      total,
      amount,
      capturedAfter: subtract(total, subtract(due, amount)),
      remainingCents: subtract(due, amount),
    };
  }

  /** The two-line journal (the tender's account plus, ORDER_CLEARING minus) and the payment row. */
  private async postPayment(
    trx: Transaction<Database>,
    locationId: string,
    p: {
      kind: RecordedKind;
      actor: TenderContext['actor'];
      key: string;
      commandId: string;
      paymentId: string;
      orderId: string;
      orderRevision: number;
      amount: Cents;
      /** Cash only: what was handed over and the change. Null for every other tender. */
      tendered: Cents | null;
      changeCents: Cents | null;
      now: Date;
    },
  ): Promise<void> {
    const postings: LedgerPost['postings'] = [
      { account: { kind: p.kind.account }, deltaCents: p.amount },
      { account: { kind: 'ORDER_CLEARING' }, deltaCents: subtract(ZERO, p.amount) },
    ];
    const journal = await new LedgerStore(this.db, this.clock, this.ids).postInTransaction(
      trx,
      locationId,
      {
        sourceType: p.kind.source,
        sourceId: p.paymentId,
        reason: p.kind.reason,
        postings,
      },
      { actor: p.actor, key: p.key },
    );
    await trx
      .insertInto('payments')
      .values({
        id: p.paymentId,
        location_id: locationId,
        order_id: p.orderId,
        shift_id: null,
        command_id: p.commandId,
        journal_id: journal.transactionId,
        tender_type: p.kind.row,
        state: 'CAPTURED',
        amount_cents: p.amount,
        tip_cents: 0,
        tendered_cents: p.tendered,
        change_cents: p.changeCents,
        provider_account_id: null,
        provider_ref: null,
        provider_name: null,
        provider_environment: null,
        attempt_id: null,
        order_revision: p.orderRevision,
        captured_at: p.now,
      })
      .execute();
  }

  /** The order's money event, the payment status it gives, and the new revision. */
  private async reviseForMoney(
    trx: Transaction<Database>,
    order: OrderSnapshot,
    event: OrderEventBody,
    actor: TenderContext['actor'],
    now: Date,
  ): Promise<void> {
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
          revision: order.revision + 1,
          paymentStatus: state.paymentStatus,
          updatedAt: now.toISOString(),
        },
        events: [event],
        actor,
        occurredAt: now,
      },
    );
  }

  /** The money command: what was asked (its type first) and the answer a repeat gets. */
  private async saveCommand(
    trx: Transaction<Database>,
    locationId: string,
    c: {
      id: string;
      key: string;
      hash: string;
      type: 'RECORD_TENDER' | 'REVERSE_TENDER';
      request: object;
      result: object;
      actor: TenderContext['actor'];
      now: Date;
    },
  ): Promise<void> {
    await trx
      .insertInto('money_commands')
      .values({
        id: c.id,
        location_id: locationId,
        shift_id: null,
        command_key: c.key,
        command_hash: c.hash,
        type: c.type,
        request: JSON.stringify({ type: c.type, ...c.request }),
        result: JSON.stringify(c.result),
        actor_id: c.actor.employeeId,
        device_id: c.actor.deviceId,
        recorded_at: c.now,
      })
      .execute();
  }

  // ---- paying with customer credit (ADR-0019) ---------------------------------------------

  /**
   * The request as its command says it and as its key is bound to it: the tender by name,
   * never the approval (an approval is spent once; the same press sent again must still
   * match the record it made).
   */
  private creditCommand(raw: unknown, context: TenderContext) {
    const { overrideId: _approval, ...named } = RecordCustomerCreditRequestSchema.parse(raw);
    if (!context.key.trim() || context.key.length > 512) throw new TenderError('KEY_REUSED');
    const request = { tender: 'CUSTOMER_CREDIT' as const, ...named };
    return {
      request,
      key: `tender:${createHash('sha256').update(context.key).digest('hex')}`,
      hash: createHash('sha256')
        .update(JSON.stringify({ request, actor: context.actor }))
        .digest('hex'),
    };
  }

  /**
   * Whose credit would pay, and what that file holds: the order needs a customer from the
   * file, must not have used another customer's credit (the ledger keeps an order to one),
   * and the file must hold the amount. The payment reads the balance under the customer's
   * row lock; the read-only check before a PIN reads it as it stands.
   */
  private async creditFile(
    db: Transaction<Database>,
    locationId: string,
    order: OrderSnapshot,
    amount: Cents,
    read: 'LOCKED' | 'AS_IT_STANDS',
  ): Promise<{ customerId: string; balanceCents: number }> {
    const customerId = order.customer?.customerId;
    if (customerId === undefined) throw new CreditPaymentError('NEEDS_CUSTOMER');
    if (await usedOtherCustomersCredit(db, locationId, order.id, customerId))
      throw new CreditPaymentError('OTHER_CUSTOMER');
    const balanceCents =
      read === 'LOCKED'
        ? await lockedCreditBalance(db, locationId, customerId)
        : await creditBalance(db, locationId, customerId);
    if (balanceCents === null) throw new CreditPaymentError('NEEDS_CUSTOMER');
    if (balanceCents < amount) throw new CreditPaymentError('SHORT', balanceCents);
    return { customerId, balanceCents };
  }

  /**
   * The checks of `recordCustomerCredit`, read-only, for the route to run before it asks for a
   * manager's PIN: nobody is asked to approve what would be refused. Takes no lock and writes
   * nothing (the database's own read-only transaction); the payment makes every check again
   * under its locks. A press this key already recorded answers with its saved record.
   */
  async customerCreditCheck(
    locationId: string,
    raw: unknown,
    context: TenderContext,
  ): Promise<{ balanceCents: number } | { recorded: RecordedCustomerCreditResult }> {
    if (!context.canRecord) throw new TenderError('FORBIDDEN');
    const { request, key, hash } = this.creditCommand(raw, context);
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        const current = await trx
          .selectFrom('orders')
          .select('revision')
          .where('location_id', '=', locationId)
          .where('id', '=', request.orderId)
          .executeTakeFirst();
        if (!current) throw new TenderError('NOT_FOUND');
        const prior = await this.savedCommand(trx, locationId, key);
        if (prior) {
          if (prior.command_hash !== hash) throw new TenderError('KEY_REUSED');
          return { recorded: RecordedCustomerCreditResultSchema.parse(prior.result) };
        }
        const { order, amount } = await this.balanceDue(
          trx,
          locationId,
          current.revision,
          request,
          false,
        );
        const file = await this.creditFile(trx, locationId, order, amount, 'AS_IT_STANDS');
        return { balanceCents: file.balanceCents };
      });
  }

  /**
   * ADR-0019 (owner, 2026-11-24: "Full payment"): pay an order, in part or in full, with the
   * credit on its customer's file. Recorded exactly as Cash and Credit are (money command,
   * two-line journal, payment row, order event and revision, in one transaction the database
   * checks at commit), plus the ledger's USE entry for the same amount and a manager's
   * approval spent here, every time: no session skips it.
   *
   * The checks come in the spec's order: the order and what is due, the customer, the balance
   * under the customer's row lock, and only then the approval, so no approval is spent on
   * what would be refused. Lock order: the order, the shop, the customer. No cash moves: no
   * drawer is held or opened, and the delivery-cash rule does not apply (a delivery out with
   * its driver may be paid by credit at the counter, like Credit).
   */
  async recordCustomerCredit(
    locationId: string,
    raw: unknown,
    context: CreditPaymentContext,
  ): Promise<RecordedCustomerCreditResult> {
    if (!context.canRecord) throw new TenderError('FORBIDDEN');
    // A manager's PIN every time, whoever is signed in: without an approval nothing is tried.
    const approval = (context as Partial<CreditPaymentContext>).approval;
    if (approval === undefined) throw new TenderError('FORBIDDEN');
    const { request, key, hash } = this.creditCommand(raw, context);
    const actor = context.actor;
    try {
      return await this.db.transaction().execute(async (trx) => {
        const lockedRevision = await this.lockOrder(trx, locationId, request.orderId);
        await trx
          .selectFrom('locations')
          .select('id')
          .where('id', '=', locationId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        const prior = await this.savedCommand(trx, locationId, key);
        if (prior) {
          if (prior.command_hash !== hash) throw new TenderError('KEY_REUSED');
          return RecordedCustomerCreditResultSchema.parse(prior.result);
        }
        const { order, total, amount, capturedAfter, remainingCents } = await this.balanceDue(
          trx,
          locationId,
          lockedRevision,
          request,
          false,
        );
        const file = await this.creditFile(trx, locationId, order, amount, 'LOCKED');
        const commandId = this.ids.next(),
          paymentId = this.ids.next(),
          now = this.clock.now(),
          orderRevision = order.revision + 1;
        // The approval, spent: this shop, this permission, the session that asked, exactly
        // this payment, not used, not expired. No such row: refused, with nothing written.
        const used = await trx
          .updateTable('manager_overrides')
          .set({ consumed_at: now })
          .where('id', '=', approval.overrideId)
          .where('location_id', '=', locationId)
          .where('permission', '=', 'CUSTOMER_CREDIT')
          .where('requested_by_session_id', '=', approval.sessionId)
          .where('challenge', '=', approval.challenge)
          .where('consumed_at', 'is', null)
          .where('expires_at', '>', now)
          .returning('approved_by_employee_id')
          .executeTakeFirst();
        if (used === undefined) throw new TenderError('APPROVAL_SPENT');
        const approvedBy = used.approved_by_employee_id;
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            occurred_at: now,
            actor_employee_id: approvedBy,
            device_id: actor.deviceId,
            action: 'MANAGER_OVERRIDE_USED',
            target_type: 'payment',
            target_id: paymentId,
            reason: null,
            details: JSON.stringify({
              overrideId: approval.overrideId,
              permission: 'CUSTOMER_CREDIT',
            }),
            request_id: null,
          })
          .execute();
        const kind = RECORDED.CUSTOMER_CREDIT;
        await this.postPayment(trx, locationId, {
          kind,
          actor,
          key,
          commandId,
          paymentId,
          orderId: order.id,
          orderRevision,
          amount,
          tendered: null,
          changeCents: null,
          now,
        });
        // After the payment row: the ledger's own rule reads it to check this entry.
        const entryId = await writeCreditUse(trx, this.ids, {
          locationId,
          customerId: file.customerId,
          orderId: order.id,
          paymentId,
          amountCents: amount,
          now,
        });
        await this.reviseForMoney(
          trx,
          order,
          {
            type: kind.event,
            paymentId,
            amountCents: amount,
            capturedCents: capturedAfter,
            totalCents: total,
          },
          actor,
          now,
        );
        const result: RecordedCustomerCreditResult = {
          paymentId,
          orderId: order.id,
          orderRevision,
          amountCents: amount,
          remainingCents,
          balanceCents: subtract(cents(file.balanceCents), amount),
        };
        await this.saveCommand(trx, locationId, {
          id: commandId,
          key,
          hash,
          type: 'RECORD_TENDER',
          request,
          result,
          actor,
          now,
        });
        await OutboxQueue.enqueue(trx, {
          id: this.ids.next(),
          locationId,
          topic: `money.${locationId}`,
          eventType: 'tender.recorded',
          payload: { commandId, paymentId, orderId: order.id, orderRevision },
          availableAt: now,
        });
        // Whose credit, how much, and who approved: ids and cents only. No name and no free
        // text, because the audit log outlives a customer's erasure.
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            occurred_at: now,
            actor_employee_id: actor.employeeId,
            device_id: actor.deviceId,
            action: 'CUSTOMER_CREDIT_USED',
            target_type: 'payment',
            target_id: paymentId,
            reason: null,
            details: JSON.stringify({
              orderId: order.id,
              customerId: file.customerId,
              entryId,
              amountCents: amount,
              approvedBy,
              overrideId: approval.overrideId,
            }),
            request_id: null,
          })
          .execute();
        return result;
      });
    } catch (error) {
      // The ledger's own balance rule refused the entry: a race lost in spite of the lock.
      // Nothing was saved (one transaction); the terminal is told what the file holds now.
      if (error instanceof CreditLedgerRefusal) {
        const balanceCents = await creditBalance(this.db, locationId, error.customerId);
        if (balanceCents < request.amountCents) throw new CreditPaymentError('SHORT', balanceCents);
      }
      throw error;
    }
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
      approval?: TenderApproval;
    },
  ): Promise<UndoneTenderResult> {
    if (!context.canRecord) throw new TenderError('FORBIDDEN');
    if (!context.canRefund && context.approval === undefined) throw new TenderError('FORBIDDEN');
    const { overrideId: _spent, ...request } = UndoTenderRequestSchema.parse(raw);
    if (!context.key.trim() || context.key.length > 512) throw new TenderError('KEY_REUSED');
    return this.undoWith(locationId, request, {
      actor: context.actor,
      key: context.key,
      authority: context.canRefund
        ? { by: 'REFUND' }
        : { by: 'APPROVAL', approval: context.approval },
    });
  }

  /**
   * One undo, in its own transaction. `authority` says who allowed it: the session's REFUND,
   * a manager's approval (spent here), or, for a payment by customer credit on an order just
   * cancelled, the hub itself (`returnCreditAfterCancel`).
   */
  private undoWith(
    locationId: string,
    request: Omit<UndoTenderRequest, 'overrideId'>,
    by: { actor: TenderContext['actor']; key: string; authority: UndoAuthority },
  ): Promise<UndoneTenderResult> {
    const { actor, authority } = by;
    const key = `tender-undo:${createHash('sha256').update(by.key).digest('hex')}`;
    const hash = createHash('sha256').update(JSON.stringify({ request, actor })).digest('hex');
    return this.db.transaction().execute(async (trx) => {
      const locked = { revision: await this.lockOrder(trx, locationId, request.orderId) };
      // M6-T11: cash handed back comes out of the register; its drawer is found before the
      // location is locked (RegisterStore.hold). The hub's own return of customer credit
      // after a cancel hands nothing over, so it holds no drawer; its return of counter cash
      // after a cancel (note 5) is handed back from the drawer like any other.
      const handsBackCash =
        request.reason === 'MONEY_RETURNED' &&
        (authority.by !== 'CANCELLED_ORDER' ||
          (
            await trx
              .selectFrom('payments')
              .select('tender_type')
              .where('location_id', '=', locationId)
              .where('id', '=', request.paymentId)
              .executeTakeFirst()
          )?.tender_type === 'CASH');
      const drawer: HeldDrawer | null = handsBackCash
        ? await RegisterStore.hold(trx, locationId, actor)
        : null;
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const prior = await this.savedCommand(trx, locationId, key);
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
      // ADR-0019: a payment by customer credit is undone like a counter payment (it has no
      // shift); its credit goes back on the file it came from.
      const credit = payment.tender_type === 'CUSTOMER_CREDIT';
      const counter =
        payment.reverses_payment_id === null &&
        payment.shift_id === null &&
        (payment.tender_type === 'CASH' || payment.tender_type === 'CARD_EXTERNAL' || credit);
      const driverCash =
        payment.reverses_payment_id === null &&
        payment.shift_id !== null &&
        payment.tender_type === 'CASH';
      // How this kind is written, by its own name: never "cash, otherwise card".
      const kind =
        payment.tender_type === 'CARD_PRESENT' ? null : RECORDED_ROW[payment.tender_type];
      if (
        !(counter || driverCash) ||
        kind === null ||
        !order.quote.ok ||
        ['DRAFT', 'COMPLETED'].includes(order.fulfillmentStatus) ||
        !['PAID', 'PARTIALLY_PAID'].includes(order.paymentStatus)
      )
        throw new TenderError('NOT_UNDOABLE');
      // The file the credit came from: the payment's own USE entry. Without it (the customer
      // was erased since) there is nowhere to put the credit back, and nothing is undone.
      const creditCustomer = credit ? await creditPaidBy(trx, payment.id) : undefined;
      if (credit && creditCustomer === undefined) throw new TenderError('NOT_UNDOABLE');
      // The return after a cancel is the hub's own step, allowed without REFUND or a PIN
      // because the cancel that leads here was itself authorized (a manager, or a manager's
      // PIN), and only as money given back on a cancelled order:
      //  - a payment by customer credit (ADR-0019): it goes back on the customer's file;
      //  - note 5 (owner, 2026-11-25): a counter Cash or Credit record on an order cancelled
      //    before it left the shop (OrderCancelled, not a cancel after the sale, Q-81, nor a
      //    failed delivery). Never driver cash, never the hub's own card reader.
      if (authority.by === 'CANCELLED_ORDER') {
        const returnable =
          order.fulfillmentStatus === 'CANCELLED' &&
          request.reason === 'MONEY_RETURNED' &&
          (credit ||
            (counter &&
              (payment.tender_type === 'CASH' || payment.tender_type === 'CARD_EXTERNAL') &&
              (await cancelledBeforeLeaving(trx, order.id))));
        if (!returnable) throw new TenderError('NOT_UNDOABLE');
      }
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
      if (authority.by === 'APPROVAL') {
        const a = authority.approval;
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
            { account: { kind: kind.account }, deltaCents: minus },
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
      // ADR-0019: the credit is back on the customer's file: the ledger's RETURN entry for
      // this reversal row (written after it: the ledger's own rule reads the row).
      if (creditCustomer !== undefined)
        await writeCreditReturn(trx, this.ids, {
          locationId,
          customerId: creditCustomer,
          orderId: order.id,
          paymentId: reversalId,
          amountCents: amount,
          now,
        });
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
        tender: kind.tender,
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
            overrideId:
              authority.by === 'APPROVAL' ? (authority.approval?.overrideId ?? null) : null,
            // ADR-0019: taken back by the hub right after the order was cancelled.
            ...(authority.by === 'CANCELLED_ORDER' ? { afterCancel: true } : {}),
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
   * ADR-0019: right after a cancel is committed (before the sale or after it), the hub takes
   * back every payment by customer credit still standing on that order, through the undo
   * above, as money given back, in the name of the person who cancelled.
   *
   * No new approval and no REFUND permission, on purpose: nothing is handed over a counter,
   * only the customer's own credit goes back on their file, and the cancel that leads here
   * was itself authorized (a manager, or a manager's PIN). `undoWith` refuses this authority
   * for anything but a payment by customer credit on a cancelled order, or (note 5,
   * `returnMoneyAfterCancel`) a counter Cash or Credit record on an order cancelled before it
   * left the shop.
   *
   * One transaction per payment. A payment that cannot be put back stays standing and is
   * reported in `failed` for the caller to log (the kind of failure only): the order's
   * Payment sheet still lists it, and the day's close waits for it as for any money held on a
   * cancelled order. Asked again, it finds only what is still standing.
   */
  async returnCreditAfterCancel(
    locationId: string,
    orderId: string,
    actor: TenderContext['actor'],
  ): Promise<{
    returned: { paymentId: string; reversalId: string; amountCents: number }[];
    failed: { paymentId: string; reason: string }[];
  }> {
    const standing = await this.db
      .selectFrom('payments as p')
      .innerJoin('orders as o', 'o.id', 'p.order_id')
      .select('p.id')
      .where('p.location_id', '=', locationId)
      .where('p.order_id', '=', orderId)
      .where('o.fulfillment_status', '=', 'CANCELLED')
      .where('p.tender_type', '=', 'CUSTOMER_CREDIT')
      .where('p.reverses_payment_id', 'is', null)
      .where(sql<boolean>`NOT EXISTS(SELECT 1 FROM payments r WHERE r.reverses_payment_id = p.id)`)
      .orderBy('p.order_revision')
      .orderBy('p.id')
      .execute();
    const returned: { paymentId: string; reversalId: string; amountCents: number }[] = [];
    const failed: { paymentId: string; reason: string }[] = [];
    for (const payment of standing) {
      try {
        const undone = await this.returnOne(locationId, orderId, payment.id, actor);
        if (undone !== null)
          returned.push({
            paymentId: undone.paymentId,
            reversalId: undone.reversalId,
            amountCents: undone.amountCents,
          });
      } catch (error) {
        failed.push({
          paymentId: payment.id,
          reason: error instanceof TenderError ? error.kind : 'ERROR',
        });
      }
    }
    return { returned, failed };
  }

  /**
   * Note 5 (owner, 2026-11-25): "no payment actually transacted through the system". Right
   * after an order is cancelled before it left the shop (the plain cancel), the hub takes back
   * each Cash and Credit record made at the counter, through the same undo, as money given
   * back, in the name of the person who cancelled (whose cancel needed a manager). Cash comes
   * out of the drawer as for any cash handed back; a Credit record is refunded on the card
   * terminal. Not touched: driver cash, the hub's own card reader, a cancel after the sale
   * (Q-81) or of a failed delivery: `undoWith` refuses those, and they stay on the order's
   * Payment sheet and hold the day's close as before (Q-84). One transaction per payment.
   */
  async returnMoneyAfterCancel(
    locationId: string,
    orderId: string,
    actor: TenderContext['actor'],
  ): Promise<{
    returned: { paymentId: string; tender: 'CASH' | 'CREDIT'; amountCents: number }[];
    failed: { paymentId: string; reason: string }[];
  }> {
    const standing = await this.db
      .selectFrom('payments as p')
      .innerJoin('orders as o', 'o.id', 'p.order_id')
      .select('p.id')
      .where('p.location_id', '=', locationId)
      .where('p.order_id', '=', orderId)
      .where('o.fulfillment_status', '=', 'CANCELLED')
      .where('p.tender_type', 'in', ['CASH', 'CARD_EXTERNAL'])
      .where('p.shift_id', 'is', null)
      .where('p.reverses_payment_id', 'is', null)
      .where(sql<boolean>`NOT EXISTS(SELECT 1 FROM payments r WHERE r.reverses_payment_id = p.id)`)
      .orderBy('p.order_revision')
      .orderBy('p.id')
      .execute();
    const returned: { paymentId: string; tender: 'CASH' | 'CREDIT'; amountCents: number }[] = [];
    const failed: { paymentId: string; reason: string }[] = [];
    for (const payment of standing) {
      try {
        const undone = await this.returnOne(locationId, orderId, payment.id, actor);
        if (undone !== null && undone.tender !== 'CUSTOMER_CREDIT')
          returned.push({
            paymentId: undone.paymentId,
            tender: undone.tender,
            amountCents: undone.amountCents,
          });
      } catch (error) {
        failed.push({
          paymentId: payment.id,
          reason: error instanceof TenderError ? error.kind : 'ERROR',
        });
      }
    }
    return { returned, failed };
  }

  /**
   * One payment by credit of a cancelled order, taken back at the order's revision as it
   * stands. Each return moves the revision on, and so can anything else: a stale revision
   * is read again a few times before it counts as a failure. Null when somebody undid the
   * payment meanwhile (nothing left to do).
   */
  private async returnOne(
    locationId: string,
    orderId: string,
    paymentId: string,
    actor: TenderContext['actor'],
  ): Promise<UndoneTenderResult | null> {
    for (let attempt = 1; ; attempt += 1) {
      const order = await this.db
        .selectFrom('orders')
        .select('revision')
        .where('location_id', '=', locationId)
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow();
      try {
        return await this.undoWith(
          locationId,
          { paymentId, orderId, expectedRevision: order.revision, reason: 'MONEY_RETURNED' },
          {
            actor,
            key: `cancel:${paymentId}:${this.ids.next()}`,
            authority: { by: 'CANCELLED_ORDER' },
          },
        );
      } catch (error) {
        if (error instanceof TenderError && error.kind === 'ALREADY_UNDONE') return null;
        if (!(error instanceof TenderError && error.kind === 'CONFLICT') || attempt >= 3)
          throw error;
      }
    }
  }

  /**
   * Q-81: why an order that left the shop may not be re-opened and cancelled, or null. The
   * cancel moves no money; the payment record undoes each payment next, so every payment
   * still on the order must be one that can be undone there (a whole counter Cash or Credit
   * record, or driver cash of a driver already cashed out). A payment by customer credit is
   * no reason to refuse (ADR-0019): the hub puts it back itself right after the cancel
   * (`returnCreditAfterCancel`). Read-only; the cancel's own write is refused if anything
   * changes meanwhile, because every money write revises the order (a shift once cashed out
   * stays so).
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
    // ADR-0019: a payment by customer credit is put back by the hub itself after the cancel,
    // so it is no reason to refuse. Any kind not listed here still is.
    if (
      live.some(
        (p) =>
          p.tender_type !== 'CASH' &&
          p.tender_type !== 'CARD_EXTERNAL' &&
          p.tender_type !== 'CUSTOMER_CREDIT',
      )
    )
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
        // ADR-0019: a payment by credit still has the entry that says whose file it came off
        // (gone once that customer is erased: the credit then has nowhere to go back to).
        sql<boolean>`EXISTS(SELECT 1 FROM customer_credit_entries u WHERE u.payment_id=p.id AND u.kind='USE')`.as(
          'credit_entry',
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
    // ADR-0019: a payment by customer credit beside them does not stop a refund of the Cash
    // or Credit part; it is never refunded itself (`canRefund` below).
    const refundableSale =
      order.fulfillment_status === 'COMPLETED' &&
      ['PAID', 'PARTIALLY_REFUNDED'].includes(order.payment_status) &&
      rows.every(
        (r) =>
          (r.shift_id === null &&
            (r.tender_type === 'CASH' ||
              r.tender_type === 'CARD_EXTERNAL' ||
              r.tender_type === 'CUSTOMER_CREDIT')) ||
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
        // ADR-0019: a payment by customer credit is undone like a counter payment, for any
        // of the reasons, while the ledger still says whose credit it was. Never refunded.
        const byCredit = r.tender_type === 'CUSTOMER_CREDIT';
        const creditUndo = byCredit && r.shift_id === null && r.credit_entry;
        const undoable =
          (counter || creditUndo || driverUndo) && !r.undone && open && history.length === 0;
        // Cash still in the driver's hand: only as cash (a payment corrected to Credit is not).
        const heldByDriver =
          driverCash && !r.settled && (history.at(-1)?.to_tender ?? 'CASH') === 'CASH';
        const canRefund =
          !byCredit &&
          refundableSale &&
          (heldByDriver || allInTheDrawer) &&
          !r.undone &&
          refundedCents < r.amount_cents;
        const refundsFromDriver = canRefund && heldByDriver;
        // Each kind by its own name: a payment by customer credit is never listed as Credit,
        // as a card on the reader, or as Cash.
        const originalTender =
          r.tender_type === 'CARD_PRESENT'
            ? 'CARD_READER'
            : r.tender_type === 'CARD_EXTERNAL'
              ? 'CREDIT'
              : r.tender_type === 'CUSTOMER_CREDIT'
                ? 'CUSTOMER_CREDIT'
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
            ? counter || creditUndo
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
