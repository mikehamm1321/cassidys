import { z } from 'zod';
import { DispatchOrderSchema, DispatchRunDetailSchema } from './dispatch';

/**
 * Automatic delivery assignment (docs/specifications/AUTO_DISPATCH.md).
 *
 * The hub keeps one planned run per driver who is at the shop. A planned run is a proposal:
 * nothing about an order changes until the driver (or a manager) starts it, which is the
 * existing DEPART with all of its checks. The planner fills and refills the plans by itself;
 * whatever a manager sets by hand is locked and left alone.
 */

/** Kept in `locations.settings.autoDispatch`. Grouping limits are `routeSuggestions`. */
export const AutoDispatchSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /**
   * How long the kitchen takes from firing an order to having it boxed. An order nobody has
   * marked Ready is treated as up once this has passed, so the shop does not have to press
   * Ready for a driver to be given it.
   */
  kitchenMinutes: z.number().int().min(1).max(120).default(15),
  /** Straight-line speed used to judge whether a shared run keeps each promised time. */
  averageSpeedKmh: z.number().int().min(5).max(100).default(30),
  /** Time at each door. */
  minutesPerStop: z.number().int().min(0).max(30).default(3),
});
export type AutoDispatchSettings = z.infer<typeof AutoDispatchSettingsSchema>;

const Version = z.number().int().positive();
export const PlanWaitingReasonSchema = z.enum([
  /** A manager took it off the automatic assignment. */
  'HELD',
  /** Still being made and nothing ready to ride with. */
  'NOT_READY',
  /** Every driver at the shop already has a run. */
  'NO_DRIVER',
]);
export type PlanWaitingReason = z.infer<typeof PlanWaitingReasonSchema>;

export const PlannedStopSchema = z.object({
  order: DispatchOrderSchema,
  /** False while nobody has marked the order Ready: the driver checks the rack. */
  ready: z.boolean(),
});
export type PlannedStop = z.infer<typeof PlannedStopSchema>;

export const PlannedRunSchema = z.object({
  shiftId: z.uuid(),
  employeeId: z.uuid(),
  driverName: z.string(),
  version: Version,
  /** Set by a manager's change; the planner neither adds to it nor reorders it. */
  locked: z.boolean(),
  /** Minutes until every stop is expected up: 0 when all are. */
  waitMinutes: z.number().int().nonnegative(),
  /** One short line for staff, e.g. "same direction, 0.5 miles apart". */
  reason: z.string().min(1).max(200),
  /** In drop order. */
  stops: z.array(PlannedStopSchema).min(1).max(3),
});
export type PlannedRun = z.infer<typeof PlannedRunSchema>;

/**
 * Q-82 (owner, 2026-11-22): what a driver on shift still needs before leaving on a run.
 * Clock in (an open time-clock entry) and a cash bank issued for this driver shift.
 */
export const DriverNeedSchema = z.enum(['CLOCK_IN', 'CASH_BANK']);
export type DriverNeed = z.infer<typeof DriverNeedSchema>;

export const PlanDriverSchema = z.object({
  shiftId: z.uuid(),
  employeeId: z.uuid(),
  name: z.string(),
  /** AT_SHOP drivers stand in line for the next run, longest wait first. */
  state: z.enum(['AT_SHOP', 'OUT', 'UNAVAILABLE']),
  /** 1 is next; null when not in line. */
  lineNumber: z.number().int().positive().nullable(),
  /** Available but kept out of line until these are done (state UNAVAILABLE). Absent: none. */
  needs: z.array(DriverNeedSchema).min(1).max(2).optional(),
});
export type PlanDriver = z.infer<typeof PlanDriverSchema>;

/** GET /v1/dispatch/plan (the dispatch board's rights). */
export const DispatchPlanResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('OFF') }),
  /** Turned on, but the shop's position is not known. */
  z.object({ status: z.literal('NOT_CONFIGURED') }),
  z.object({
    status: z.literal('OK'),
    asOf: z.iso.datetime(),
    /** In line order. */
    runs: z.array(PlannedRunSchema).max(100),
    /** Most urgent first. */
    waiting: z
      .array(
        z.object({
          order: DispatchOrderSchema,
          ready: z.boolean(),
          reason: PlanWaitingReasonSchema,
        }),
      )
      .max(100),
    drivers: z.array(PlanDriverSchema).max(100),
  }),
]);
export type DispatchPlanResponse = z.infer<typeof DispatchPlanResponseSchema>;

/**
 * GET /v1/dispatch/mine: the driver's own run on the road, and the run waiting for them.
 * `next` is null while a run is active.
 */
export const DriverAssignmentSchema = z.object({
  active: DispatchRunDetailSchema.nullable(),
  next: PlannedRunSchema.nullable(),
  /** Where this driver stands in line when there is nothing for them yet. */
  line: z
    .object({ number: z.number().int().positive(), of: z.number().int().positive() })
    .nullable(),
  /** Q-82: why this driver is not in line (no run is planned for them). Absent: nothing. */
  needs: z.array(DriverNeedSchema).min(1).max(2).optional(),
});
export type DriverAssignment = z.infer<typeof DriverAssignmentSchema>;

const order = { orderId: z.uuid() };
const shift = { shiftId: z.uuid() };
/** POST /v1/dispatch/plan-commands (idempotent by key). */
export const DispatchPlanCommandSchema = z.discriminatedUnion('type', [
  /**
   * Put an order on a driver's planned run, taking it off any other and off hold. `position`
   * is 1-based; left out, the order goes last. Locks the run. Manager.
   */
  z
    .object({
      type: z.literal('ASSIGN'),
      ...order,
      ...shift,
      position: z.number().int().min(1).max(3).optional(),
    })
    .strict(),
  /** Take an order off its planned run and hold it so the planner leaves it. Manager. */
  z.object({ type: z.literal('HOLD'), ...order }).strict(),
  /** Give a held order back to the planner. Manager. */
  z.object({ type: z.literal('RELEASE'), ...order }).strict(),
  /** Set the drop order of a planned run: the same orders, each once. Locks it. Manager. */
  z
    .object({
      type: z.literal('REORDER'),
      ...shift,
      expectedVersion: Version,
      orderIds: z
        .array(z.uuid())
        .min(1)
        .max(3)
        .refine((ids) => new Set(ids).size === ids.length, 'List each order once'),
    })
    .strict(),
  /** Lock a planned run as it stands, or give it back to the planner. Manager. */
  z.object({ type: z.literal('LOCK'), ...shift, expectedVersion: Version }).strict(),
  z.object({ type: z.literal('UNLOCK'), ...shift, expectedVersion: Version }).strict(),
  /**
   * Leave with the planned run: the plan's own driver, or a manager. `runId` is the new
   * run's id. Stops nobody marked Ready are marked Ready by this, but only when
   * `foodInHand` is true: the driver has confirmed every order is in the bag.
   */
  z
    .object({
      type: z.literal('START'),
      ...shift,
      expectedVersion: Version,
      runId: z.uuid(),
      foodInHand: z.boolean(),
    })
    .strict(),
  /** Run the planner now. Manager. */
  z.object({ type: z.literal('REPLAN') }).strict(),
]);
export type DispatchPlanCommand = z.infer<typeof DispatchPlanCommandSchema>;

/** START answers with the run that left; every other command with nothing but ok. */
export const DispatchPlanSavedSchema = z.object({
  ok: z.literal(true),
  runId: z.uuid().optional(),
  runVersion: Version.optional(),
});
export type DispatchPlanSaved = z.infer<typeof DispatchPlanSavedSchema>;
