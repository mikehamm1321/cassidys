import { z } from 'zod';
import { CoordinatesSchema } from './geocoding';

/**
 * M5-T13 route suggestions: a hint for the dispatcher about which ready deliveries to send
 * together and in what drop order. Suggestions are computed on request and never stored;
 * accepting one only fills the board's selection, and departure still goes through
 * DispatchCommand DEPART with its own checks.
 */

/**
 * Kept in `locations.settings.routeSuggestions`. Suggestions need the shop's position to judge
 * direction; until it is set the board simply shows no suggestions.
 */
export const RouteSuggestionSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /** Most orders in one suggested run; a run can never hold more than 3 stops. */
  maxStops: z.number().int().min(1).max(3).default(3),
  /** Farthest any two stops in one suggested run may be apart, straight line. */
  maxSpreadMeters: z.number().int().min(100).max(20_000).default(2_000),
  /** Longest a ready order may wait for a partner that is still being made. */
  maxWaitMinutes: z.number().int().min(0).max(30).default(6),
  shop: CoordinatesSchema.optional(),
});
export type RouteSuggestionSettings = z.infer<typeof RouteSuggestionSettingsSchema>;

export const RouteSuggestionKindSchema = z.enum([
  /** Two or more orders in the same direction, close together. */
  'RUN',
  /** Could be grouped, but nothing suitable is near it. */
  'ALONE',
  /** Past its promised time: send now, do not wait for a partner. */
  'LATE',
  /** The address has no known position, so it is never grouped. */
  'NO_POSITION',
  /** Still being made and not expected within the wait limit. */
  'NOT_READY',
]);
export type RouteSuggestionKind = z.infer<typeof RouteSuggestionKindSchema>;

export const RouteSuggestionSchema = z.object({
  kind: RouteSuggestionKindSchema,
  /** In suggested drop order. */
  stops: z
    .array(
      z.object({
        orderId: z.uuid(),
        revision: z.number().int().positive(),
        displayNumber: z.number().int().positive().nullable(),
      }),
    )
    .min(1)
    .max(3),
  /** Largest straight-line distance between two stops of this run (0 for one stop). */
  spreadMeters: z.number().int().nonnegative(),
  /** Minutes until every stop is expected ready: 0 when all are ready, null when unknown. */
  waitMinutes: z.number().int().nonnegative().nullable(),
  /** One short line for staff, e.g. "same direction, 0.5 miles apart". */
  reason: z.string().min(1).max(200),
});
export type RouteSuggestion = z.infer<typeof RouteSuggestionSchema>;

/** GET /v1/dispatch/route-suggestions */
export const RouteSuggestionsResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('OFF') }),
  /** Turned on, but the shop's position is not set (or the setting is unreadable). */
  z.object({ status: z.literal('NOT_CONFIGURED') }),
  z.object({
    status: z.literal('OK'),
    asOf: z.iso.datetime(),
    suggestions: z.array(RouteSuggestionSchema).max(100),
    /** The dispatch board had more ready orders than it shows; these cover the shown ones. */
    truncated: z.boolean(),
  }),
]);
export type RouteSuggestionsResponse = z.infer<typeof RouteSuggestionsResponseSchema>;
