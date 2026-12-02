import { z } from 'zod';

/**
 * M6-T13: card settlement reconciliation. Cards are charged on the shop's own Echelon
 * terminals (ADR-0014); the POS only records "Credit". A manager enters (or imports) what the
 * processor says for a business day: each terminal batch's sales and refunds, and when known
 * the fees and the bank deposit. The hub compares that with what the POS recorded, read-only.
 *
 * No card numbers and no cardholder names, ever: every text field refuses anything that
 * looks like a card number, and nothing about a single card transaction is accepted.
 * Integer cents throughout.
 */

const uuid = z.uuid().transform((v) => v.toLowerCase());
const count = z.number().int().nonnegative().max(999_999);
const total = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const signedCount = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const signedCents = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);

/**
 * True when the text holds something shaped like a card number: 13 to 19 digits in a row
 * (single spaces or dashes allowed between them), or a masked number such as `XXXX1234`.
 * Deliberately broad: a refused batch reference costs a retype, a stored card number costs
 * the shop its PCI-free position.
 */
export function looksLikeCardNumber(text: string): boolean {
  return /(?:\d[ -]?){12,18}\d/.test(text) || /[*xX#•]{4,}[ -]?\d{4}/.test(text);
}
export const CARD_DATA_MESSAGE = 'This looks like a card number. Card numbers are never stored.';

/** A short label typed by a manager: a terminal name, batch number or deposit reference. */
const label = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._#/-]*$/, 'Use letters, digits, spaces and . _ # / -')
  .refine((v) => !looksLikeCardNumber(v), CARD_DATA_MESSAGE);
const reason = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !looksLikeCardNumber(v), CARD_DATA_MESSAGE);

export const SETTLEMENT_FORMATS = ['synthetic-batch-v1'] as const;
export const SettlementFormatSchema = z.enum(SETTLEMENT_FORMATS);
export type SettlementFormat = z.infer<typeof SettlementFormatSchema>;
export const SettlementSourceKindSchema = z.enum(['MANUAL', ...SETTLEMENT_FORMATS]);
export type SettlementSourceKind = z.infer<typeof SettlementSourceKindSchema>;

/**
 * A bank deposit as the bank statement shows it. The same reference on batches of several
 * days means one deposit paid for all of them.
 */
export const SettlementDepositSchema = z
  .object({ date: z.iso.date(), amountCents: cents, reference: label })
  .strict();
export type SettlementDeposit = z.infer<typeof SettlementDepositSchema>;

/** One terminal batch as the processor reports it. Totals only, never single transactions. */
export const SettlementBatchSchema = z
  .object({
    terminal: label,
    batchRef: label.nullable(),
    salesCount: count,
    salesCents: cents,
    refundsCount: count,
    refundsCents: cents,
    /** Null: the fees were not entered. Never assumed from a rate. */
    feesCents: cents.nullable(),
    deposit: SettlementDepositSchema.nullable(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.salesCount === 0 && b.salesCents !== 0)
      ctx.addIssue({ code: 'custom', path: ['salesCount'], message: 'Sales need a count' });
    if (b.refundsCount === 0 && b.refundsCents !== 0)
      ctx.addIssue({ code: 'custom', path: ['refundsCount'], message: 'Refunds need a count' });
  });
export type SettlementBatch = z.infer<typeof SettlementBatchSchema>;

export const SettlementBatchListSchema = z
  .array(SettlementBatchSchema)
  .min(1)
  .max(20)
  .superRefine((batches, ctx) => {
    const seen = new Set<string>();
    batches.forEach((b, i) => {
      if (b.batchRef === null) return;
      const key = `${b.terminal.toLowerCase()}\u0000${b.batchRef.toLowerCase()}`;
      if (seen.has(key))
        ctx.addIssue({
          code: 'custom',
          path: [i, 'batchRef'],
          message: 'This batch is listed twice',
        });
      seen.add(key);
    });
  });

