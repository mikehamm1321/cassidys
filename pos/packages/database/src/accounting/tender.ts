import { createHash } from 'node:crypto';
import {
  OrderSnapshotSchema,
  RecordTenderRequestSchema,
  RecordedTenderResultSchema,
  type LedgerPost,
  type OrderEventBody,
  type RecordedTenderResult,
} from '@cassidys/contracts';
import { applyOrderEvent, cents, subtract, ZERO, type Clock, type IdGen } from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { LedgerStore } from './ledger';
import { reservedBase } from './payment-attempts';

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
      | 'CARD_PAYMENT_OPEN',
  ) {
    super(
      {
        FORBIDDEN: 'Recording a payment needs the payment permission',
        NOT_FOUND: 'Order not found',
        KEY_REUSED: 'This request was already used for a different payment',
        CONFLICT: 'The order changed; reload it and try again',
        ORDER_UNAVAILABLE: 'This order cannot take a payment now',
        AMOUNT_MISMATCH: 'The amount is not what is still due on this order; reload it',
        DRIVER_COLLECTS: 'Cash for a delivery is collected by the driver, not at the counter',
        CARD_PAYMENT_OPEN: 'A card payment is open on this order; finish or cancel it first',
      }[kind],
    );
  }
}

export interface TenderContext {
  actor: { employeeId: string; deviceId: string };
  /** One key per press, from the terminal; a repeat answers with the saved result. */
  key: string;
  canRecord: boolean;
}

/**
 * M6-T06 (ADR-0014): staff record how an order was paid. Nothing is charged here: cash goes
 * into the register and cards are charged on the shop's own card terminal. The record is
 * the employee's statement, written once with its journal, payment row, order event and
 * revision in one transaction; the database checks the set at commit.
 *
 * Always the whole balance due (the shop does not split checks). Cash for a delivery is the
 * driver's and is collected on the shift (CashStore), never here.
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
    if (!context.key.trim() || context.key.length > 128) throw new TenderError('KEY_REUSED');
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
    await trx
      .selectFrom('locations')
      .select('id')
      .where('id', '=', locationId)
      .forUpdate()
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
    if (request.tender === 'CASH' && order.fulfillment.type === 'DELIVERY')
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
    // What the cashier saw must be exactly what is due: no part payments, no overpayment.
    if (amount !== due) throw new TenderError('AMOUNT_MISMATCH');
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
    const event: OrderEventBody = {
      type: cash ? 'OrderCashCaptured' : 'OrderExternalCardRecorded',
      paymentId,
      amountCents: amount,
      capturedCents: total,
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
}
