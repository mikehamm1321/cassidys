import { z } from 'zod';
import { PermissionSchema, type Permission } from './staff';

/**
 * RPT-R4 (reporting audit 2026-11-29, G6): the Exceptions report
 * (GET /v1/reports/exceptions?from&to, REPORTS_VIEW). Events a manager may want to look at,
 * with each employee's rate per 100 orders against the shop's usual rate. Every row is
 * **to review**: an event the hub recorded, never a finding about a person. Managers only:
 * it names staff. It carries no customer data, no order notes and no text typed by staff;
 * a reason that is not one of the POS's fixed buttons reads "Other".
 *
 * Only what the hub records is listed; nothing is inferred. See
 * docs/specifications/EXCEPTIONS_REPORT.md for what each kind reads and which day it
 * belongs to.
 */

/** The kinds, in the order the report lists them. */
export const ExceptionKindSchema = z.enum([
  /** A revision after the kitchen got the order (first OrderFired) took lines off or lowered a quantity. */
  'CHANGED_AFTER_KITCHEN',
  /** A coupon or manual discount added or raised after a payment was recorded on the order. */
  'DISCOUNT_AFTER_PAYMENT',
  /** A recorded payment undone (OrderPaymentReversed). */
  'PAYMENT_UNDONE',
  /** A payment moved from Cash to Credit or back (OrderTenderCorrected). */
  'TENDER_CORRECTED',
  /** A manager cancelled an order after the food left or the sale was done (Q-81). */
  'CANCELLED_AFTER_SALE',
  /** Money given back: a refund recorded on a counter payment, or a confirmed card refund. */
  'REFUND',
  /** The drawer opened with no sale. */
  'NO_SALE',
  /** A manager's approval (a second PIN) spent on an action. */
  'MANAGER_OVERRIDE',
]);
export type ExceptionKind = z.infer<typeof ExceptionKindSchema>;

/** What a screen or CSV calls each kind. */
export const EXCEPTION_KIND_LABELS: Record<ExceptionKind, string> = {
  CHANGED_AFTER_KITCHEN: 'Changed after the kitchen got it',
  DISCOUNT_AFTER_PAYMENT: 'Discount after payment',
  PAYMENT_UNDONE: 'Payment undone',
  TENDER_CORRECTED: 'Tender corrected',
  CANCELLED_AFTER_SALE: 'Cancelled after the sale',
  REFUND: 'Refund',
  NO_SALE: 'No Sale',
  MANAGER_OVERRIDE: 'Manager approval used',
};

/** The words above the report: these are events to look at, not findings. */
export const EXCEPTIONS_REVIEW_NOTE =
  'To review: events the POS recorded that a manager may want to look at. A high rate is a reason to ask, not a finding.';

/** The most rows one report lists; the summary still counts every event. */
export const EXCEPTIONS_ROW_LIMIT = 500;
/** Employees with fewer orders than this in the range do not count toward the shop's median. */
export const EXCEPTIONS_MEDIAN_MIN_ORDERS = 20;
/** "Above usual" needs at least this many events of the kind... */
export const EXCEPTIONS_FLAG_MIN_EVENTS = 3;
/** ...and a rate at least this many times the shop's median. */
export const EXCEPTIONS_FLAG_MEDIAN_MULTIPLE = 2;

/** Words for the approvals the POS asks for (apps/pos OverrideSheet); any other: "Other approval". */
export const OVERRIDE_ACTION_LABELS: Partial<Record<Permission, string>> = {
  ORDER_VOID_SENT: 'Remove an item the kitchen had',
  ORDER_EDIT_SENT: 'Change an order the kitchen had',
  ORDER_CANCEL: 'Cancel a sent order',
  DISCOUNT_OVER_LIMIT: 'Discount over the limit',
  PRICE_OVERRIDE: 'Price override',
  REFUND: 'Refund',
  NO_SALE: 'Open the register',
  MENU_PUBLISH: 'Sold out or back in stock',
  CUSTOMER_CREDIT: 'Customer credit',
};
export const OTHER_OVERRIDE_ACTION_LABEL = 'Other approval';

const Cents = z.number().int();
const Count = z.number().int().min(0);
/** Events per 100 orders, in hundredths (750 = 7.50 per 100 orders), rounded half up. */
const RateHundredths = z.number().int().min(0);

/**
 * Who a row belongs to, as the operations report attributes it: the employee the hub recorded
 * for the event; with none, the order's channel row ("Website", "Phone assistant",
 * "Marketplace") or "Not recorded". A channel row is never a person.
 */
