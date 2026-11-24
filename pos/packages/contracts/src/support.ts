import { z } from 'zod';

/**
 * Support, step S0 (docs/specifications/SUPPORT_AGENTS.md): the screens tell the hub when
 * they crash, hit an error or freeze, and that they are alive; the hub keeps one incident
 * per distinct problem for the back office. No AI and nothing leaves the shop in this step.
 *
 * Privacy: a report says what the program did, never what a person typed or who the
 * customer is. The hub removes anything that looks like a phone, an email, an address or a
 * card number from every text before it stores it (packages/domain ai/redaction), and the
 * screens send no order contents, no form values and no full URLs.
 */

/** The hub screens that report. The customer website is not one of them. */
export const SupportAppSchema = z.enum(['POS', 'KDS', 'ADMIN', 'DRIVER']);
export type SupportApp = z.infer<typeof SupportAppSchema>;

/**
 * What went wrong on a screen.
 * - CRASH: the crash screen was shown (a rendering failure caught by the ErrorBoundary).
 * - ERROR: an error nobody caught (`window.onerror`).
 * - REJECTION: a promise nobody handled (`unhandledrejection`).
 * - FREEZE: the page stopped responding for `frozenMs`.
 */
export const ClientErrorKindSchema = z.enum(['CRASH', 'ERROR', 'REJECTION', 'FREEZE']);
export type ClientErrorKind = z.infer<typeof ClientErrorKindSchema>;

export const CLIENT_ERROR_MESSAGE_MAX = 500;
export const CLIENT_ERROR_STACK_MAX = 4_000;
export const CLIENT_ERROR_BATCH_MAX = 20;
/** Reports one device may send in a minute; more are refused (429), never queued on the hub. */
export const CLIENT_ERRORS_PER_MINUTE = 60;

export const ClientErrorReportSchema = z
  .object({
    app: SupportAppSchema,
    /** The build the screen is running, as the app knows it. */
    appVersion: z.string().trim().min(1).max(40),
    kind: ClientErrorKindSchema,
    /** The error's own message, cut to the limit by the sender. Empty for a FREEZE. */
    message: z.string().max(CLIENT_ERROR_MESSAGE_MAX),
    /** The JavaScript stack, cut to the limit. */
    stack: z.string().max(CLIENT_ERROR_STACK_MAX).optional(),
    /** React's component stack, for a CRASH. */
    componentStack: z.string().max(CLIENT_ERROR_STACK_MAX).optional(),
    /** Which screen, in the app's own short words ("order", "board", "menu"): never a URL. */
    screen: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    /** When it happened, by the device's clock. The hub keeps its own time of receipt too. */
    occurredAt: z.iso.datetime({ offset: true }),
    /** FREEZE only: how long the page did not respond. */
    frozenMs: z.number().int().min(1).max(3_600_000).optional(),
    /** How many times this same error happened since the last report (the sender groups them). */
    count: z.number().int().min(1).max(1_000).default(1),
  })
  .strict();
export type ClientErrorReport = z.infer<typeof ClientErrorReportSchema>;

/** POST /v1/client-errors (a paired device; nobody needs to be signed in). */
export const ClientErrorBatchSchema = z
  .object({ reports: z.array(ClientErrorReportSchema).min(1).max(CLIENT_ERROR_BATCH_MAX) })
  .strict();
export type ClientErrorBatch = z.infer<typeof ClientErrorBatchSchema>;

export const ClientErrorReceiptSchema = z.object({ accepted: z.number().int().min(0) }).strict();
export type ClientErrorReceipt = z.infer<typeof ClientErrorReceiptSchema>;

/** How often a screen says it is alive, and after how long without it the hub wonders. */
export const SCREEN_CHECK_IN_SECONDS = 30;
export const SCREEN_QUIET_AFTER_SECONDS = 120;

/**
 * POST /v1/screens/check-in (a paired device): "this screen is running". `closing: true` is
 * sent when the page is being closed on purpose, so a screen switched off at night is not
 * mistaken for a frozen one.
 */
export const ScreenCheckInSchema = z
  .object({
    app: SupportAppSchema,
    appVersion: z.string().trim().min(1).max(40),
    closing: z.boolean().default(false),
  })
  .strict();
export type ScreenCheckIn = z.infer<typeof ScreenCheckInSchema>;

// ---- incidents ---------------------------------------------------------------------------

