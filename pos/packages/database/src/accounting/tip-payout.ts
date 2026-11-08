import type { CashCommand, CashMovement } from '@cassidys/contracts';
import { add, cents, subtract, ZERO } from '@cassidys/domain';
import { projectDriverSettlement, type DriverSettlementEntry } from '@cassidys/payments';
import { sql, type Transaction } from 'kysely';
import type { Database } from '../schema';
import type { LedgerStore } from './ledger';
import { CashError } from './cash-errors';

/** Internal manager-confirmed cash payout; caller owns location/shift lock and receipt. */
export async function payDriverCardTips(
  trx: Transaction<Database>,
  ledger: LedgerStore,
  locationId: string,
  command: Extract<CashCommand, { type: 'PAY_CARD_TIPS' }>,
  commandId: string,
  driverId: string,
  actor: { employeeId: string; deviceId: string },
  entries: DriverSettlementEntry[],
) {
  const projection = projectDriverSettlement(
    { locationId, shiftId: command.shiftId, driverId },
    entries,
  );
  let total = ZERO;
  for (const allocation of command.allocations) {
    const earned = projection.unpaidCardTips.find((t) => t.tipEntryId === allocation.tipEntryId);
    if (!earned || allocation.amountCents > earned.remainingCents)
      throw new CashError('TIP_ALLOCATION_INVALID');
    total = add(total, cents(allocation.amountCents));
  }
  const drawer = await trx
    .selectFrom('cash_drawers')
    .select('id')
    .where('location_id', '=', locationId)
    .where('id', '=', command.drawerId)
    .where('active', '=', true)
    .executeTakeFirst();
  if (!drawer) throw new CashError('DRAWER_UNAVAILABLE');
  const balance = await trx
    .selectFrom('money_accounts as a')
    .leftJoin('journal_postings as p', 'p.account_id', 'a.id')
    .select(sql<string>`COALESCE(sum(p.delta_cents),0)::text`.as('balance'))
    .where('a.location_id', '=', locationId)
    .where('a.drawer_id', '=', command.drawerId)
    .executeTakeFirstOrThrow();
  if (cents(Number(balance.balance)) < total) throw new CashError('INSUFFICIENT_CASH');
  const journal = await ledger.postInTransaction(
    trx,
    locationId,
    {
      sourceType: 'CARD_TIP_PAID',
      sourceId: commandId,
      reason: 'Manager confirmed captured card tips paid in cash',
      postings: [
        { account: { kind: 'DRIVER_TIPS_PAYABLE', shiftId: command.shiftId }, deltaCents: total },
        {
          account: { kind: 'DRAWER_CASH', drawerId: command.drawerId },
          deltaCents: subtract(ZERO, total),
        },
      ],
    },
    { actor, key: `cash:${commandId}` },
  );
  const movement: CashMovement = {
    type: 'CARD_TIP_PAID',
    drawerId: command.drawerId,
    allocations: command.allocations,
  };
  return { movement, journalId: journal.transactionId };
}
