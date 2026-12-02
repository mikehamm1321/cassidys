import type { OrderTenders } from '@cassidys/contracts';
import { money } from './menuView';

/**
 * Note 5 (owner, 2026-11-25): a cancel before the food left takes the counter Cash and Credit
 * records off the order by itself (the hub's undo). What it took back is what stood on the
 * order before the cancel and is undone after it: read from the hub's two payment lists,
 * never worked out from a total.
 */
export function returnedOnCancel(
  before: OrderTenders,
  after: OrderTenders,
): { cashCents: number; creditCents: number } {
  const undoneAfter = new Set(after.payments.filter((p) => p.undone).map((p) => p.paymentId));
  let cashCents = 0;
  let creditCents = 0;
  for (const p of before.payments) {
    if (p.undone || !undoneAfter.has(p.paymentId)) continue;
    if (p.tender === 'CASH') cashCents += p.amountCents;
    else if (p.tender === 'CREDIT') creditCents += p.amountCents;
  }
  return { cashCents, creditCents };
}

/**
 * The one notice after such a cancel: what to hand back, each kind on its own line. Null when
 * nothing was taken back. Wording from the lead's design for note 5.
 */
export function cancelNotice(
  label: string,
  returned: { cashCents: number; creditCents: number },
): { title: string; lines: string[] } | null {
  const lines = [
    ...(returned.cashCents > 0 ? [`Give back ${money(returned.cashCents)} cash.`] : []),
    ...(returned.creditCents > 0
      ? [`Refund ${money(returned.creditCents)} on the card terminal.`]
      : []),
  ];
  return lines.length === 0 ? null : { title: `Order ${label} cancelled.`, lines };
}
