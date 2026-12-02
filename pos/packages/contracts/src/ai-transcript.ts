import { z } from 'zod';
import { AiExternalOrderIdSchema } from './ai';

/**
 * M7-T11: the AI phone call's transcript, kept with personal and payment details removed, for
 * a limited time, and the review of what staff changed in what the agent wrote down.
 *
 * Off by default: keeping call transcripts needs the owner's consent decision. The hub
 * removes card, bank and ID numbers, phone numbers, emails and street addresses before it
 * stores anything (packages/domain ai/redaction); the text as sent is never stored, logged or
 * sent back.
 */

/** Longest transcript the hub takes, in characters, all lines together. */
export const AI_TRANSCRIPT_MAX_CHARS = 40_000;
export const AI_TRANSCRIPT_MAX_LINES = 1_000;
/** Retention: default and the longest allowed (the caller's details go after 90 days, Q-52). */
export const AI_TRANSCRIPT_DEFAULT_RETENTION_DAYS = 30;
export const AI_TRANSCRIPT_MAX_RETENTION_DAYS = 90;

export const AiTranscriptSpeakerSchema = z.enum(['CALLER', 'AGENT']);
export type AiTranscriptSpeaker = z.infer<typeof AiTranscriptSpeakerSchema>;

export const AiTranscriptLineSchema = z
  .object({
    speaker: AiTranscriptSpeakerSchema,
    text: z.string().max(4_000),
  })
  .strict();
export type AiTranscriptLine = z.infer<typeof AiTranscriptLineSchema>;

/**
 * POST /v1/integrations/ai-orders/:orderId/transcript (the agent's key, scope ai-orders): the
 * call's lines in order, once the call ended. One transcript per order: sending the same
 * again answers the stored one; a different one is refused.
 */
export const AiTranscriptSubmitSchema = z
  .object({
    lines: z.array(AiTranscriptLineSchema).min(1).max(AI_TRANSCRIPT_MAX_LINES),
  })
  .strict()
  .refine((body) => body.lines.reduce((n, l) => n + l.text.length, 0) <= AI_TRANSCRIPT_MAX_CHARS, {
    message: `at most ${String(AI_TRANSCRIPT_MAX_CHARS)} characters in all`,
    path: ['lines'],
  });
export type AiTranscriptSubmit = z.infer<typeof AiTranscriptSubmitSchema>;

export const AiRedactionCountsSchema = z
  .object({
    CARD: z.number().int().min(0),
    PHONE: z.number().int().min(0),
    EMAIL: z.number().int().min(0),
    ADDRESS: z.number().int().min(0),
    NUMBER: z.number().int().min(0),
  })
  .strict();

/** The agent's answer: what was kept. Never the text itself. */
export const AiTranscriptReceiptSchema = z
  .object({
    orderId: z.uuid(),
    storedAt: z.iso.datetime({ offset: true }),
    /** Deleted after this (the retention setting when it was stored). */
    deleteAfter: z.iso.datetime({ offset: true }),
    lineCount: z.number().int().min(1),
    removed: AiRedactionCountsSchema,
  })
  .strict();
export type AiTranscriptReceipt = z.infer<typeof AiTranscriptReceiptSchema>;

/** GET and PUT /v1/ai-transcripts/settings. */
export const AiTranscriptSettingsSchema = z
  .object({
    /** Keep transcripts the agent sends. False (the default) refuses them. */
    enabled: z.boolean(),
    retentionDays: z.number().int().min(1).max(AI_TRANSCRIPT_MAX_RETENTION_DAYS),
  })
  .strict();
export type AiTranscriptSettings = z.infer<typeof AiTranscriptSettingsSchema>;

export const DEFAULT_AI_TRANSCRIPT_SETTINGS: AiTranscriptSettings = {
  enabled: false,
  retentionDays: AI_TRANSCRIPT_DEFAULT_RETENTION_DAYS,
};

// ---- Review: what staff changed ----------------------------------------------------------

/**
 * How an AI order ended. ACCEPTED_*: staff sent it to the kitchen, as the agent wrote it or
 * changed; REJECTED: staff cancelled it before sending; CANCELLED_BY_CALLER: the agent
 * cancelled it (the caller changed their mind); WAITING: nobody has sent it yet.
 */
export const AiReviewOutcomeSchema = z.enum([
  'WAITING',
  'ACCEPTED_UNCHANGED',
  'ACCEPTED_CHANGED',
  'REJECTED',
  'CANCELLED_BY_CALLER',
]);
export type AiReviewOutcome = z.infer<typeof AiReviewOutcomeSchema>;

