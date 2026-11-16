import { z } from 'zod';
import { CustomerMessageSettingsSchema } from './customer-message';
import { AutoDispatchSettingsSchema } from './dispatch-plan';
import { RouteSuggestionSettingsSchema } from './route-suggestion';
import { StaffingSettingsSchema } from './staffing-suggestion';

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
