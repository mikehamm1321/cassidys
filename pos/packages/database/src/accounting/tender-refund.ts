import { createHash } from 'node:crypto';
import {
  RefundTenderRequestSchema,
  RefundedTenderResultSchema,
  OrderSnapshotSchema,
  type RefundedTenderResult,
  type OrderEventBody,
} from '@cassidys/contracts';
import { add, cents, ZERO, applyOrderEvent, type Clock, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { LedgerStore } from './ledger';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { reservedBase } from './payment-attempts';
import { RegisterStore } from '../register/drawer';
import { DRIVER_NOT_SETTLED_MESSAGE, shiftSettled } from './tender';

export class TenderRefundError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'CONFLICT'
      | 'NOT_REFUNDABLE'
      | 'AMOUNT_EXCEEDED'
      | 'DRIVER_NOT_SETTLED',
  ) {
    super(
      {
        FORBIDDEN: 'A manager must record a refund',
        NOT_FOUND: 'Payment or order not found',
        KEY_REUSED: 'This request was already used for a different refund',
        CONFLICT: 'The order changed; reload its payment record',
        NOT_REFUNDABLE: 'Only a completed recorded payment can be refunded here',
        AMOUNT_EXCEEDED: 'The refund exceeds what remains on this payment',
        DRIVER_NOT_SETTLED: DRIVER_NOT_SETTLED_MESSAGE,
      }[kind],
    );
  }
}
export interface RefundContext {
  actor: { employeeId: string; deviceId: string };
  key: string;
  canRefund: boolean;
}
export class TenderRefundStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  async refund(
    locationId: string,
    raw: unknown,
    context: RefundContext,
  ): Promise<RefundedTenderResult> {
    if (!context.canRefund) throw new TenderRefundError('FORBIDDEN');
    const request = RefundTenderRequestSchema.parse(raw),
      { actor } = context;
    if (!context.key.trim() || context.key.length > 512) throw new TenderRefundError('KEY_REUSED');
    const key = `refund-tender:${createHash('sha256').update(context.key).digest('hex')}`;
    const hash = createHash('sha256').update(JSON.stringify({ request, actor })).digest('hex');
    return this.db.transaction().execute(async (trx) => {
      const locked = await trx
        .selectFrom('orders')
        .select('revision')
        .where('id', '=', request.orderId)
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) throw new TenderRefundError('NOT_FOUND');
      // R-74: cash given back comes out of the register, so its drawer opens, as for an undo.
      // The drawer's rows are held before the location lock (RegisterStore.hold); whether the
      // refund is cash is only known later, and holding them for a credit refund costs nothing.
      const drawer = await RegisterStore.hold(trx, locationId, actor);
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const saved = await trx
        .selectFrom('money_commands')
        .select(['command_hash', 'result'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', key)
        .executeTakeFirst();
      if (saved) {
        if (saved.command_hash !== hash) throw new TenderRefundError('KEY_REUSED');
        return RefundedTenderResultSchema.parse(saved.result);
      }
      if (locked.revision !== request.expectedRevision) throw new TenderRefundError('CONFLICT');
      const revision = await trx
        .selectFrom('order_revisions')
        .select('snapshot')
        .where('order_id', '=', request.orderId)
        .where('revision', '=', locked.revision)
        .executeTakeFirstOrThrow();
      const order = OrderSnapshotSchema.parse(revision.snapshot);
      if (
        order.fulfillmentStatus !== 'COMPLETED' ||
        !['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus)
      )
        throw new TenderRefundError('NOT_REFUNDABLE');
      // The disabled reader's historical partial captures have their own refund lifecycle.
      // Do not combine that lifecycle with staff-recorded returns before a reviewed mixed flow.
      const others = await trx
        .selectFrom('payments')
        .select(['tender_type', 'shift_id'])
        .where('order_id', '=', order.id)
        .execute();
      if (others.some((p) => !['CASH', 'CARD_EXTERNAL'].includes(p.tender_type)))
        throw new TenderRefundError('NOT_REFUNDABLE');
      // Q-81: cash a driver collected is given back from the drawer, so only once every driver
      // on the order handed theirs in (cashed out); then it is register cash like any other.
      for (const p of others)
        if (p.shift_id !== null && !(await shiftSettled(trx, p.shift_id)))
          throw new TenderRefundError('DRIVER_NOT_SETTLED');
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', request.paymentId)
        .where('order_id', '=', request.orderId)
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      if (!payment) throw new TenderRefundError('NOT_FOUND');
      if (
        (payment.shift_id !== null && payment.tender_type !== 'CASH') ||
        payment.reverses_payment_id !== null ||
        payment.tip_cents !== 0 ||
        !['CASH', 'CARD_EXTERNAL'].includes(payment.tender_type) ||
        payment.amount_cents <= 0 ||
        (await reservedBase(trx, order.id)) > 0 ||
        (await trx
          .selectFrom('payments')
          .select('id')
          .where('reverses_payment_id', '=', payment.id)
          .executeTakeFirst()) ||
        (await trx
          .selectFrom('card_refunds')
          .select('id')
          .where('payment_id', '=', payment.id)
          .executeTakeFirst())
      )
        throw new TenderRefundError('NOT_REFUNDABLE');
      const latest = await trx
        .selectFrom('tender_corrections')
        .select('to_tender')
        .where('payment_id', '=', payment.id)
        .orderBy('order_revision', 'desc')
        .limit(1)
        .executeTakeFirst();
      const from = latest?.to_tender ?? (payment.tender_type === 'CASH' ? 'CASH' : 'CREDIT');
      const priorRefunds = await trx
        .selectFrom('tender_refunds')
        .select(['amount_cents', 'payment_id'])
        .where('order_id', '=', order.id)
        .execute();
      const refunded = priorRefunds
        .filter((r) => r.payment_id === payment.id)
        .reduce((n, r) => add(n, cents(r.amount_cents)), ZERO);
      if (request.amountCents > payment.amount_cents - refunded)
        throw new TenderRefundError('AMOUNT_EXCEEDED');
      const captures = await trx
        .selectFrom('payments')
        .select('amount_cents')
        .where('order_id', '=', order.id)
        .execute();
      const capturedCents = captures.reduce((n, p) => add(n, cents(p.amount_cents)), ZERO);
      const refundedCents = priorRefunds.reduce(
        (n, r) => add(n, cents(r.amount_cents)),
        cents(request.amountCents),
      );
      const id = this.ids.next(),
        commandId = this.ids.next(),
        now = this.clock.now();
      const commandClock: Clock = {
        now: () => now,
        nowMs: () => now.getTime(),
        nowIso: () => now.toISOString(),
      };
      const result: RefundedTenderResult = {
        refundId: id,
        paymentId: payment.id,
        orderId: order.id,
        orderRevision: order.revision + 1,
        tender: from,
        amountCents: request.amountCents,
        remainingCents: payment.amount_cents - refunded - request.amountCents,
      };
      const journal = await new LedgerStore(this.db, commandClock, this.ids).postInTransaction(
        trx,
        locationId,
        {
          sourceType: 'TENDER_REFUNDED',
          sourceId: id,
          reason: request.reason,
          postings: [
            {
              account: { kind: from === 'CASH' ? 'REGISTER_CASH' : 'EXTERNAL_CARD' },
              deltaCents: -request.amountCents,
            },
            {
              account: { kind: 'ORDER_CLEARING' },
              deltaCents: request.amountCents,
            },
          ],
        },
        { actor, key: `refund:${id}` },
      );
      const event: OrderEventBody = {
        type: 'OrderTenderRefunded',
        refundId: id,
        paymentId: payment.id,
        amountCents: request.amountCents,
        refundedCents,
        capturedCents,
      };
      const updated = applyOrderEvent(
        {
          channel: order.channel,
          cart: order.cart,
          fulfillment: order.fulfillment,
          fulfillmentStatus: order.fulfillmentStatus,
          paymentStatus: order.paymentStatus,
        },
        event,
      );
      await new OrderStore(this.db, commandClock, this.ids).reviseInTransaction(
        trx,
        order.id,
        order.revision,
        {
          snapshot: {
            ...order,
            paymentStatus: updated.paymentStatus,
            revision: result.orderRevision,
            updatedAt: now.toISOString(),
          },
          actor,
          occurredAt: now,
          events: [event],
        },
      );
      await trx
        .insertInto('money_commands')
        .values({
          id: commandId,
          location_id: locationId,
          shift_id: null,
          command_key: key,
          command_hash: hash,
          type: 'REFUND_TENDER',
          request: JSON.stringify({ type: 'REFUND_TENDER', ...request }),
          result: JSON.stringify(result),
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      await trx
        .insertInto('tender_refunds')
        .values({
          id,
          location_id: locationId,
          order_id: order.id,
          payment_id: payment.id,
          command_id: commandId,
          journal_id: journal.transactionId,
          order_revision: result.orderRevision,
          tender: from,
          amount_cents: request.amountCents,
          recorded_at: now,
        })
        .execute();
      if (from === 'CASH')
        await RegisterStore.requestOpen(trx, this.ids, {
          locationId,
          drawer,
          actor,
          reason: 'CASH_RETURNED',
          paymentId: payment.id,
          key: `refund:${id}`,
          now,
        });
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'TENDER_REFUNDED',
          target_type: 'payment',
          target_id: payment.id,
          reason: request.reason,
          details: JSON.stringify(result),
          request_id: null,
        })
        .execute();
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId,
        topic: `money.${locationId}`,
        eventType: 'tender.refunded',
        payload: { commandId, ...result },
        availableAt: now,
      });
      return result;
    });
  }
}
