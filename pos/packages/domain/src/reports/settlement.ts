import {
  SettlementReconciliationSchema,
  type DepositCheck,
  type PosCredit,
  type SettlementBatch,
  type SettlementDifference,
  type SettlementReconciliation,
  type SettlementTotals,
} from '@cassidys/contracts';
import { cents, centsFromBigInt } from '../money/index';

/** A batch with the business day it was entered for. */
export interface DatedSettlementBatch {
  businessDate: string;
  batch: SettlementBatch;
}

export interface SettlementDayInput {
  businessDate: string;
  /** What the POS recorded as Credit that day (the hub reads it from the daily-close records). */
  pos: PosCredit;
  /** The day's current entry; null when nothing was entered. */
  batches: readonly SettlementBatch[] | null;
  /**
   * Current batches of OTHER business days that carry one of this day's deposit references,
   * so a deposit paying two days is checked against both. Same-day rows here are ignored.
   */
  otherDayBatches?: readonly DatedSettlementBatch[];
}

const total = (values: readonly number[]) =>
  centsFromBigInt(values.reduce((s, v) => s + BigInt(cents(v)), 0n));

function totals(batches: readonly SettlementBatch[]): SettlementTotals {
  const salesCents = total(batches.map((b) => b.salesCents)),
    refundsCents = total(batches.map((b) => b.refundsCents));
  return {
    salesCount: total(batches.map((b) => b.salesCount)),
    salesCents,
    refundsCount: total(batches.map((b) => b.refundsCount)),
    refundsCents,
    netCents: total([salesCents, 0 - refundsCents]),
  };
}

function depositCheck(reference: string, members: readonly DatedSettlementBatch[]): DepositCheck {
  const businessDates = [...new Set(members.map((m) => m.businessDate))].sort();
  const shapes = new Set(
    members.map((m) => `${m.batch.deposit?.date ?? ''}|${String(m.batch.deposit?.amountCents)}`),
  );
  const first = members[0]?.batch.deposit;
  if (shapes.size !== 1 || !first)
    return {
      reference,
      date: null,
      amountCents: null,
      businessDates,
      status: 'CONFLICT',
      expectedCents: null,
      differenceCents: null,
    };
  const base = { reference, date: first.date, amountCents: first.amountCents, businessDates };
  // Never assume a fee rate: without every fee the deposit cannot be checked.
  if (members.some((m) => m.batch.feesCents === null))
    return { ...base, status: 'FEES_NOT_ENTERED', expectedCents: null, differenceCents: null };
  const expectedCents = total(
    members.flatMap((m) => [m.batch.salesCents, -m.batch.refundsCents, -(m.batch.feesCents ?? 0)]),
  );
  const differenceCents = total([first.amountCents, 0 - expectedCents]);
  return {
    ...base,
    status: differenceCents === 0 ? 'MATCHED' : 'DIFFERS',
    expectedCents,
    differenceCents,
  };
}

/**
 * M6-T13: compare what the POS recorded as Credit on one business day with the processor's
 * batch totals a manager entered. Pure: no clock, no database, integer cents only. Day totals
 * are compared, never single card transactions (the POS has no card data to match on).
 * Every disagreement is listed; MATCHED only when there is none.
 */
export function reconcileSettlementDay(input: SettlementDayInput): SettlementReconciliation {
  const { pos } = input;
  const posActive = [pos.salesCount, pos.salesCents, pos.refundsCount, pos.refundsCents].some(
    (v) => v !== 0,
  );
  if (input.batches === null)
    return SettlementReconciliationSchema.parse({
      status: posActive ? 'NO_BATCH' : 'NO_ACTIVITY',
      batchTotals: null,
      fees: null,
      differences: posActive ? [{ kind: 'POS_WITHOUT_BATCH' }] : [],
      deposits: [],
      batchesWithoutDeposit: 0,
    });
  const batches = input.batches,
    sum = totals(batches);
  const batchActive = [sum.salesCount, sum.salesCents, sum.refundsCount, sum.refundsCents].some(
    (v) => v !== 0,
  );
  const differences: SettlementDifference[] = [];
  if (!posActive && batchActive) differences.push({ kind: 'BATCH_WITHOUT_POS' });
  else {
    const compare = (
      kind: 'SALES_COUNT' | 'SALES_CENTS' | 'REFUNDS_COUNT' | 'REFUNDS_CENTS',
      posValue: number,
      batchValue: number,
    ) => {
      if (posValue !== batchValue)
        differences.push({
          kind,
          pos: posValue,
          batch: batchValue,
          difference: total([batchValue, -posValue]),
        });
    };
    compare('SALES_COUNT', pos.salesCount, sum.salesCount);
    compare('SALES_CENTS', pos.salesCents, sum.salesCents);
    compare('REFUNDS_COUNT', pos.refundsCount, sum.refundsCount);
    compare('REFUNDS_CENTS', pos.refundsCents, sum.refundsCents);
  }
  const entered = batches.filter((b) => b.feesCents !== null);
  const fees = {
    status:
      entered.length === batches.length
        ? ('ENTERED' as const)
        : entered.length === 0
          ? ('NOT_ENTERED' as const)
          : ('PARTLY_ENTERED' as const),
    enteredCents: total(entered.map((b) => b.feesCents ?? 0)),
  };
  const own: DatedSettlementBatch[] = batches.map((batch) => ({
    businessDate: input.businessDate,
    batch,
  }));
  const others = (input.otherDayBatches ?? []).filter((m) => m.businessDate !== input.businessDate);
  const references = [
    ...new Set(batches.flatMap((b) => (b.deposit === null ? [] : [b.deposit.reference]))),
  ].sort();
  const deposits = references.map((reference) =>
    depositCheck(
      reference,
      [...own, ...others].filter((m) => m.batch.deposit?.reference === reference),
    ),
  );
  for (const d of deposits) {
    if (d.status === 'CONFLICT')
      differences.push({ kind: 'DEPOSIT_CONFLICT', reference: d.reference });
    if (d.status === 'DIFFERS')
      differences.push({
        kind: 'DEPOSIT_DIFFERS',
        reference: d.reference,
        expectedCents: d.expectedCents ?? 0,
        depositCents: d.amountCents ?? 0,
        difference: d.differenceCents ?? 0,
      });
  }
  return SettlementReconciliationSchema.parse({
    status: differences.length === 0 ? 'MATCHED' : 'DIFFERENCES',
    batchTotals: sum,
    fees,
    differences,
    deposits,
    batchesWithoutDeposit: batches.filter((b) => b.deposit === null).length,
  });
}

export * from './settlement-source';