/** `expectedRevision` 0 means nothing was entered for the day yet; a correction needs a reason. */
const entryBase = {
  expectedRevision: z.number().int().nonnegative().max(1_000_000),
  reason: reason.optional(),
};
const needsReason = (v: { expectedRevision: number; reason?: string | undefined }) =>
  v.expectedRevision === 0 || v.reason !== undefined;
const REASON_MESSAGE = 'Say why this entry is being corrected';

export const EnterSettlementRequestSchema = z
  .object({ ...entryBase, batches: SettlementBatchListSchema })
  .strict()
  .refine(needsReason, { path: ['reason'], message: REASON_MESSAGE });
export type EnterSettlementRequest = z.infer<typeof EnterSettlementRequestSchema>;

export const ImportSettlementRequestSchema = z
  .object({
    ...entryBase,
    format: SettlementFormatSchema,
    /** The file's text. Parsed strictly and never stored; only its SHA-256 is kept. */
    csv: z.string().min(1).max(65_536),
  })
  .strict()
  .refine(needsReason, { path: ['reason'], message: REASON_MESSAGE });
export type ImportSettlementRequest = z.infer<typeof ImportSettlementRequestSchema>;

export const SettlementDateParamsSchema = z.object({ date: z.iso.date() }).strict();
export const SettlementRangeQuerySchema = z
  .object({ from: z.iso.date().optional(), to: z.iso.date().optional() })
  .strict()
  .refine((q) => q.from === undefined || q.to === undefined || q.from <= q.to, {
    message: 'The first date must not be after the last',
  });
export type SettlementRangeQuery = z.infer<typeof SettlementRangeQuerySchema>;
/** Longest list one request may ask for, in business days. */
export const SETTLEMENT_RANGE_MAX_DAYS = 62;

/** What a manager entered, as entered, with who and when. Corrections add a revision. */
export const SettlementEntrySchema = z
  .object({
    id: uuid,
    businessDate: z.iso.date(),
    revision: z.number().int().positive(),
    source: SettlementSourceKindSchema,
    /** SHA-256 of the imported file; null for a manual entry. */
    fileDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    reason: z.string().nullable(),
    enteredAt: z.iso.datetime(),
    employeeId: uuid,
    employeeName: z.string().min(1),
    batches: z.array(SettlementBatchSchema).min(1),
  })
  .strict();
export type SettlementEntry = z.infer<typeof SettlementEntrySchema>;

/**
 * What the POS recorded as Credit on the business day, from the same records and business-day
 * window as the daily close. Sales are net of wrong-button undos and Cash/Credit corrections,
 * so a count can go below zero on a day that only corrects an earlier one.
 */
export const PosCreditSchema = z
  .object({
    salesCount: signedCount,
    salesCents: signedCents,
    refundsCount: signedCount,
    refundsCents: signedCents,
  })
  .strict();
export type PosCredit = z.infer<typeof PosCreditSchema>;

export const SettlementTotalsSchema = z
  .object({
    salesCount: total,
    salesCents: cents,
    refundsCount: total,
    refundsCents: cents,
    /** Sales minus refunds, before any fee. */
    netCents: signedCents,
  })
  .strict();
export type SettlementTotals = z.infer<typeof SettlementTotalsSchema>;

const figure = { pos: signedCents, batch: signedCents, difference: signedCents };
/** Each difference says exactly what disagrees. `difference` is always batch minus POS. */
export const SettlementDifferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('SALES_COUNT'), ...figure }).strict(),
  z.object({ kind: z.literal('SALES_CENTS'), ...figure }).strict(),
  z.object({ kind: z.literal('REFUNDS_COUNT'), ...figure }).strict(),
  z.object({ kind: z.literal('REFUNDS_CENTS'), ...figure }).strict(),
  /** Batches were entered with sales or refunds, but the POS recorded no Credit that day. */
  z.object({ kind: z.literal('BATCH_WITHOUT_POS') }).strict(),
  /** The POS recorded Credit, but no batch was entered for the day. */
  z.object({ kind: z.literal('POS_WITHOUT_BATCH') }).strict(),
  /** Entered batches net of entered fees do not add up to the deposit. */
  z
    .object({
      kind: z.literal('DEPOSIT_DIFFERS'),
      reference: z.string(),
      expectedCents: signedCents,
      depositCents: cents,
      difference: signedCents,
    })
    .strict(),
  /** One deposit reference was entered with different dates or amounts. */
  z.object({ kind: z.literal('DEPOSIT_CONFLICT'), reference: z.string() }).strict(),
]);
export type SettlementDifference = z.infer<typeof SettlementDifferenceSchema>;

