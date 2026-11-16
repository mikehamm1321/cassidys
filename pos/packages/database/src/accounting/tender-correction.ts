import { createHash } from 'node:crypto';
import {
  CorrectTenderRequestSchema,
  CorrectedTenderResultSchema,
  OrderSnapshotSchema,
  type CorrectedTenderResult,
  type OrderEventBody,
} from '@cassidys/contracts';
import { applyOrderEvent, type Clock, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { LedgerStore } from './ledger';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { reservedBase } from './payment-attempts';

export class TenderCorrectionError extends Error {
  constructor(
    readonly kind:
      'FORBIDDEN' | 'NOT_FOUND' | 'KEY_REUSED' | 'CONFLICT' | 'NOT_CORRECTABLE' | 'NO_CHANGE',
  ) {
    super(
      {
        FORBIDDEN: 'A manager must correct a payment record',
        NOT_FOUND: 'Payment or order not found',
        KEY_REUSED: 'This request was already used for a different correction',
        CONFLICT: 'The order changed; reload its payment record',
        NOT_CORRECTABLE: 'Only a completed, paid counter payment can be corrected here',
        NO_CHANGE: 'The payment is already recorded that way',
      }[kind],
    );
  }
}
export interface CorrectionContext {
  actor: { employeeId: string; deviceId: string };
  key: string;
  canCorrect: boolean;
}
export class TenderCorrectionStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  async correct(
    locationId: string,
    raw: unknown,
    context: CorrectionContext,
  ): Promise<CorrectedTenderResult> {
    if (!context.canCorrect) throw new TenderCorrectionError('FORBIDDEN');
    const request = CorrectTenderRequestSchema.parse(raw),
      { actor } = context;
    if (!context.key.trim() || context.key.length > 512)
      throw new TenderCorrectionError('KEY_REUSED');
    const key = `correct-tender:${createHash('sha256').update(context.key).digest('hex')}`;
    const hash = createHash('sha256').update(JSON.stringify({ request, actor })).digest('hex');
    return this.db.transaction().execute(async (trx) => {
      const locked = await trx
        .selectFrom('orders')
        .select('revision')
        .where('id', '=', request.orderId)
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) throw new TenderCorrectionError('NOT_FOUND');
      // Same order -> location lock ordering as every other money write. No drawer/printer lock.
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
        if (saved.command_hash !== hash) throw new TenderCorrectionError('KEY_REUSED');
        return CorrectedTenderResultSchema.parse(saved.result);
      }
      if (locked.revision !== request.expectedRevision) throw new TenderCorrectionError('CONFLICT');
      const revision = await trx
        .selectFrom('order_revisions')
        .select('snapshot')
        .where('order_id', '=', request.orderId)
        .where('revision', '=', locked.revision)
        .executeTakeFirstOrThrow();
      const order = OrderSnapshotSchema.parse(revision.snapshot);
      if (
        order.fulfillmentStatus !== 'COMPLETED' ||
        order.paymentStatus !== 'PAID' ||
        order.fulfillment.type === 'DELIVERY'
      )
        throw new TenderCorrectionError('NOT_CORRECTABLE');
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', request.paymentId)
        .where('order_id', '=', request.orderId)
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      if (!payment) throw new TenderCorrectionError('NOT_FOUND');
      if (
        payment.shift_id !== null ||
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
        throw new TenderCorrectionError('NOT_CORRECTABLE');
      const latest = await trx
        .selectFrom('tender_corrections')
        .select('to_tender')
        .where('payment_id', '=', payment.id)
        .orderBy('order_revision', 'desc')
        .limit(1)
        .executeTakeFirst();
      const from = latest?.to_tender ?? (payment.tender_type === 'CASH' ? 'CASH' : 'CREDIT');
      if (from === request.tender) throw new TenderCorrectionError('NO_CHANGE');
      const id = this.ids.next(),
        commandId = this.ids.next(),
        now = this.clock.now();
      const commandClock: Clock = {
        now: () => now,
        nowMs: () => now.getTime(),
        nowIso: () => now.toISOString(),
      };
      const result: CorrectedTenderResult = {
        correctionId: id,
        paymentId: payment.id,
        orderId: order.id,
        orderRevision: order.revision + 1,
        from,
        to: request.tender,
        amountCents: payment.amount_cents,
      };
      const journal = await new LedgerStore(this.db, commandClock, this.ids).postInTransaction(
        trx,
        locationId,
        {
          sourceType: 'TENDER_CORRECTED',
          sourceId: id,
          reason: request.reason,
          postings: [
            {
              account: { kind: from === 'CASH' ? 'REGISTER_CASH' : 'EXTERNAL_CARD' },
              deltaCents: -payment.amount_cents,
            },
            {
              account: { kind: request.tender === 'CASH' ? 'REGISTER_CASH' : 'EXTERNAL_CARD' },
              deltaCents: payment.amount_cents,
            },
          ],
        },
        { actor, key: `correction:${id}` },
      );
      const event: OrderEventBody = {
        type: 'OrderTenderCorrected',
        correctionId: id,
        paymentId: payment.id,
        from,
        to: request.tender,
        amountCents: payment.amount_cents,
      };
      applyOrderEvent(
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
          snapshot: { ...order, revision: result.orderRevision, updatedAt: now.toISOString() },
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
          type: 'CORRECT_TENDER',
          request: JSON.stringify({ type: 'CORRECT_TENDER', ...request }),
          result: JSON.stringify(result),
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      await trx
        .insertInto('tender_corrections')
        .values({
          id,
          location_id: locationId,
          order_id: order.id,
          payment_id: payment.id,
          command_id: commandId,
          journal_id: journal.transactionId,
          order_revision: result.orderRevision,
          from_tender: from,
          to_tender: request.tender,
          amount_cents: payment.amount_cents,
          recorded_at: now,
        })
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'TENDER_CORRECTED',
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
        eventType: 'tender.corrected',
        payload: { commandId, ...result },
        availableAt: now,
      });
      return result;
    });
  }
}
