import { z } from 'zod';

export const PrintActionSchema = z.object({ reason: z.string().trim().min(1).max(200) }).strict();
export const PrintJobStatusSchema = z.enum(['QUEUED', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN']);
export const PrintManagerSchema = z.object({
  printers: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      profile: z.string(),
      transport: z.enum(['TCP', 'WINDOWS']),
      enabled: z.boolean(),
      health: z.literal('UNOBSERVED'),
    }),
  ),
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
