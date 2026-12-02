import { z } from 'zod';
import type { ChannelSchema } from './menu';
import { TenderUndoReasonSchema } from './tender';
import { ReportComparisonSchema } from './report-summary';

/**
 * Wave 10: the operations report (GET /v1/reports/operations?from&to, REPORTS_VIEW): who
 * sold what, and where money leaks (cancellations, refunds, undone payments, discounts,
 * No sale drawer opens), by employee. For managers only: it names staff. It carries no
 * customer names, no order notes and no reason typed by staff; a reason that is not one of
 * the fixed buttons below is counted under "Other".
 *
 * Two day rules, the same as the reports they must agree with:
 * - ORDER figures (orders taken, net sales, average ticket, discounts, cancellations) follow
 *   the order's business date, as the sales report does: an order belongs to the day it was
 *   sent (when it took its number). Counted orders are those not DRAFT and not CANCELLED;
 *   net = gross minus discounts, before tax and fees.
 * - MONEY figures (payments, tips, undone payments, corrections, refunds) follow the day
 *   they were recorded (their journal's business date), as the daily close does. So for a
 *   single day, the tender mix here equals the daily close of that day.
 * - No sale drawer opens follow the time they were pressed, inside the business days'
 *   window (from the cutoff on `from` to the cutoff after `to`), as the daily close counts.
 *
 * Money is integer cents; shares are basis points (2500 = 25%).
 */

/** The cancel buttons staff see on the POS (apps/pos OrderEntryScreen). Any other text: Other. */
export const CANCEL_REASON_LABELS = [
  'Customer changed their mind',
  'Entered by mistake',
  'Duplicate order',
  'Kitchen cannot make it',
] as const;

/** The refund buttons on the POS payment sheet (apps/pos RecordRefund). Any other text: Other. */
export const RECORDED_REFUND_REASON_LABELS = ['Wrong or missing item', 'Quality', 'Late'] as const;

/** Card refund reasons as the POS refund sheet labels them (apps/pos RefundSheet). */
export const CARD_REFUND_REASON_LABELS = {
  CUSTOMER_COMPLAINT: 'Customer complaint',
  WRONG_ORDER: 'Wrong order',
  ORDER_CANCELLED: 'Order cancelled',
  CHARGED_TWICE: 'Charged twice',
  OTHER: 'Other',
} as const;

/** Undo reasons as the POS payment sheet labels them (apps/pos PaymentRecordSheet). */
export const UNDO_REASON_LABELS = {
  WRONG_BUTTON: 'Wrong button',
  NOT_PAID: 'Not paid yet',
  MONEY_RETURNED: 'Money given back',
} as const;

/** The label for any reason that is not a fixed button (free text is never shown). */
export const OTHER_REASON_LABEL = 'Other';

/** Orders with no cashier are shown under their channel, never under a made-up person. */
export const CHANNEL_ROW_NAMES = {
  WEB: 'Website',
  AI_PHONE: 'Phone assistant',
  MARKETPLACE: 'Marketplace',
} as const;

/** A staff order (counter or phone) whose employee was not recorded. */
export const UNRECORDED_ROW_NAME = 'Not recorded';

const Cents = z.number().int();
const Count = z.number().int().min(0);
const Bps = z.number().int();

/**
 * One row per employee who took orders or handled money in the range, plus one row per
 * channel that has no cashier (Website, Phone assistant). Someone with only losses (a
 * cancellation, an undo, a refund, a No sale) still has a row.
 *
 * Who is counted for what:
 * - orders taken: the employee who sent the order (its first OrderSubmitted event), or the
 *   one who started it when that is missing; web, phone-assistant and marketplace orders go
 *   to their channel row whoever sent them.
 * - manual discounts: the employee who applied the order's current manual discount (the
 *   last AdjustmentApplied MANUAL event), else the one who started the order.
 * - cancelled: the employee who cancelled a sent order; cents are the order's total.
 * - undone payments, refunds: the employee who recorded them.
 * - No sale: the employee who pressed it.
 * A loss with no employee recorded goes to the order's channel row, or "Not recorded".
 */
export const OperationsEmployeeRowSchema = z
  .object({
    /** The employee's id, the channel (WEB, AI_PHONE, MARKETPLACE) or UNRECORDED. */
    id: z.string(),
    kind: z.enum(['EMPLOYEE', 'CHANNEL', 'UNRECORDED']),
    /** The employee's display name, or the channel's name ("Website"). */
    name: z.string(),
    orders: Count,
    netCents: Cents,
    /** Net sales per order taken, rounded half up; zero with no orders. */
    averageCents: Cents,
    discountCount: Count,
    discountCents: Cents,
    cancelledCount: Count,
    cancelledCents: Cents,
    undoneCount: Count,
    undoneCents: Cents,
    refundCount: Count,
    refundCents: Cents,
    noSaleCount: Count,
    /**
     * Wave R1 (Q-128): net sales of the orders this row took minus the refunds this row
     * recorded (each on the day it was given). For the totals: the sales report's net after
     * refunds. The hub always sends it; optional so a client made before it still reads.
     */
    netAfterRefundsCents: Cents.optional(),
  })
  .strict();
