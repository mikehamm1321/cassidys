import { z } from 'zod';
import { RouteSuggestionSettingsSchema } from './route-suggestion';
import { StaffingSettingsSchema } from './staffing-suggestion';

/**
 * Shop settings managers can change from the admin Settings tab. Each feature keeps its own
 * key inside `locations.settings`; a save changes only that key and leaves every other key
 * exactly as it was. Each section has its own right, key, route and screen section:
 * route suggestions (DELIVERY_RUN_MANAGE) and staffing suggestions (TIME_MANAGE).
 */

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
  })
  .strict();
export type RouteSuggestionSettingsInput = z.infer<typeof RouteSuggestionSettingsInputSchema>;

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
  })
  .strict();
export type StaffingSettingsInput = z.infer<typeof StaffingSettingsInputSchema>;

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
 */
export const StoreSettingsSchema = z
  .object({
    routeSuggestions: z
      .object({
        source: StoreSettingSourceSchema,
        value: RouteSuggestionSettingsSchema,
      })
      .strict()
      .optional(),
    staffing: z
      .object({
        source: StoreSettingSourceSchema,
        value: StaffingSettingsSchema,
      })
      .strict()
      .optional(),
  })
  .strict();
export type StoreSettings = z.infer<typeof StoreSettingsSchema>;
/** One section of the settings, as shown. */
export type RouteSuggestionsSetting = NonNullable<StoreSettings['routeSuggestions']>;
export type StaffingSetting = NonNullable<StoreSettings['staffing']>;
