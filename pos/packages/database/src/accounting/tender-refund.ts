import { createHash } from 'node:crypto';
import {
  RefundTenderRequestSchema,
  RefundedTenderResultSchema,
  OrderSnapshotSchema,
  type CashMovement,
  type RefundedTenderResult,
  type OrderEventBody,
} from '@cassidys/contracts';
import { add, cents, ZERO, applyOrderEvent, type Clock, type IdGen } from '@cassidys/domain';
import type { Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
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
      | 'DRIVER_NOT_SETTLED'
      | 'CUSTOMER_CREDIT',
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
        // ADR-0019: a payment by customer credit is never refunded (nothing was handed over).
        CUSTOMER_CREDIT:
          'Customer credit is put back by undoing the payment or cancelling the order',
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
      // ADR-0019: a payment by customer credit beside the refunded one is fine: the Cash or
      // Credit part goes back as before, and the credit stays where it is.
      const others = await trx
        .selectFrom('payments')
        .select(['tender_type', 'shift_id'])
        .where('order_id', '=', order.id)
        .execute();
      if (others.some((p) => !['CASH', 'CARD_EXTERNAL', 'CUSTOMER_CREDIT'].includes(p.tender_type)))
        throw new TenderRefundError('NOT_REFUNDABLE');
      const payment = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', request.paymentId)
        .where('order_id', '=', request.orderId)
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      if (!payment) throw new TenderRefundError('NOT_FOUND');
      // The payment by credit itself is never refunded: it is undone, or its order cancelled.
      if (payment.tender_type === 'CUSTOMER_CREDIT') throw new TenderRefundError('CUSTOMER_CREDIT');
      // Q-89: cash a driver collected and still holds (not cashed out) is given back out of
      // the driver's hand: it comes off what that driver hands in, and no drawer opens.
      // Lock order: the order, the shop, then the driver's shift (as the cash store does).
      const driverShift =
        payment.shift_id !== null && payment.tender_type === 'CASH'
          ? await trx
              .selectFrom('driver_shifts')
              .select(['id', 'employee_id'])
              .where('location_id', '=', locationId)
              .where('id', '=', payment.shift_id)
              .forUpdate()
              .executeTakeFirst()
          : undefined;
      const fromDriver =
        driverShift !== undefined && !(await shiftSettled(trx, driverShift.id))
          ? driverShift
          : undefined;
      // Q-81: once cashed out, driver cash is in the drawer and is given back from it like any
      // other register cash; a register refund waits for every driver on the order.
      if (fromDriver === undefined)
        for (const p of others)
          if (p.shift_id !== null && !(await shiftSettled(trx, p.shift_id)))
            throw new TenderRefundError('DRIVER_NOT_SETTLED');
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
      // Only cash can be in a driver's hand.
      if (fromDriver !== undefined && from !== 'CASH')
        throw new TenderRefundError('NOT_REFUNDABLE');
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
              account:
                fromDriver !== undefined
                  ? { kind: 'DRIVER_CASH', shiftId: fromDriver.id }
                  : { kind: from === 'CASH' ? 'REGISTER_CASH' : 'EXTERNAL_CARD' },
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
          shift_id: fromDriver?.id ?? null,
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
      if (fromDriver !== undefined) {
        await this.cashReturned(trx, {
          locationId,
          shift: fromDriver,
          commandId,
          journalId: journal.transactionId,
          paymentId: payment.id,
          orderId: order.id,
          amountCents: request.amountCents,
          now,
        });
      } else if (from === 'CASH')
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

  /**
   * Q-89: the driver's cash page for a refund off the driver: one CASH_RETURNED entry, a new
   * version (so a hand-in or settlement worked out before the money was given back is refused
   * as stale), and word to the driver's phone and the cash page to read again. The database
   * refuses the refund without this entry, and this entry without its refund.
   */
  private async cashReturned(
    trx: Transaction<Database>,
    input: {
      locationId: string;
      shift: { id: string; employee_id: string };
      commandId: string;
      journalId: string;
      paymentId: string;
      orderId: string;
      amountCents: number;
      now: Date;
    },
  ): Promise<void> {
    const movement: CashMovement = {
      type: 'CASH_RETURNED',
      paymentId: input.paymentId,
      orderId: input.orderId,
      amountCents: input.amountCents,
    };
    await trx
      .insertInto('driver_cash_movements')
      .values({
        id: this.ids.next(),
        location_id: input.locationId,
        shift_id: input.shift.id,
        driver_id: input.shift.employee_id,
        command_id: input.commandId,
        payload: JSON.stringify(movement),
        journal_id: input.journalId,
        // The payment is named in the entry itself: this column marks a payment's one
        // capture (a unique index), so a return leaves it empty.
        payment_id: null,
        drawer_id: null,
        recorded_at: input.now,
      })
      .execute();
    const state = await trx
      .updateTable('driver_cash_states')
      .set((eb) => ({ version: eb('version', '+', 1) }))
      .where('shift_id', '=', input.shift.id)
      .returning('version')
      .executeTakeFirstOrThrow();
    await OutboxQueue.enqueue(trx, {
      id: this.ids.next(),
      locationId: input.locationId,
      topic: `money.${input.locationId}`,
      eventType: 'cash.changed',
      payload: { commandId: input.commandId, shiftId: input.shift.id, version: state.version },
      availableAt: input.now,
    });
  }
}