export type OperationsEmployeeRow = z.infer<typeof OperationsEmployeeRowSchema>;

/** The sum of every row: orders and net sales equal the sales report's totals. */
export const OperationsEmployeeTotalsSchema = OperationsEmployeeRowSchema.omit({
  id: true,
  kind: true,
  name: true,
});
export type OperationsEmployeeTotals = z.infer<typeof OperationsEmployeeTotalsSchema>;

const ReasonRowSchema = z.object({ label: z.string(), count: Count, cents: Cents }).strict();

/**
 * Sent orders cancelled, by their order's business date. A draft thrown away before it was
 * sent is not counted (it never took a number). `sentOrders` is every order sent on these
 * dates, cancelled or not; `shareBps` is cancelled / sent.
 */
export const OperationsCancellationsSchema = z
  .object({
    count: Count,
    /** The cancelled orders' totals (with tax and fees), as the daily close counts voids. */
    cents: Cents,
    sentOrders: Count,
    shareBps: Bps,
    /** Biggest first; the fixed reasons as staff saw them, anything typed as "Other". */
    byReason: z.array(ReasonRowSchema),
  })
  .strict();

/** Payments undone, by the day the undo was recorded. Cents are the payment taken back. */
export const OperationsUndoneSchema = z
  .object({
    count: Count,
    cents: Cents,
    byReason: z.array(
      z
        .object({ reason: TenderUndoReasonSchema, label: z.string(), count: Count, cents: Cents })
        .strict(),
    ),
  })
  .strict();

/**
 * How a payment was made, as the daily close groups it. ONLINE has no source yet (no
 * hosted online tender exists, Q-57); CUSTOMER_CREDIT is credit on a customer's file spent on
 * an order (ADR-0019: no money came in, never a card); CARD_READER is the hub's own card
 * reader. Payments on test cards are not money and are left out.
 */
export const OperationsTenderSchema = z.enum([
  'CASH',
  'CREDIT',
  'ONLINE',
  'CUSTOMER_CREDIT',
  'CARD_READER',
]);
export type OperationsTender = z.infer<typeof OperationsTenderSchema>;

/**
 * Money given back, by the day it was recorded: refunds recorded after an order was
 * completed and card refunds the card company confirmed. An undo with "Money given back"
 * is an undone payment, not a refund (it is counted under `undone`).
 */
export const OperationsRefundsSchema = z
  .object({
    count: Count,
    cents: Cents,
    byReason: z.array(ReasonRowSchema),
    byTender: z.array(
      z.object({ tender: OperationsTenderSchema, count: Count, cents: Cents }).strict(),
    ),
  })
  .strict();

/**
 * The payments recorded on these days, by tender, as the daily close counts them:
 * - count: payments recorded with that tender (undos and refunds are not payments);
 * - cents: what the tender holds once undos, tender corrections and refunds recorded on
 *   these days are taken into account, tips apart (for one day: the close's net for that
 *   tender less its tips);
 * - shareBps: cents against the sum of every tender's cents (zero when that is not positive).
 * CASH and CREDIT are always listed; ONLINE, CUSTOMER_CREDIT and CARD_READER only when they
 * have money or a payment, in that order. CUSTOMER_CREDIT counts in `cents` (how the orders
 * were paid) though it is not the shop's takings: for one day, `cents` + `tipCents` is the
 * close's shopNetCents plus its customerCredit net.
 */
export const OperationsTendersSchema = z
  .object({
    rows: z.array(
      z
        .object({ tender: OperationsTenderSchema, count: Count, cents: Cents, shareBps: Bps })
        .strict(),
    ),
    cents: Cents,
    tipCents: Cents,
  })
  .strict();

/**
 * Discounts on the counted orders (order business dates). `totalCents` is every discount
 * (deals and combos included) and equals the sales report's discounts; `shareBps` is that
 * against gross sales.
 */
export const OperationsDiscountsSchema = z
  .object({
    manual: z.object({ count: Count, cents: Cents }).strict(),
    coupons: z.object({ count: Count, cents: Cents }).strict(),
    totalCents: Cents,
    grossCents: Cents,
    shareBps: Bps,
  })
  .strict();

export const OperationsReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    /** Sorted by net sales, biggest first. */
    employees: z.array(OperationsEmployeeRowSchema),
    employeeTotals: OperationsEmployeeTotalsSchema,
    cancellations: OperationsCancellationsSchema,
    undone: OperationsUndoneSchema,
    refunds: OperationsRefundsSchema,
    tenders: OperationsTendersSchema,
    discounts: OperationsDiscountsSchema,
    noSaleCount: Count,
    /** Wave 16 (w53): the headline figures against the days before. */
    comparison: ReportComparisonSchema.optional(),
  })
  .strict();
export type OperationsReport = z.infer<typeof OperationsReportSchema>;

/** Channels whose orders have no cashier (they get a channel row). */
export function isSelfServiceChannel(
  channel: z.infer<typeof ChannelSchema>,
): channel is keyof typeof CHANNEL_ROW_NAMES {
  return channel in CHANNEL_ROW_NAMES;
}
