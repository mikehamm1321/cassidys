import { z } from 'zod';
import { CustomerMessageSettingsSchema } from './customer-message';
import { AutoDispatchSettingsSchema } from './dispatch-plan';
import { RouteSuggestionSettingsSchema } from './route-suggestion';
import { StaffingSettingsSchema } from './staffing-suggestion';
import { ReportDaypartsSettingsSchema } from './report-summary';

/**
 * Shop settings managers can change from the admin Settings tab. Each feature keeps its own
 * key inside `locations.settings`; a save changes only that key and leaves every other key
 * exactly as it was. Each section has its own right, key, route and screen section:
 * route suggestions (DELIVERY_RUN_MANAGE), staffing suggestions (TIME_MANAGE) and order
 * texts (CUSTOMER_PRIVACY; switching them on is the owner's alone).
 */

/**
 * A section's revision: a short fingerprint of what is stored for that section (nothing
 * stored has one too). Every GET and every save answer carries it; a save sends back the one
 * it was loaded with, and the hub refuses it with 409 SETTINGS_CHANGED when what is stored
 * no longer matches, so two managers never overwrite each other unseen. Opaque to screens.
 */
export const StoreSettingRevisionSchema = z.string().min(1).max(64);

/**
 * On every save body: the revision the screen loaded. Left out only by a screen from before
 * revisions existed (accepted, and logged, so an open page does not break on an upgrade).
 */
const expectedRevision = StoreSettingRevisionSchema.optional();

/**
 * 409 on a save whose `expectedRevision` is not the section's revision any more
 * (`details.section`, `details.actualRevision`): reload, then make the change again.
 */
export const SETTINGS_CHANGED = 'SETTINGS_CHANGED';

const route = RouteSuggestionSettingsSchema.shape;

/**
 * PUT /v1/store-settings/route-suggestions (Idempotency-Key): the whole route suggestion
 * setting as it should be. Every number is required, so a screen that forgot a field cannot
 * quietly reset it to the default; no `shop` means "not set" (the board then uses the centre
 * of the delivery circle). The hub checks it again with `RouteSuggestionSettingsSchema`.
 */
export const RouteSuggestionSettingsInputSchema = z
  .object({
    enabled: z.boolean(),
    maxStops: route.maxStops.unwrap(),
    maxSpreadMeters: route.maxSpreadMeters.unwrap(),
    maxWaitMinutes: route.maxWaitMinutes.unwrap(),
    shop: route.shop,
    expectedRevision,
  })
  .strict();
export type RouteSuggestionSettingsInput = z.infer<typeof RouteSuggestionSettingsInputSchema>;

const auto = AutoDispatchSettingsSchema.shape;

/**
 * PUT /v1/store-settings/auto-dispatch (Idempotency-Key): the whole automatic assignment
 * setting (docs/specifications/AUTO_DISPATCH.md). Every field is required, so a screen that
 * forgot one cannot quietly reset it; the hub checks it again with
 * `AutoDispatchSettingsSchema`, the check the planner reads it with.
 */
export const AutoDispatchSettingsInputSchema = z
  .object({
    enabled: z.boolean(),
    kitchenMinutes: auto.kitchenMinutes.unwrap(),
    averageSpeedKmh: auto.averageSpeedKmh.unwrap(),
    minutesPerStop: auto.minutesPerStop.unwrap(),
    expectedRevision,
  })
  .strict();
export type AutoDispatchSettingsInput = z.infer<typeof AutoDispatchSettingsInputSchema>;

const staffing = StaffingSettingsSchema.shape;

/**
 * PUT /v1/store-settings/staffing (Idempotency-Key): the whole staffing suggestion setting.
 * Every number is required for the same reason as above; the hub checks it again with
 * `StaffingSettingsSchema`, the check the Schedule tab reads it with.
 */
export const StaffingSettingsInputSchema = z
  .object({
    ordersPerPersonHour: staffing.ordersPerPersonHour.unwrap(),
    minimumStaff: staffing.minimumStaff.unwrap(),
    weeksOfHistory: staffing.weeksOfHistory.unwrap(),
    expectedRevision,
  })
  .strict();
export type StaffingSettingsInput = z.infer<typeof StaffingSettingsInputSchema>;

/**
 * PUT /v1/store-settings/order-texts (Idempotency-Key): switch order texts on or off (the
 * `customerMessages` key the online intake reads). Only the owner may switch them on;
 * anyone with CUSTOMER_PRIVACY may switch them off.
 */
export const OrderTextsSettingsInputSchema = z
  .object({ enabled: z.boolean(), expectedRevision })
  .strict();
export type OrderTextsSettingsInput = z.infer<typeof OrderTextsSettingsInputSchema>;

/**
 * Which text provider the hub was started with: NONE (nothing is ever sent), FAKE (a test
 * provider that sends nothing anywhere; never on a production hub) or TWILIO. Only the name:
 * never a key, an account or a number.
 */
export const OrderTextsProviderSchema = z.enum(['NONE', 'FAKE', 'TWILIO']);
export type OrderTextsProvider = z.infer<typeof OrderTextsProviderSchema>;

/**
 * Where a shown setting came from: SAVED (someone saved it), DEFAULT (never saved: the
 * defaults apply), UNREADABLE (what is stored does not pass the check, so the feature uses
 * its fallback until it is saved again: the dispatch board shows no route suggestions, the
 * Schedule tab uses the default staffing numbers; the defaults are shown).
 */