/** One line as the kitchen would read it. */
export const AiReviewLineSchema = z
  .object({
    name: z.string(),
    size: z.string(),
    quantity: z.number().int().min(1),
    options: z.array(z.string()),
    note: z.string().optional(),
  })
  .strict();
export type AiReviewLine = z.infer<typeof AiReviewLineSchema>;

export const AiLineChangeSchema = z.enum(['ITEM', 'SIZE', 'QUANTITY', 'OPTIONS', 'NOTE']);
export type AiLineChange = z.infer<typeof AiLineChangeSchema>;

export const AiDiscrepancySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('LINE_ADDED'), line: AiReviewLineSchema }).strict(),
  z.object({ kind: z.literal('LINE_REMOVED'), line: AiReviewLineSchema }).strict(),
  z
    .object({
      kind: z.literal('LINE_CHANGED'),
      changes: z.array(AiLineChangeSchema).min(1),
      before: AiReviewLineSchema,
      after: AiReviewLineSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal('ORDER_TYPE_CHANGED'), before: z.string(), after: z.string() })
    .strict(),
  z
    .object({
      kind: z.literal('TOTAL_CHANGED'),
      beforeCents: z.number().int(),
      afterCents: z.number().int(),
    })
    .strict(),
]);
export type AiDiscrepancy = z.infer<typeof AiDiscrepancySchema>;
export type AiDiscrepancyKind = AiDiscrepancy['kind'];

export const AiOrderReviewRowSchema = z
  .object({
    orderId: z.uuid(),
    externalOrderId: AiExternalOrderIdSchema,
    displayNumber: z.number().int().min(1).nullable(),
    calledAt: z.iso.datetime({ offset: true }),
    outcome: AiReviewOutcomeSchema,
    /** What the agent wrote down, priced by the hub. */
    agentTotalCents: z.number().int().nullable(),
    /** As staff sent it; null when not sent. */
    sentTotalCents: z.number().int().nullable(),
    /** How many of each kind (kinds with none are left out). */
    discrepancyCounts: z.partialRecord(
      z.enum(['LINE_ADDED', 'LINE_REMOVED', 'LINE_CHANGED', 'ORDER_TYPE_CHANGED', 'TOTAL_CHANGED']),
      z.number().int().min(1),
    ),
    hasTranscript: z.boolean(),
  })
  .strict();
export type AiOrderReviewRow = z.infer<typeof AiOrderReviewRowSchema>;

/** GET /v1/ai-orders/review?from=YYYY-MM-DD&to=YYYY-MM-DD (REPORTS_VIEW), business dates. */
export const AiOrderReviewQuerySchema = z.object({ from: z.iso.date(), to: z.iso.date() }).strict();
export const AI_REVIEW_MAX_DAYS = 62;
export const AI_REVIEW_MAX_ROWS = 500;

export const AiOrderReviewListSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    counts: z
      .object({
        acceptedUnchanged: z.number().int().min(0),
        acceptedChanged: z.number().int().min(0),
        rejected: z.number().int().min(0),
        cancelledByCaller: z.number().int().min(0),
        waiting: z.number().int().min(0),
      })
      .strict(),
    orders: z.array(AiOrderReviewRowSchema),
    /** True when there were more than AI_REVIEW_MAX_ROWS orders: pick fewer days. */
    truncated: z.boolean(),
  })
  .strict();
export type AiOrderReviewList = z.infer<typeof AiOrderReviewListSchema>;

/**
 * GET /v1/ai-orders/:orderId/review (REPORTS_VIEW): one AI order with what changed and its
 * redacted transcript (null once deleted, or never kept). Each read is on the audit log.
 */
export const AiOrderReviewDetailSchema = z
  .object({
    order: AiOrderReviewRowSchema,
    agentLines: z.array(AiReviewLineSchema),
    sentLines: z.array(AiReviewLineSchema).nullable(),
    agentOrderType: z.string(),
    sentOrderType: z.string().nullable(),
    discrepancies: z.array(AiDiscrepancySchema),
    transcript: z
      .object({
        storedAt: z.iso.datetime({ offset: true }),
        deleteAfter: z.iso.datetime({ offset: true }),
        lines: z.array(z.object({ speaker: AiTranscriptSpeakerSchema, text: z.string() }).strict()),
        removed: AiRedactionCountsSchema,
      })
      .strict()
      .nullable(),
  })
  .strict();
export type AiOrderReviewDetail = z.infer<typeof AiOrderReviewDetailSchema>;
