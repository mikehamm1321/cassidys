import { cents, centsFromBigInt } from '../money/index';

/**
 * M6-T12d: tips by employee for one business day. Pure aggregation of facts the hub has
 * already selected for the day (same business date, window and as-of instant as the daily
 * close); it never decides who earned a tip and never records one.
 */

/** A payment recorded this day that carries a card tip. */
export interface TipCapture {
  tipCents: number;
  /** The driver a successful delivery gave the tip to (as of the report), or null if none yet. */
  employeeId: string | null;
}
/** A cash tip a driver declared on this day (kept by the driver). */
export interface CashTipDeclaration {
  employeeId: string;
  amountCents: number;
}
/** Card tips paid out in cash on this day. */
export interface CardTipPayout {
  employeeId: string;
  amountCents: number;
}
/** Every card tip given to an employee and paid to them, up to the report's as-of instant. */
export interface CardTipBalance {
  employeeId: string;
  earnedCents: number;
  paidCents: number;
}
export interface TipsDayInput {
  employees: readonly { id: string; displayName: string }[];
  captures: readonly TipCapture[];
  declarations: readonly CashTipDeclaration[];
  payouts: readonly CardTipPayout[];
  balances: readonly CardTipBalance[];
  /** What the daily close shows for the same day: every tender's tips, and card tips paid out. */
  close: { tipCents: number; cardTipsPaidCents: number };
  /** Driver tips payable in the ledger as of the report (positive: the shop owes it). */
  ledgerOwedCents: number;
}
export interface TipsFigures {
  cashTipsDeclaredCents: number;
  cardTipsCents: number;
  tipsCents: number;
  cardTipsPaidCents: number;
  cardTipsOwedCents: number;
}
export interface TipsEmployeeFigures extends TipsFigures {
  employeeId: string;
  displayName: string;
}
export interface TipsDay {
  employees: TipsEmployeeFigures[];
  unassignedCardTipsCents: number;
  totals: TipsFigures;
}

export type TipsDisagreement =
  'CARD_TIPS' | 'CARD_TIPS_PAID' | 'CARD_TIPS_OWED' | 'OVERPAID' | 'NEGATIVE' | 'UNKNOWN_EMPLOYEE';

/** The tips cannot be shown without giving a second answer to the daily close or the ledger. */
export class TipsDisagreeError extends Error {
  constructor(readonly kind: TipsDisagreement) {
    super(
      {
        CARD_TIPS: 'Card tips disagree with the daily close',
        CARD_TIPS_PAID: 'Card tips paid out disagree with the daily close',
        CARD_TIPS_OWED: 'Card tips owed disagree with the ledger',
        OVERPAID: 'An employee was paid more card tips than they earned',
        NEGATIVE: 'A recorded tip is negative',
        UNKNOWN_EMPLOYEE: 'A tip belongs to an employee who is not on file',
      }[kind],
    );
  }
}

const total = (values: readonly number[]) =>
  centsFromBigInt(values.reduce((s, v) => s + BigInt(cents(v)), 0n));
const nonNegative = (value: number) => {
  if (cents(value) < 0) throw new TipsDisagreeError('NEGATIVE');
  return value;
};

export function tipsByEmployee(input: TipsDayInput): TipsDay {
  const names = new Map(input.employees.map((e) => [e.id, e.displayName]));
  const rows = new Map<
    string,
    { cash: bigint; card: bigint; paid: bigint; earned: bigint; earnedPaid: bigint }
  >();
  const row = (id: string) => {
    if (!names.has(id)) throw new TipsDisagreeError('UNKNOWN_EMPLOYEE');
    let r = rows.get(id);
    if (!r) {
      r = { cash: 0n, card: 0n, paid: 0n, earned: 0n, earnedPaid: 0n };
      rows.set(id, r);
    }
    return r;
  };
  let unassigned = 0n;
  for (const c of input.captures) {
    const tip = BigInt(nonNegative(c.tipCents));
    if (c.employeeId === null) unassigned += tip;
    else row(c.employeeId).card += tip;
  }
  for (const d of input.declarations) row(d.employeeId).cash += BigInt(nonNegative(d.amountCents));
  for (const p of input.payouts) row(p.employeeId).paid += BigInt(nonNegative(p.amountCents));
  for (const b of input.balances) {
    const r = row(b.employeeId);
    r.earned += BigInt(nonNegative(b.earnedCents));
    r.earnedPaid += BigInt(nonNegative(b.paidCents));
  }
  const employees: TipsEmployeeFigures[] = [];
  for (const [employeeId, r] of rows) {
    const owed = r.earned - r.earnedPaid;
    if (owed < 0n) throw new TipsDisagreeError('OVERPAID');
    const figures: TipsFigures = {
      cashTipsDeclaredCents: centsFromBigInt(r.cash),
      cardTipsCents: centsFromBigInt(r.card),
      tipsCents: centsFromBigInt(r.cash + r.card),
      cardTipsPaidCents: centsFromBigInt(r.paid),
      cardTipsOwedCents: centsFromBigInt(owed),
    };
    // Someone whose card tips were all paid on an earlier day has nothing to show today.
    if (Object.values(figures).every((v) => v === 0)) continue;
    employees.push({ employeeId, displayName: names.get(employeeId) ?? '', ...figures });
  }
  employees.sort(
    (a, b) =>
      a.displayName.localeCompare(b.displayName, 'en-US') ||
      (a.employeeId < b.employeeId ? -1 : a.employeeId > b.employeeId ? 1 : 0),
  );
  const field = (key: keyof TipsFigures) => total(employees.map((e) => e[key]));
  const totals: TipsFigures = {
    cashTipsDeclaredCents: field('cashTipsDeclaredCents'),
    cardTipsCents: field('cardTipsCents'),
    tipsCents: field('tipsCents'),
    cardTipsPaidCents: field('cardTipsPaidCents'),
    cardTipsOwedCents: field('cardTipsOwedCents'),
  };
  const unassignedCardTipsCents = centsFromBigInt(unassigned);
  // Where this report and the daily close count the same money they must say the same thing.
  if (total([totals.cardTipsCents, unassignedCardTipsCents]) !== cents(input.close.tipCents))
    throw new TipsDisagreeError('CARD_TIPS');
  if (totals.cardTipsPaidCents !== cents(input.close.cardTipsPaidCents))
    throw new TipsDisagreeError('CARD_TIPS_PAID');
  if (totals.cardTipsOwedCents !== cents(input.ledgerOwedCents))
    throw new TipsDisagreeError('CARD_TIPS_OWED');
  return { employees, unassignedCardTipsCents, totals };
}
