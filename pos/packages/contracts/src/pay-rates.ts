import { z } from 'zod';

/**
 * M9-T09: hourly pay rates, for labor cost. Private: only PAY_RATES_MANAGE (the owner by
 * default) sees or sets them, or the labor report. A rate is history: each entry takes
 * effect on a business date, and the newest entry for a date wins (that is how a mistake
 * is fixed, and it changes the cost of the days it covers).
 */

/** 0 is allowed on purpose (someone unpaid, like an owner); at most $1,000.00 an hour. */
const HourlyCents = z.number().int().min(0).max(100_000);
/** A business date in a sensible range (the database refuses years like 0000). */
const EffectiveDate = z.iso
  .date()
  .refine((d) => d >= '2000-01-01' && d <= '2099-12-31', 'Choose a date between 2000 and 2099');

/** POST /v1/staff/:id/pay-rates */
export const PayRateAddSchema = z
  .object({
    hourlyCents: HourlyCents,
    effectiveFrom: EffectiveDate,
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
export type PayRateAdd = z.infer<typeof PayRateAddSchema>;

export const PayRateSchema = z
  .object({
    id: z.uuid(),
    employeeId: z.uuid(),
    hourlyCents: HourlyCents,
    effectiveFrom: z.iso.date(),
    reason: z.string(),
    setBy: z.string(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type PayRate = z.infer<typeof PayRateSchema>;

/** GET /v1/staff/pay-rates: everyone, with the rate in effect today and the history (newest first). */
export const PayRatesSchema = z
  .object({
    today: z.iso.date(),
    employees: z.array(
      z
        .object({
          employee: z
            .object({ id: z.uuid(), displayName: z.string(), active: z.boolean() })
            .strict(),
          currentCents: HourlyCents.nullable(),
          history: z.array(PayRateSchema),
        })
        .strict(),
    ),
  })
  .strict();
export type PayRates = z.infer<typeof PayRatesSchema>;
