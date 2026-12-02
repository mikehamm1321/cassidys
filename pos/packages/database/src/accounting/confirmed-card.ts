import { createHash } from 'node:crypto';
import {
  ConfirmedCardCaptureSchema,
  ConfirmedCardSavedSchema,
  OrderSnapshotSchema,
  type ConfirmedCardCapture,
  type LedgerPost,
  type OrderEventBody,
} from '@cassidys/contracts';
import {
  add,
  applyOrderEvent,
  cents,
  subtract,
  ZERO,
  type Clock,
  type IdGen,
} from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { LedgerStore } from './ledger';
import { CashError } from './cash-errors';
import { allocateDeliveredCardTips } from './card-tips';
import {
  advanceAttempt,
  matchingCaptureAttempt,
  rejectUnlinkedReservedSource,
  reservedBase,
} from './payment-attempts';

/**
 * INTERNAL verified capture accounting, not a payment provider or a client command.
 * A future adapter must first persist its verified provider fact in its inbox and
 * retain any rejected application for reconciliation. This method never charges.
 */
export class ConfirmedCardStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  record(
    locationId: string,
    raw: ConfirmedCardCapture,
    context: { actor: { employeeId: string; deviceId: string } },
  ) {
    return this.db
      .transaction()
      .execute((trx) => this.recordInTransaction(trx, locationId, raw, context));
  }
  /**
   * INTERNAL: compose capture accounting with the verified inbox's applied marker.
   * Caller owns a read-committed transaction and must retain the verified provider
   * observation separately before trying to apply it. No network I/O here. Lock
   * affected orders in sorted order before location locks when composing batches.
   * The result is provisional until the outer transaction commits successfully.
   */
  async recordInTransaction(
    trx: Transaction<Database>,
    locationId: string,
    raw: ConfirmedCardCapture,
    context: { actor: { employeeId: string; deviceId: string } },
  ) {
    const fact = ConfirmedCardCaptureSchema.parse(raw),
      actor = context.actor;
    // Do not reinterpret pre-scope receipts as Stripe or change their hash/key.
    const scope = fact.providerScope;
    const source = scope
      ? [scope.provider, scope.environment, fact.providerAccountId, fact.providerRef]
      : [fact.providerAccountId, fact.providerRef];
    const key = `${scope ? 'card:v2' : 'card'}:${createHash('sha256')
      .update(JSON.stringify(source))
      .digest('hex')}`;
    const hash = createHash('sha256').update(JSON.stringify(fact)).digest('hex');
    const locked = await trx
      .selectFrom('orders')
      .select('revision')
      .where('location_id', '=', locationId)
      .where('id', '=', fact.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw new CashError('NOT_FOUND');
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
      if (prior.command_hash !== hash) throw new CashError('KEY_REUSED');
      return ConfirmedCardSavedSchema.parse(prior.result);
    }
    if (
      await trx
        .selectFrom('payments')
        .select('id')
        .where('provider_account_id', '=', fact.providerAccountId)
        .where('provider_ref', '=', fact.providerRef)
        .where('provider_name', scope ? '=' : 'is', scope?.provider ?? null)
        .where('provider_environment', scope ? '=' : 'is', scope?.environment ?? null)
        .executeTakeFirst()
    )
      throw new CashError('KEY_REUSED');
    const attempt = await matchingCaptureAttempt(trx, locationId, fact);
    if (!attempt && locked.revision !== fact.expectedRevision) throw new CashError('CONFLICT');
    const row = await trx
      .selectFrom('order_revisions')
      .select('snapshot')
      .where('order_id', '=', fact.orderId)
      .where('revision', '=', locked.revision)
      .executeTakeFirstOrThrow();
    const order = OrderSnapshotSchema.parse(row.snapshot);
    // Delivery card captures may carry a driver tip (M5). Counter captures (pickup,
    // dine-in, catering; M6-T05) carry none until the tip policy is decided (Q-10).
    if (
      !order.quote.ok ||
      (order.fulfillment.type !== 'DELIVERY' && fact.tipCents !== 0) ||
      ['DRAFT', 'CANCELLED', 'COMPLETED'].includes(order.fulfillmentStatus) ||
      !['UNPAID', 'PARTIALLY_PAID'].includes(order.paymentStatus)
    )
      throw new CashError('ORDER_UNAVAILABLE');
    const sum = await trx
      .selectFrom('payments')
      .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('amount'))
      .where('order_id', '=', order.id)
      .executeTakeFirstOrThrow();
    const previous = cents(Number(sum.amount)),
      total = cents(order.quote.totalCents),
      amount = cents(fact.amountCents),
      tip = cents(fact.tipCents),
      charged = add(amount, tip);
    if (
      amount > subtract(subtract(total, previous), await reservedBase(trx, order.id, attempt?.id))
    )
      throw new CashError('AMOUNT_EXCEEDS_DUE');
    await rejectUnlinkedReservedSource(trx, fact);
    const commandId = this.ids.next(),
      paymentId = this.ids.next(),
      now = this.clock.now(),
      orderRevision = order.revision + 1;
    const postings: LedgerPost['postings'] = [
      { account: { kind: 'PROCESSOR_CLEARING' }, deltaCents: charged },
      { account: { kind: 'ORDER_CLEARING' }, deltaCents: subtract(ZERO, amount) },
    ];
    if (tip > 0) postings.push({ account: { kind: 'TIPS_HELD' }, deltaCents: subtract(ZERO, tip) });
    const ledger = new LedgerStore(this.db, this.clock, this.ids);
    const journal = await ledger.postInTransaction(
      trx,
      locationId,
      {
        sourceType: 'CARD_CAPTURED',
        sourceId: paymentId,
        reason: 'Verified captured card payment',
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
        tender_type: 'CARD_PRESENT',
        state: 'CAPTURED',
        amount_cents: amount,
        tip_cents: tip,
        tendered_cents: null,
        change_cents: null,
        provider_account_id: fact.providerAccountId,
        provider_ref: fact.providerRef,
        provider_name: scope?.provider ?? null,
        provider_environment: scope?.environment ?? null,
        attempt_id: fact.attemptId ?? null,
        order_revision: orderRevision,
        captured_at: new Date(fact.capturedAt),
      })
      .execute();
    if (attempt)
      await advanceAttempt(
        trx,
        attempt,
        'CAPTURED',
        fact.providerRef,
        paymentId,
        'CAPTURED',
        this.clock,
        this.ids,
      );
    const event: OrderEventBody = {
      type: 'OrderCardCaptured',
      paymentId,
      amountCents: amount,
      tipCents: tip,
      capturedCents: add(previous, amount),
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
    const result = { commandId, paymentId, orderRevision };
    await trx
      .insertInto('money_commands')
      .values({
        id: commandId,
        location_id: locationId,
        shift_id: null,
        command_key: key,
        command_hash: hash,
        type: 'RECORD_CARD_CAPTURE',
        request: JSON.stringify({
          type: 'RECORD_CARD_CAPTURE',
          ...fact,
          ...(attempt
            ? { expectedRevision: order.revision, reservationRevision: fact.expectedRevision }
            : {}),
        }),
        result: JSON.stringify(result),
        actor_id: actor.employeeId,
        device_id: actor.deviceId,
        recorded_at: now,
      })
      .execute();
    await allocateDeliveredCardTips(trx, ledger, locationId, order.id, actor, this.clock, this.ids);
    await OutboxQueue.enqueue(trx, {
      id: this.ids.next(),
      locationId,
      topic: `money.${locationId}`,
      eventType: 'card.capture-recorded',
      payload: { commandId, paymentId, orderId: order.id, orderRevision },
      availableAt: now,
    });
    return result;
  }
}