/** Where an incident came from: a screen's report, or one of the monitor's checks. */
export const SupportIncidentSourceSchema = z.enum(['SCREEN', 'MONITOR']);
export type SupportIncidentSource = z.infer<typeof SupportIncidentSourceSchema>;

export const SupportIncidentStatusSchema = z.enum(['OPEN', 'ACKNOWLEDGED', 'RESOLVED']);
export type SupportIncidentStatus = z.infer<typeof SupportIncidentStatusSchema>;

export const SupportSeveritySchema = z.enum(['warning', 'critical']);
export type SupportSeverity = z.infer<typeof SupportSeveritySchema>;

/**
 * One distinct problem. The same crash on five terminals, or a hundred times on one, is one
 * incident with a count: reports are matched by `fingerprint` (what failed and where in the
 * code, not when, not on which device, not the numbers and ids inside the message).
 */
export const SupportIncidentSchema = z
  .object({
    id: z.uuid(),
    source: SupportIncidentSourceSchema,
    /** SCREEN: the ClientErrorKind. MONITOR: the monitor's check id ("outbox", "disk"…). */
    kind: z.string().min(1).max(60),
    severity: SupportSeveritySchema,
    status: SupportIncidentStatusSchema,
    /** One plain line for the list: "The order screen crashed". */
    title: z.string().min(1).max(200),
    /** The cleaned message of the latest report (or the monitor's sentence). */
    detail: z.string().max(CLIENT_ERROR_MESSAGE_MAX),
    app: SupportAppSchema.nullable(),
    /** The latest build it was seen on. */
    appVersion: z.string().nullable(),
    screen: z.string().nullable(),
    firstAt: z.iso.datetime({ offset: true }),
    lastAt: z.iso.datetime({ offset: true }),
    /** How many times in all. */
    count: z.number().int().min(1),
    /** The paired devices it was seen on, by the name staff gave them (at most 10 listed). */
    devices: z.array(z.object({ id: z.uuid(), name: z.string() }).strict()).max(10),
    deviceCount: z.number().int().min(0),
    acknowledgedAt: z.iso.datetime({ offset: true }).nullable(),
    acknowledgedBy: z.string().nullable(),
    resolvedAt: z.iso.datetime({ offset: true }).nullable(),
    /** Who marked it resolved; null when it cleared by itself (a monitor check came back). */
    resolvedBy: z.string().nullable(),
  })
  .strict();
export type SupportIncident = z.infer<typeof SupportIncidentSchema>;

/** For a developer: the cleaned stacks of the latest report. Shown only on the detail. */
export const SupportIncidentDetailSchema = SupportIncidentSchema.extend({
  stack: z.string().nullable(),
  componentStack: z.string().nullable(),
  frozenMs: z.number().int().nullable(),
  /** What happened to it, newest first (at most 50). */
  history: z
    .array(
      z
        .object({
          at: z.iso.datetime({ offset: true }),
          type: z.enum(['OPENED', 'SEEN', 'ACKNOWLEDGED', 'RESOLVED', 'REOPENED']),
          /** A staff name, a device name, or "monitor". */
          by: z.string().nullable(),
          count: z.number().int().min(1).optional(),
          note: z.string().max(300).optional(),
        })
        .strict(),
    )
    .max(50),
}).strict();
export type SupportIncidentDetail = z.infer<typeof SupportIncidentDetailSchema>;

export const SUPPORT_INCIDENTS_MAX = 200;

/** GET /v1/support/incidents?status=open|all (staff who manage devices: managers, the owner). */
export const SupportIncidentListQuerySchema = z
  .object({ status: z.enum(['open', 'all']).default('open') })
  .strict();

export const SupportIncidentListSchema = z
  .object({
    /** OPEN and ACKNOWLEDGED first (critical before warning, newest first), then RESOLVED. */
    incidents: z.array(SupportIncidentSchema).max(SUPPORT_INCIDENTS_MAX),
    /** How many are OPEN (not acknowledged): the number on the back-office tab. */
    openCount: z.number().int().min(0),
    truncated: z.boolean(),
  })
  .strict();
export type SupportIncidentList = z.infer<typeof SupportIncidentListSchema>;

/**
 * POST /v1/support/incidents/:id/acknowledge and /resolve. An optional note says what was
 * done ("reloaded the terminal"). A resolved incident that happens again is reopened.
 */
export const SupportIncidentActionSchema = z
  .object({ note: z.string().trim().max(300).optional() })
  .strict();
export type SupportIncidentAction = z.infer<typeof SupportIncidentActionSchema>;
