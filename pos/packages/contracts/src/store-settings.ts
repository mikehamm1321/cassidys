import { z } from 'zod';
import { RouteSuggestionSettingsSchema } from './route-suggestion';

/**
 * Shop settings managers can change from the admin Settings tab. Each feature keeps its own
 * key inside `locations.settings`; a save changes only that key and leaves every other key
 * exactly as it was. Route suggestions come first; further sections (staffing, loyalty) get
 * their own key, route and section later.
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

/**
 * Where a shown setting came from: SAVED (someone saved it), DEFAULT (never saved: the
 * defaults apply), UNREADABLE (what is stored does not pass the check, so the dispatch board
 * shows no suggestions until it is saved again; the defaults are shown).
 */
export const StoreSettingSourceSchema = z.enum(['SAVED', 'DEFAULT', 'UNREADABLE']);
export type StoreSettingSource = z.infer<typeof StoreSettingSourceSchema>;

/** GET /v1/store-settings, and the answer to every save. */
export const StoreSettingsSchema = z
  .object({
    routeSuggestions: z
      .object({
        source: StoreSettingSourceSchema,
        value: RouteSuggestionSettingsSchema,
      })
      .strict(),
  })
  .strict();
export type StoreSettings = z.infer<typeof StoreSettingsSchema>;