export const DepositCheckSchema = z
  .object({
    reference: z.string(),
    /** Null when the batches disagree about the deposit (CONFLICT). */
    date: z.iso.date().nullable(),
    amountCents: cents.nullable(),
    /** Every business day whose batches this deposit pays, oldest first. */
    businessDates: z.array(z.iso.date()).min(1),
    status: z.enum(['MATCHED', 'DIFFERS', 'FEES_NOT_ENTERED', 'CONFLICT']),
    /** Batches' sales minus refunds minus entered fees; null unless every fee was entered. */
    expectedCents: signedCents.nullable(),
    differenceCents: signedCents.nullable(),
  })
  .strict();
export type DepositCheck = z.infer<typeof DepositCheckSchema>;

export const SettlementFeesSchema = z
  .object({
    status: z.enum(['ENTERED', 'NOT_ENTERED', 'PARTLY_ENTERED']),
    /** Sum of the fees that were entered. */
    enteredCents: cents,
  })
  .strict();

/**
 * MATCHED: every batch figure equals the POS and every deposit check that could run agreed.
 * DIFFERENCES: at least one explicit difference. NO_BATCH: the POS has Credit, nothing was
 * entered. NO_ACTIVITY: no Credit recorded and nothing entered.
 */
export const SettlementStatusSchema = z.enum(['MATCHED', 'DIFFERENCES', 'NO_BATCH', 'NO_ACTIVITY']);
export type SettlementStatus = z.infer<typeof SettlementStatusSchema>;

export const SettlementReconciliationSchema = z
  .object({
    status: SettlementStatusSchema,
    batchTotals: SettlementTotalsSchema.nullable(),
    fees: SettlementFeesSchema.nullable(),
    differences: z.array(SettlementDifferenceSchema),
    deposits: z.array(DepositCheckSchema),
    batchesWithoutDeposit: total,
  })
  .strict()
  .refine((r) => r.status !== 'MATCHED' || r.differences.length === 0, {
    message: 'A matched day has no differences',
  });
export type SettlementReconciliation = z.infer<typeof SettlementReconciliationSchema>;

export const SettlementDaySchema = z
  .object({
    businessDate: z.iso.date(),
    /** Whether the daily close for this day was saved. Entering settlements never changes it. */
    closed: z.boolean(),
    pos: PosCreditSchema,
    /** Online card payments (M8-T05) do not exist yet; shown on their own line, not compared. */
    online: z
      .object({
        status: z.literal('NOT_AVAILABLE'),
        receivedCents: signedCents,
        refundedCents: signedCents,
      })
      .strict(),
    reconciliation: SettlementReconciliationSchema,
    entry: SettlementEntrySchema.nullable(),
    /** Earlier revisions, newest first. Kept for the audit; never used for the comparison. */
    history: z.array(SettlementEntrySchema),
  })
  .strict();
export type SettlementDay = z.infer<typeof SettlementDaySchema>;

export const SettlementRangeSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    days: z.array(
      z
        .object({
          businessDate: z.iso.date(),
          status: SettlementStatusSchema,
          closed: z.boolean(),
          posSalesCents: signedCents,
          batchSalesCents: cents.nullable(),
          differences: total,
          revision: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
export type SettlementRange = z.infer<typeof SettlementRangeSchema>;
