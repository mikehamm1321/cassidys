import { z } from 'zod';

/**
 * M6-T10: reading the hub's audit log (who did what) in the back office. Read-only: the
 * hub writes `audit_logs` from many places and nothing here changes a row.
 *
 * Reading it needs CUSTOMER_PRIVACY (the owner and managers by default): the entries carry
 * names and old and new values, which is what that right already guards. Entries about
 * staff, PINs and roles are the owner's (STAFF_MANAGE) and are left out for everyone else.
 */

/** Business dates, like every report: at most this many days in one search. */
export const AUDIT_MAX_DAYS = 62;
/** Entries per page; "Load more" asks for the next page with the cursor. */
export const AUDIT_PAGE_SIZE = 50;

/** An action code as stored, or a prefix of one ending in `*` (e.g. `STAFF_*`). */
const ActionFilterSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}\*?$/, 'Use an action code like NO_SALE, or a prefix like STAFF_*');

/** GET /v1/audit: newest first, one page at a time. */
export const AuditLogQuerySchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    action: ActionFilterSchema.optional(),
    employeeId: z.uuid().optional(),
    targetType: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,39}$/)
      .optional(),
    targetId: z.string().min(1).max(200).optional(),
    /** From the previous page's `nextCursor`; opaque. */
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,200}$/)
      .optional(),
  })
  .strict();
export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

/** One entry in the list: never its stored details (they can hold personal data). */
export const AuditLogEntrySchema = z
  .object({
    id: z.uuid(),
    occurredAt: z.iso.datetime({ offset: true }),
    /** The action code as stored. */
    action: z.string(),
    /** Plain English for the actions the hub writes today; the code itself otherwise. */
    label: z.string(),
    employeeId: z.string().nullable(),
    /** Null when nobody signed in did it (the system, a device) or the person is unknown. */
    employeeName: z.string().nullable(),
    deviceId: z.string().nullable(),
    deviceName: z.string().nullable(),
    targetType: z.string().nullable(),
    targetId: z.string().nullable(),
    reason: z.string().nullable(),
  })
  .strict();
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export const AuditLogPageSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    entries: z.array(AuditLogEntrySchema),
    /** Null on the last page. */
    nextCursor: z.string().nullable(),
  })
  .strict();
export type AuditLogPage = z.infer<typeof AuditLogPageSchema>;

/**
 * GET /v1/audit/:id: one entry with what was stored about it. Anything that looks like a
 * PIN, key, token or hash is replaced by "[withheld]" and its path listed in `withheld`, so
 * the screen says so instead of hiding it silently. Reading an entry is not itself logged:
 * the log of reads would then need its own log.
 */
export const AuditLogDetailSchema = z
  .object({
    entry: AuditLogEntrySchema,
    details: z.record(z.string(), z.unknown()),
    requestId: z.string().nullable(),
    withheld: z.array(z.string()),
  })
  .strict();
export type AuditLogDetail = z.infer<typeof AuditLogDetailSchema>;

/**
 * Every action the hub writes today, in plain English for the owner. A test scans the code
 * for audit writes and fails when one is missing here.
 */
