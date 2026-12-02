import { z } from 'zod';

const money = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tender = z
  .object({ receivedCents: money, refundedCents: money, netCents: money, tipCents: money })
  .strict();

export const DailyCloseQuerySchema = z.object({ date: z.iso.date().optional() }).strict();
export const DailyCloseTotalsSchema = z
  .object({
    sales: z
      .object({
        orders: count,
        grossCents: money,
        discountCents: money,
        netCents: money,
        taxCents: money,
        feeCents: money,
        totalCents: money,
        /** Net sales per counted order, half-up, before tax and fees. */
        averageCents: money,
        voidedOrders: count,
        voidedCents: money,
        byType: z.array(z.object({ type: z.string(), orders: count }).strict()),
      })
      .strict(),
    tenders: z
      .object({
        cash: tender,
        credit: tender,
        online: tender,
        /** A reader or unknown card classification; never silently called Online. */
        otherCard: tender,
        /** Excluded from shopNetCents and shopRefundedCents. */
        testCard: tender,
        /**
         * ADR-0019: orders paid with the credit on a customer's file, by the payment's journal
         * date like every recorded payment. No money came in: excluded from shopNetCents and
         * shopRefundedCents, and from counter and driver cash. refundedCents is credit put back
         * on a customer's file as money given back (the return after a cancel); a wrong-button
         * undo lowers receivedCents instead, as for Cash and Credit.
         * A close saved before this line existed has no such key: it reads as zero (a fresh
         * object each parse), so a saved close stays readable.
         */
        customerCredit: tender.default(() => ({
          receivedCents: 0,
          refundedCents: 0,
          netCents: 0,
          tipCents: 0,
        })),
        shopNetCents: money,
        shopRefundedCents: money,
        counterCashCents: money,
        driverCashCents: money,
      })
      .strict(),
    /** Recorded movement, not a physical count or an assumed starting float (Q-40). */
    register: z
      .object({
        movementCents: money,
        bankIssuedCents: money,
        handedInCents: money,
        cardTipsPaidCents: money,
      })
      .strict(),
    /** Signed changes made today to orders sold on an earlier business date. */
    earlierOrderChanges: z
      .object({
        orders: count,
        netCents: money,
        taxCents: money,
        feeCents: money,
        totalCents: money,
        voidedOrders: count,
        voidedCents: money,
      })
      .strict(),
  })
  .strict();
export type DailyCloseTotals = z.infer<typeof DailyCloseTotalsSchema>;

export const DailyClosePreviewSchema = z
  .object({
    status: z.literal('PREVIEW'),
    businessDate: z.iso.date(),
    timeZone: z.string(),
    cutoff: z.string(),
    periodStart: z.iso.datetime(),
    periodEnd: z.iso.datetime(),
    asOf: z.iso.datetime(),
    generatedAt: z.iso.datetime(),
    totals: DailyCloseTotalsSchema,
    noSaleCount: count,
  })
  .strict();
export type DailyClosePreview = z.infer<typeof DailyClosePreviewSchema>;
