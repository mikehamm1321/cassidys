import { z } from 'zod';

export const PrintActionSchema = z.object({ reason: z.string().trim().min(1).max(200) }).strict();
export const PrintJobStatusSchema = z.enum(['QUEUED', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN']);
export const PrinterHealthSchema = z.enum([
  'READY',
  'QUEUE_READY',
  'PAPER_LOW',
  'PAPER_OUT',
  'COVER_OPEN',
  'OFFLINE',
  'PAUSED',
  'ERROR',
  'UNKNOWN',
]);
export type PrinterHealthState = z.infer<typeof PrinterHealthSchema>;
export const PrinterHealthViewSchema = z.enum([
  ...PrinterHealthSchema.options,
  'UNOBSERVED',
  'STALE',
]);
export const PRINTER_HEALTH_LABELS: Record<z.infer<typeof PrinterHealthViewSchema>, string> = {
  READY: 'Ready',
  QUEUE_READY: 'Windows queue ready; physical status unavailable',
  PAPER_LOW: 'Paper low',
  PAPER_OUT: 'Out of paper',
  COVER_OPEN: 'Cover open',
  OFFLINE: 'Offline',
  PAUSED: 'Queue paused',
  ERROR: 'Printer error',
  UNKNOWN: 'Status unavailable',
  UNOBSERVED: 'Status not yet observed',
  STALE: 'Status is stale; check printer worker',
};
export const PrinterHealthInfoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  profile: z.string(),
  transport: z.enum(['TCP', 'WINDOWS']),
  enabled: z.boolean(),
  health: PrinterHealthViewSchema,
  checkedAt: z.string().nullable().optional(),
});
export const PrintingHealthSchema = z.object({
  state: z.enum(['ok', 'degraded', 'down', 'unknown']),
  message: z.string(),
  queued: z.number().int().nonnegative(),
  attention: z.number().int().nonnegative(),
  serverTime: z.string(),
  printers: z.array(PrinterHealthInfoSchema),
});
export type PrintingHealth = z.infer<typeof PrintingHealthSchema>;
export const PrintManagerSchema = z.object({
  printers: z.array(PrinterHealthInfoSchema),
  jobs: z.array(
    z.object({
      id: z.uuid(),
      printerId: z.uuid(),
      status: PrintJobStatusSchema,
      attempts: z.number().int(),
      lastError: z.string().nullable(),
      createdAt: z.string(),
      reprintOf: z.uuid().nullable(),
      backupPrinterId: z.uuid().nullable(),
    }),
  ),
});
export type PrintManagerSnapshot = z.infer<typeof PrintManagerSchema>;
