import { z } from 'zod';

/**
 * M6-T12d: the tips the POS has recorded for each employee on one business day. Read-only.
 * Only two kinds of tip are recorded today (ADR-0014, Q-10, Q-18, Q-39):
 *  - cash tips a driver declares on their shift (the driver keeps that cash), and
 *  - card tips captured with a delivery payment and given to the driver who delivered it,
 *    which a manager pays out in cash from a drawer.
 */
const money = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const TipsReportQuerySchema = z.object({ date: z.iso.date().optional() }).strict();
export type TipsReportQuery = z.infer<typeof TipsReportQuerySchema>;

const figures = {
  /** Cash tips declared on this day. The driver keeps them; the shop never owes them. */
  cashTipsDeclaredCents: money,
  /** Card tips on payments recorded this day, given to this employee by a delivery. */
  cardTipsCents: money,
  /** cashTipsDeclaredCents + cardTipsCents. */
  tipsCents: money,
  /** Card tips paid out in cash on this day, whichever day they were earned. */
  cardTipsPaidCents: money,
  /** Card tips still owed at the end of this day (as of the report), all days together. */
  cardTipsOwedCents: money,
};

export const TipsEmployeeRowSchema = z
  .object({ employeeId: z.uuid(), displayName: z.string(), ...figures })
  .strict();
export type TipsEmployeeRow = z.infer<typeof TipsEmployeeRowSchema>;

export const TipsReportSchema = z
  .object({
    businessDate: z.iso.date(),
    timeZone: z.string(),
    cutoff: z.string(),
    periodStart: z.iso.datetime(),
    periodEnd: z.iso.datetime(),
    asOf: z.iso.datetime(),
    generatedAt: z.iso.datetime(),
    employees: z.array(TipsEmployeeRowSchema),
    /**
     * Card tips on payments recorded this day that no delivery has given to a driver yet
     * (as of the report): the order is not delivered, or the delivery failed.
     */
    unassignedCardTipsCents: money,
    totals: z.object(figures).strict(),
  })
  .strict();
export type TipsReport = z.infer<typeof TipsReportSchema>;