export const StoreSettingSourceSchema = z.enum(['SAVED', 'DEFAULT', 'UNREADABLE']);
export type StoreSettingSource = z.infer<typeof StoreSettingSourceSchema>;

/**
 * GET /v1/store-settings, and the answer to every save. Each section is there only for
 * someone who has its right, so a person with one of the two rights sees one section.
 * Each section carries its `revision`, to send back as `expectedRevision` on its save.
 */
export const StoreSettingsSchema = z
  .object({
    routeSuggestions: z
      .object({
        source: StoreSettingSourceSchema,
        revision: StoreSettingRevisionSchema,
        value: RouteSuggestionSettingsSchema,
      })
      .strict()
      .optional(),
    /**
     * Automatic delivery assignment (DELIVERY_RUN_MANAGE). An unreadable stored value means
     * the planner does nothing until it is saved again.
     */
    autoDispatch: z
      .object({
        source: StoreSettingSourceSchema,
        revision: StoreSettingRevisionSchema,
        value: AutoDispatchSettingsSchema,
      })
      .strict()
      .optional(),
    staffing: z
      .object({
        source: StoreSettingSourceSchema,
        revision: StoreSettingRevisionSchema,
        value: StaffingSettingsSchema,
      })
      .strict()
      .optional(),
    /**
     * Order texts (CUSTOMER_PRIVACY). An unreadable stored value means off, as the intake
     * reads it. `canSwitchOn`: whether the person asking may switch them on (the owner's
     * right, STAFF_MANAGE); the hub checks it again on every save.
     */
    orderTexts: z
      .object({
        source: StoreSettingSourceSchema,
        revision: StoreSettingRevisionSchema,
        value: CustomerMessageSettingsSchema,
        provider: OrderTextsProviderSchema,
        canSwitchOn: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type StoreSettings = z.infer<typeof StoreSettingsSchema>;
/** One section of the settings, as shown. */
export type RouteSuggestionsSetting = NonNullable<StoreSettings['routeSuggestions']>;
export type AutoDispatchSetting = NonNullable<StoreSettings['autoDispatch']>;
export type StaffingSetting = NonNullable<StoreSettings['staffing']>;
export type OrderTextsSetting = NonNullable<StoreSettings['orderTexts']>;

// ---- RPT-O (2026-11-29): report targets ---------------------------------------------------

/** The settings key that holds the report targets (labor-detail.ts reads `laborTargetBps` here). */
export const REPORT_TARGETS_SETTING = 'reportTargets';

/**
 * The owner's report targets (Q-129, Q-130), kept in `locations.settings.reportTargets`:
 * - `laborTargetBps`: labor as a share of net sales the Overview and the labor reports
 *   compare with, in basis points (2600 = 26%), 0 to 10000.
 * - `lateDeliveryMinutes`: a delivery is late when door to door (sent to the kitchen to
 *   delivered) is longer than this, 10 to 180 minutes.
 * Each field is read on its own: a field that is missing or does not pass is its default.
 */
export const DEFAULT_REPORT_TARGETS = { laborTargetBps: 2600, lateDeliveryMinutes: 45 } as const;
export const LaborTargetBpsSchema = z.number().int().min(0).max(10_000);
export const LateDeliveryMinutesSchema = z.number().int().min(10).max(180);
export const ReportTargetsSettingsSchema = z
  .object({ laborTargetBps: LaborTargetBpsSchema, lateDeliveryMinutes: LateDeliveryMinutesSchema })
  .strict();
export type ReportTargetsSettings = z.infer<typeof ReportTargetsSettingsSchema>;

/**
 * PUT /v1/store-settings/report-targets (Idempotency-Key, REPORTS_VIEW): the two targets and
 * the starts of the parts of the day (the existing `reportDayparts` key, its own rules: the
 * starts must follow one another from the business-day cutoff). Every field is required, so
 * a screen that forgot one cannot quietly reset it. Changing `laborTargetBps` needs the
 * owner's pay right as well (PAY_RATES_MANAGE, Q-45): a manager's save sends it back as loaded.
 */
export const ReportTargetsSettingsInputSchema = z
  .object({
    laborTargetBps: LaborTargetBpsSchema,
    lateDeliveryMinutes: LateDeliveryMinutesSchema,
    dayparts: ReportDaypartsSettingsSchema,
    expectedRevision,
  })
  .strict();
export type ReportTargetsSettingsInput = z.infer<typeof ReportTargetsSettingsInputSchema>;

/**
 * GET /v1/store-settings/report-targets (REPORTS_VIEW), and the answer to its save. Its own
 * route, apart from GET /v1/store-settings, so the sections that answer already keep their
 * shape. `value` is what the reports use now (each field its default when missing or
 * unreadable); `source` is UNREADABLE when anything stored under either key did not pass.
 * `revision` covers both keys. `canChangeLaborTarget`: the person holds PAY_RATES_MANAGE.
 */
export const ReportTargetsSettingSchema = z
  .object({
    source: StoreSettingSourceSchema,
    revision: StoreSettingRevisionSchema,
    value: z
      .object({
        laborTargetBps: LaborTargetBpsSchema,
        lateDeliveryMinutes: LateDeliveryMinutesSchema,
        dayparts: ReportDaypartsSettingsSchema,
      })
      .strict(),
    canChangeLaborTarget: z.boolean(),
  })
  .strict();
export type ReportTargetsSetting = z.infer<typeof ReportTargetsSettingSchema>;
