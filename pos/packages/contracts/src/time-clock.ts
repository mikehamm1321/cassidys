import { z } from 'zod';
import { PinLoginRequestSchema } from './staff';

/**
 * M9-T08b time clock punches. A punch is made on a paired terminal with the employee's
 * PIN (the same lockouts as sign-in); it never starts a POS session.
 */
export const TimePunchActionSchema = z.enum([
  'CLOCK_IN',
  'CLOCK_OUT',
  'MEAL_START',
  'REST_START',
  'BREAK_END',
]);
export type TimePunchAction = z.infer<typeof TimePunchActionSchema>;

/** POST /v1/time-clock/punch (device): the PIN (and the name tapped, if any) and what to do. */
export const TimePunchRequestSchema = PinLoginRequestSchema.extend({
  action: TimePunchActionSchema,
}).strict();
export type TimePunchRequest = z.infer<typeof TimePunchRequestSchema>;

/** POST /v1/time-clock/status (device): the PIN only, to show the right buttons. */
export const TimeStatusRequestSchema = PinLoginRequestSchema.strict();

export const TimeBreakSchema = z
  .object({
    kind: z.enum(['MEAL', 'REST']),
    startAt: z.iso.datetime({ offset: true }),
    endAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();

/** Where an employee stands now, and what the punch did (if one was made). */
export const TimeClockStateSchema = z
  .object({
    employee: z.object({ id: z.uuid(), displayName: z.string() }).strict(),
    status: z.enum(['OFF', 'WORKING', 'ON_MEAL', 'ON_REST']),
    shift: z
      .object({
        id: z.uuid(),
        clockInAt: z.iso.datetime({ offset: true }),
        clockOutAt: z.iso.datetime({ offset: true }).nullable(),
        breaks: z.array(TimeBreakSchema),
        /** Worked so far (meal breaks unpaid, rest breaks paid), whole minutes. */
        workedMinutes: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    /** The punch just made, and when. */
    punched: z
      .object({ action: TimePunchActionSchema, at: z.iso.datetime({ offset: true }) })
      .strict()
      .optional(),
  })
  .strict();
export type TimeClockState = z.infer<typeof TimeClockStateSchema>;