export const ExceptionPersonSchema = z
  .object({
    /** The employee's id, the channel (WEB, AI_PHONE, MARKETPLACE) or UNRECORDED. */
    id: z.string(),
    kind: z.enum(['EMPLOYEE', 'CHANNEL', 'UNRECORDED']),
    name: z.string(),
  })
  .strict();
export type ExceptionPerson = z.infer<typeof ExceptionPersonSchema>;

export const ExceptionRowSchema = z
  .object({
    kind: ExceptionKindSchema,
    /** When the hub recorded it. */
    at: z.iso.datetime({ offset: true }),
    /** The business day it is counted on (see the spec: order day or money day). */
    businessDate: z.iso.date(),
    orderId: z.uuid().nullable(),
    /** The order's number on its day; null when the event has no order or it had none. */
    orderNumber: z.number().int().min(1).nullable(),
    employee: ExceptionPersonSchema,
    /**
     * Cents, where the kind has an amount: the net (before tax and fees) the change took off
     * (negative when the same change added more than it removed), the discount added, the
     * payment undone, the payment moved, the cancelled order's total, the refund. Null for
     * No Sale and approvals.
     */
    amountCents: Cents.nullable(),
    /** The fixed reason staff chose, "Other" for anything typed, null where none is recorded. */
    reason: z.string().nullable(),
    /** A fixed word from the hub (e.g. "Cash to Credit", "Line removed"); never typed text. */
    detail: z.string().nullable(),
    /** MANAGER_OVERRIDE only: the action the approval was for. */
    action: PermissionSchema.nullable(),
    /** The manager whose approval the hub recorded with the event, when it records one. */
    approvedBy: z.string().nullable(),
  })
  .strict();
export type ExceptionRow = z.infer<typeof ExceptionRowSchema>;

export const ExceptionRateSchema = z
  .object({
    kind: ExceptionKindSchema,
    count: Count,
    /** Per 100 orders the row took; null when it took none. */
    ratePer100Hundredths: RateHundredths.nullable(),
    /**
     * Employees only: at least EXCEPTIONS_FLAG_MIN_EVENTS events and a rate at least twice the
     * shop's median for the kind. Never set when there is no median.
     */
    aboveUsual: z.boolean(),
  })
  .strict();
export type ExceptionRate = z.infer<typeof ExceptionRateSchema>;

/** One row per employee (or channel) who took orders or has an event in the range. */
export const ExceptionEmployeeSchema = ExceptionPersonSchema.extend({
  /** Orders taken, as the sales and operations reports count and attribute them. */
  orders: Count,
  /** Every kind, in the kinds' order. */
  kinds: z.array(ExceptionRateSchema),
}).strict();
export type ExceptionEmployee = z.infer<typeof ExceptionEmployeeSchema>;

export const ExceptionMedianSchema = z
  .object({
    kind: ExceptionKindSchema,
    /** Employees with at least EXCEPTIONS_MEDIAN_MIN_ORDERS orders (channel rows never). */
    employeesCompared: Count,
    /** Their median rate (the mean of the middle two for an even number); null with none. */
    medianPer100Hundredths: RateHundredths.nullable(),
  })
  .strict();
export type ExceptionMedian = z.infer<typeof ExceptionMedianSchema>;

export const ExceptionTotalSchema = z
  .object({ kind: ExceptionKindSchema, count: Count, amountCents: Cents })
  .strict();

export const ExceptionsReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    /** Always "TO_REVIEW": a screen shows EXCEPTIONS_REVIEW_NOTE with it. */
    label: z.literal('TO_REVIEW'),
    /** By kind (the kinds' order), then time; at most EXCEPTIONS_ROW_LIMIT. */
    rows: z.array(ExceptionRowSchema).max(EXCEPTIONS_ROW_LIMIT),
    /** More events than the rows listed; `totals` and `employees` still count them all. */
    truncated: z.boolean(),
    totalRows: Count,
    /** Every kind, in order: events and their amounts (0 for kinds without one). */
    totals: z.array(ExceptionTotalSchema),
    /** Employees by name, then channel rows, then "Not recorded". */
    employees: z.array(ExceptionEmployeeSchema),
    medians: z.array(ExceptionMedianSchema),
    medianMinOrders: Count,
  })
  .strict();
export type ExceptionsReport = z.infer<typeof ExceptionsReportSchema>;

export function overrideActionLabel(permission: Permission): string {
  return OVERRIDE_ACTION_LABELS[permission] ?? OTHER_OVERRIDE_ACTION_LABEL;
}