export const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  // Devices and sign-in
  DEVICE_REGISTERED: 'Device paired',
  PAIRING_CODE_ISSUED: 'Pairing code made',
  DEVICE_REVOKED: 'Device removed',
  DEVICE_LOCKED: 'Terminal locked after wrong PINs',
  TIME_PUNCH_CLAMPED: 'Time clock punch held at its start (the hub clock was behind)',
  PIN_REJECTED: 'Wrong PIN entered',
  // Manager approvals
  MANAGER_OVERRIDE: 'Manager approved',
  OVERRIDE_DENIED: 'Manager approval refused',
  MANAGER_OVERRIDE_USED: 'Manager approval used',
  // Staff (owner only)
  FIRST_OWNER_CREATED: 'First owner set up',
  STAFF_CREATED: 'Staff member added',
  STAFF_PIN_SET: 'PIN changed',
  STAFF_DEACTIVATED: 'Staff member deactivated',
  STAFF_REACTIVATED: 'Staff member brought back',
  STAFF_ROLE_CHANGED: 'Role changed',
  STAFF_RENAMED: 'Staff name changed',
  // Menu
  MENU_PUBLISHED: 'Menu published',
  RECIPE_AMOUNTS_SAVED: 'Recipe amounts saved',
  USAGE_ACTUALS_SAVED: 'ProfitPlus usage brought in',
  USAGE_ACTUALS_DELETED: 'ProfitPlus usage removed',
  MENU_ITEM_AVAILABILITY: 'Item availability changed',
  MENU_MODIFIER_AVAILABILITY: 'Topping availability changed',
  MENU_SIZE_AVAILABILITY: 'Size availability changed',
  // Customers and privacy
  CUSTOMER_SAVE: 'Customer saved',
  CUSTOMER_EXPORT: 'Customer data exported',
  CUSTOMER_ERASE: 'Customer erased',
  AI_TRANSCRIPT_READ: 'Call transcript read',
  AI_TRANSCRIPT_SETTINGS_CHANGED: 'Call transcript setting changed',
  LOYALTY_SETTINGS_CHANGED: 'Loyalty settings changed',
  LOYALTY_ADJUSTED: 'Loyalty points adjusted',
  CUSTOMER_CREDIT_GRANTED: 'Customer credit given',
  CUSTOMER_CREDIT_REMOVED: 'Customer credit taken off the file',
  CUSTOMER_CREDIT_USED: 'Customer credit used to pay',
  // Orders
  ORDER_CANCELLED_AFTER_SALE: 'Order cancelled after it left or was finished',
  // Payments and the register
  TENDER_UNDONE: 'Payment undone',
  TENDER_CORRECTED: 'Payment corrected',
  TENDER_REFUNDED: 'Payment refunded',
  CARD_REFUND_REQUESTED: 'Card refund requested',
  CARD_PAYMENT_CHECKED: 'Card payment checked',
  CARD_READER_CANCEL_STOPPED: 'Card reader cancel stopped',
  CARD_READER_RELEASED: 'Card reader released',
  PAYMENT_REMINDER_REMOVED: 'Reminder of a payment taken, not recorded: removed at a terminal',
  NO_SALE: 'No sale (drawer opened)',
  REGISTER_DRAWER_SET: 'Cash drawer printer set',
  // End of day
  BUSINESS_DAY_CLOSED: 'Business day closed',
  HELD_MONEY_KEPT: 'Money on a cancelled order marked kept by the shop',
  TILL_SAVED: 'Opening or closing till saved',
  CARD_SETTLEMENT_ENTERED: 'Card settlement entered',
  CARD_SETTLEMENT_CORRECTED: 'Card settlement corrected',
  // Printing
  PRINT_TEST: 'Test print',
  PRINT_RETRY: 'Print retried',
  PRINT_REPRINT: 'Ticket reprinted',
  PRINT_CHECK: 'Printout checked',
  PRINT_REROUTED: 'Print sent to the backup printer',
  RECEIPT_REPRINT: 'Receipt printed again',
  // Shop settings
  ONLINE_ORDERING_PAUSED: 'Online ordering paused',
  ONLINE_ORDERING_RESUMED: 'Online ordering resumed',
  ONLINE_DELIVERY_ON: 'Online delivery switched on',
  ONLINE_DELIVERY_OFF: 'Online delivery switched off',
  ROUTE_SUGGESTION_SETTINGS_CHANGED: 'Delivery route settings changed',
  STAFFING_SETTINGS_CHANGED: 'Staffing settings changed',
  REPORT_TARGETS_SETTINGS_CHANGED: 'Report targets changed',
  AUTO_DISPATCH_SETTINGS_CHANGED: 'Automatic delivery assignment settings changed',
  ORDER_TEXTS_SETTINGS_CHANGED: 'Order text settings changed',
  // The hub
  DATABASE_RESTORED: 'Database restored from a backup',
};

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? action;
}

/**
 * Actions that are the owner's alone (STAFF_MANAGE): staff, PINs, roles and approvals given
 * by PIN. Besides this list, any action whose code names staff, a PIN, a role or the owner,
 * and any entry whose target is an employee, counts too, so a future staff action is hidden
 * from managers before anyone remembers to list it.
 */
export const OWNER_ONLY_AUDIT_ACTIONS: readonly string[] = [
  'FIRST_OWNER_CREATED',
  'STAFF_CREATED',
  'STAFF_PIN_SET',
  'STAFF_DEACTIVATED',
  'STAFF_REACTIVATED',
  'STAFF_ROLE_CHANGED',
  'STAFF_RENAMED',
  'PIN_REJECTED',
  'DEVICE_LOCKED',
  'MANAGER_OVERRIDE',
  'OVERRIDE_DENIED',
];
/** The word rule above, as a POSIX regular expression (the hub filters in SQL with it). */
export const OWNER_ONLY_AUDIT_ACTION_PATTERN = '(^|_)(STAFF|PINS?|ROLES?|OWNERS?)(_|$)';

export function isOwnerOnlyAuditEntry(action: string, targetType: string | null): boolean {
  return (
    OWNER_ONLY_AUDIT_ACTIONS.includes(action) ||
    new RegExp(OWNER_ONLY_AUDIT_ACTION_PATTERN).test(action) ||
    targetType === 'employee'
  );
}
