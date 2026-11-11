import { z } from 'zod';
import { MenuIdSchema } from './menu';

/**
 * M8-T08b: one tap marks an item sold out everywhere (POS, AI phone menu, website) and one
 * tap brings it back, without publishing anything else that is in the menu draft.
 *
 * `POST /v1/menu/items/:itemId/availability`, header `idempotency-key`, permission
 * `MENU_PUBLISH` (Q-64: owners and managers only).
 *  - 200 with the answer below. Already in that state: `changed: false`, the current
 *    version is returned, no new version and no audit row.
 *  - 404 `ITEM_NOT_FOUND`: the item is not in the published menu.
 *  - 409 `MENU_NOT_PUBLISHED`: the shop has no published menu yet.
 */
export const ItemAvailabilityParamsSchema = z.object({ itemId: MenuIdSchema }).strict();
export type ItemAvailabilityParams = z.infer<typeof ItemAvailabilityParamsSchema>;

export const SetItemAvailabilityRequestSchema = z.object({ available: z.boolean() }).strict();
export type SetItemAvailabilityRequest = z.infer<typeof SetItemAvailabilityRequestSchema>;

export const SetItemAvailabilityResponseSchema = z
  .object({
    itemId: MenuIdSchema,
    /** The item's state after the call. */
    available: z.boolean(),
    /** The published menu version that now holds this state. */
    menuVersionId: z.uuid(),
    version: z.number().int().min(1),
    /** False when the item was already in that state: nothing was published or audited. */
    changed: z.boolean(),
  })
  .strict();
export type SetItemAvailabilityResponse = z.infer<typeof SetItemAvailabilityResponseSchema>;

export const ITEM_AVAILABILITY_ERROR_CODES = ['ITEM_NOT_FOUND', 'MENU_NOT_PUBLISHED'] as const;
export type ItemAvailabilityErrorCode = (typeof ITEM_AVAILABILITY_ERROR_CODES)[number];
