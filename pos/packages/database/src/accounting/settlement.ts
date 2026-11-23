import { CashSettlementSchema, type CashCommand, type CashMovement } from '@cassidys/contracts';
import { add, cents, SETTLED_PAYMENT_STATUSES, subtract, ZERO } from '@cassidys/domain';
import { projectDriverSettlement, type DriverSettlementEntry } from '@cassidys/payments';
import type { Transaction } from 'kysely';
import type { Database } from '../schema';
import { CashError } from './cash-errors';
import type { LedgerStore } from './ledger';

/** Caller holds the location/shift lock; dispatch and cash writes use the same lock. */
export async function hasUnpaidDeliveredOrders(
  trx: Transaction<Database>,
  locationId: string,
  shiftId: string,
) {
  return !!(await trx
    .selectFrom('delivery_run_stops as s')
    .innerJoin('delivery_runs as r', 'r.id', 's.run_id')
    .innerJoin('orders as o', 'o.id', 's.order_id')
    .select('o.id')
    .where('s.location_id', '=', locationId)
    .where('r.shift_id', '=', shiftId)
    .where('s.delivered_at', 'is not', null)
    .where('o.total_cents', '>', 0)
    // Settled, as for completing an order: refunded orders were paid (M6-T09).
    .where('o.payment_status', 'not in', [...SETTLED_PAYMENT_STATUSES])
    .executeTakeFirst());
}

/** Internal manager command; receipt/state/outbox are saved by CashStore in this transaction. */
export async function settleDriverCash(
  trx: Transaction<Database>,
  ledger: LedgerStore,
  locationId: string,
  command: Extract<CashCommand, { type: 'SETTLE' }>,
  commandId: string,
  driverId: string,
  actor: { employeeId: string; deviceId: string },
  now: Date,
  entries: DriverSettlementEntry[],
) {
  if (
    await trx
      .selectFrom('delivery_runs')
      .select('id')
      .where('location_id', '=', locationId)
      .where('shift_id', '=', command.shiftId)
      .where('status', '=', 'DEPARTED')
      .executeTakeFirst()
  )
    throw new CashError('ACTIVE_RUN');
  if (await hasUnpaidDeliveredOrders(trx, locationId, command.shiftId))
    throw new CashError('UNPAID_ORDERS');
  const projection = projectDriverSettlement(
    { locationId, shiftId: command.shiftId, driverId },
    entries,
  );
  if (projection.cardTipsOwedCents !== 0) throw new CashError('TIPS_OWED');
  if (projection.cashBalanceCents !== command.expectedBalanceCents) throw new CashError('CONFLICT');
  let bank = ZERO,
    captured = ZERO,
    handed = ZERO,
    returned = ZERO,
    tipsEarned = ZERO,
    tipsPaid = ZERO;
  for (const entry of entries) {
    const m = entry.movement;
    switch (m.type) {
      case 'BANK_ISSUED':
        bank = add(bank, cents(m.amountCents));
        break;
      case 'CASH_CAPTURED':
        captured = add(captured, cents(m.amountCents));
        break;
      case 'CASH_HANDED_IN':
        handed = add(handed, cents(m.amountCents));
        break;
      case 'CASH_RETURNED':
        returned = add(returned, cents(m.amountCents));
        break;
      case 'CARD_TIP_EARNED':
        tipsEarned = add(tipsEarned, cents(m.amountCents));
        break;
      case 'CARD_TIP_PAID':
        for (const a of m.allocations) tipsPaid = add(tipsPaid, cents(a.amountCents));
        break;
      case 'CASH_TIPS_DECLARED':
        break;
      default:
        throw new Error('Settlement history contains an unsupported correction');
    }
  }
  const variance = subtract(ZERO, projection.cashBalanceCents);
  const summary = CashSettlementSchema.parse({
    id: commandId,
    shiftId: command.shiftId,
    driverId,
    approvedBy: actor.employeeId,
    settledAt: now.toISOString(),
    bankIssuedCents: bank,
    cashCapturedCents: captured,
    // Q-89: said only when there was any, so other settlements are stored as before.
    ...(returned === ZERO ? {} : { cashReturnedCents: returned }),
    cashHandedInCents: handed,
    cardTipsEarnedCents: tipsEarned,
    cardTipsPaidCents: tipsPaid,
    declaredCashTipsCents: projection.declaredCashTipsCents,
    varianceCents: variance,
    varianceReason: variance === 0 ? null : command.varianceReason,
    receiptsReceived: command.receiptsReceived,
    allCashReceived: command.allCashReceived,
  });
  let journalId: string | null = null,
    movement: CashMovement | undefined;
  if (variance !== 0) {
    if (!command.varianceReason) throw new CashError('CONFLICT');
    movement = { type: 'VARIANCE_ACCEPTED', deltaCents: variance, reason: command.varianceReason };
    journalId = (
      await ledger.postInTransaction(
        trx,
        locationId,
        {
          sourceType: 'CASH_VARIANCE',
          sourceId: commandId,
          reason: command.varianceReason,
          postings: [
            { account: { kind: 'DRIVER_CASH', shiftId: command.shiftId }, deltaCents: variance },
            { account: { kind: 'CASH_VARIANCE' }, deltaCents: subtract(ZERO, variance) },
          ],
        },
        { actor, key: `cash:${commandId}` },
      )
    ).transactionId;
  }
  await trx
    .insertInto('driver_settlements')
    .values({
      id: commandId,
      location_id: locationId,
      shift_id: command.shiftId,
      command_id: commandId,
      journal_id: journalId,
      summary: JSON.stringify(summary),
      settled_at: now,
    })
    .execute();
  return { movement, journalId, settlementId: commandId };
}
