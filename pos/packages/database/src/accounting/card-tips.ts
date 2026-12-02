import { createHash } from 'node:crypto';
import { cents, subtract, ZERO, type Clock, type IdGen } from '@cassidys/domain';
import type { Transaction } from 'kysely';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';
import type { LedgerStore } from './ledger';
import { CashError } from './cash-errors';

/** Internal successful-delivery hook. Caller holds order then location locks. */
export async function allocateDeliveredCardTips(
  trx: Transaction<Database>,
  ledger: LedgerStore,
  locationId: string,
  orderId: string,
  actor: { employeeId: string; deviceId: string },
  clock: Clock,
  ids: IdGen,
) {
  const stop = await trx
    .selectFrom('delivery_run_stops as s')
    .innerJoin('delivery_runs as r', 'r.id', 's.run_id')
    .select(['r.shift_id', 'r.employee_id'])
    .where('s.location_id', '=', locationId)
    .where('s.order_id', '=', orderId)
    .where('s.delivered_at', 'is not', null)
    .where('s.failed_at', 'is', null)
    .where('s.resolved_at', 'is', null)
    .executeTakeFirst();
  if (!stop) return;
  const pending = await trx
    .selectFrom('payments as p')
    .leftJoin('driver_cash_movements as m', 'm.payment_id', 'p.id')
    .select(['p.id', 'p.tip_cents'])
    .where('p.location_id', '=', locationId)
    .where('p.order_id', '=', orderId)
    .where('p.tender_type', '=', 'CARD_PRESENT')
    .where('p.tip_cents', '>', 0)
    .where('m.id', 'is', null)
    .orderBy('p.id')
    .execute();
  if (!pending.length) return;
  const shift = await trx
    .selectFrom('driver_shifts')
    .select('status')
    .where('id', '=', stop.shift_id)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (shift.status !== 'OPEN') throw new CashError('CLOSED');
  for (const payment of pending) {
    const state = await trx
      .selectFrom('driver_cash_states')
      .selectAll()
      .where('shift_id', '=', stop.shift_id)
      .executeTakeFirst();
    if (state?.settled_at) throw new CashError('SETTLED');
    const commandId = ids.next(),
      now = clock.now(),
      amount = cents(payment.tip_cents),
      version = (state?.version ?? 0) + 1;
    const command = {
      type: 'ALLOCATE_CARD_TIP',
      shiftId: stop.shift_id,
      expectedVersion: version - 1,
      paymentId: payment.id,
      orderId,
      amountCents: amount,
    };
    const result = { commandId, shiftId: stop.shift_id, version };
    await trx
      .insertInto('money_commands')
      .values({
        id: commandId,
        location_id: locationId,
        shift_id: stop.shift_id,
        command_key: `tip-earn:${payment.id}`,
        command_hash: createHash('sha256').update(JSON.stringify(command)).digest('hex'),
        type: command.type,
        request: JSON.stringify(command),
        result: JSON.stringify(result),
        actor_id: actor.employeeId,
        device_id: actor.deviceId,
        recorded_at: now,
      })
      .execute();
    const journal = await ledger.postInTransaction(
      trx,
      locationId,
      {
        sourceType: 'CARD_TIP_EARNED',
        sourceId: payment.id,
        reason: 'Captured tip attributed to successful delivery',
        postings: [
          { account: { kind: 'TIPS_HELD' }, deltaCents: amount },
          {
            account: { kind: 'DRIVER_TIPS_PAYABLE', shiftId: stop.shift_id },
            deltaCents: subtract(ZERO, amount),
          },
        ],
      },
      { actor, key: `tip-earn:${payment.id}` },
    );
    if (!state)
      await trx
        .insertInto('driver_cash_states')
        .values({ location_id: locationId, shift_id: stop.shift_id, version: 0, settled_at: null })
        .execute();
    await trx
      .updateTable('driver_cash_states')
      .set({ version })
      .where('shift_id', '=', stop.shift_id)
      .execute();
    await trx
      .insertInto('driver_cash_movements')
      .values({
        id: ids.next(),
        location_id: locationId,
        shift_id: stop.shift_id,
        driver_id: stop.employee_id,
        command_id: commandId,
        payment_id: payment.id,
        journal_id: journal.transactionId,
        drawer_id: null,
        payload: JSON.stringify({
          type: 'CARD_TIP_EARNED',
          paymentId: payment.id,
          orderId,
          amountCents: amount,
        }),
        recorded_at: now,
      })
      .execute();
    await OutboxQueue.enqueue(trx, {
      id: ids.next(),
      locationId,
      topic: `money.${locationId}`,
      eventType: 'cash.changed',
      payload: result,
      availableAt: now,
    });
  }
}
