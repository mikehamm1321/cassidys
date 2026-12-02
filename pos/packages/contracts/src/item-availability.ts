import { z } from 'zod';
import { MenuIdSchema, type MenuDocument } from './menu';

/**
 * M8-T08b: one tap marks an item sold out everywhere (POS, AI phone menu, website) and one
 * tap brings it back, without publishing anything else that is in the menu draft. Q-80
 * (owner, 2026-11-22) adds the same tap for a topping and for a size, "but make sure only
 * the manager can do it".
 *
 * `POST /v1/menu/items/:itemId/availability`, `POST /v1/menu/modifiers/:modifierId/availability`
 * and `POST /v1/menu/sizes/:sizeKey/availability`, header `idempotency-key`. Needs
 * `MENU_PUBLISH` (owners and managers, Q-64), or `overrideId`: a manager's PIN approval for
 * MENU_PUBLISH asked from this session for exactly this change (the 403 names the
 * `challenge`), spent by the call.
 *  - 200 with the answer below. Already in that state: `changed: false`, the current
 *    version is returned, no new version and no audit row.
 *  - 403 `PERMISSION_DENIED` (`details.overridable`, `details.challenge`): a manager is needed.
 *  - 403 `APPROVAL_SPENT`: the approval was used, expired, or is for another change.
 *  - 404 `ITEM_NOT_FOUND` / `MODIFIER_NOT_FOUND` / `SIZE_NOT_FOUND`: not in the published menu.
 *  - 422 `SIZE_NOT_PIZZA`: marking out a size no pizza comes in (`regular`: every drink and
 *    side). Bringing one back is still accepted, so an older mark can be undone.
 *  A size tap marks what it turns off (`soldOutByTap`) and "back" brings back the marked ones
 *  only (R-89): a size turned off for one item in the back office stays off. With nothing to
 *  do the answer is `changed: false` and `available` is how the size stands.
 *  - 409 `MENU_NOT_PUBLISHED`: the shop has no published menu yet.
 */
export const ItemAvailabilityParamsSchema = z.object({ itemId: MenuIdSchema }).strict();
export type ItemAvailabilityParams = z.infer<typeof ItemAvailabilityParamsSchema>;

export const ModifierAvailabilityParamsSchema = z.object({ modifierId: MenuIdSchema }).strict();
export type ModifierAvailabilityParams = z.infer<typeof ModifierAvailabilityParamsSchema>;

/** A size is named by its size key (`large`): the tap covers every item that comes in it. */
export const SizeAvailabilityParamsSchema = z.object({ sizeKey: MenuIdSchema }).strict();
export type SizeAvailabilityParams = z.infer<typeof SizeAvailabilityParamsSchema>;

export const SetItemAvailabilityRequestSchema = z
  .object({
    available: z.boolean(),
    /** A manager's approval (POST /v1/auth/override) when the session lacks MENU_PUBLISH. */
    overrideId: z.uuid().optional(),
  })
  .strict();
export type SetItemAvailabilityRequest = z.infer<typeof SetItemAvailabilityRequestSchema>;
/** Toppings and sizes take the same body. */
export const SetAvailabilityRequestSchema = SetItemAvailabilityRequestSchema;
export type SetAvailabilityRequest = SetItemAvailabilityRequest;

const answer = {
  /** The state after the call. */
  available: z.boolean(),
  /** The published menu version that now holds this state. */
  menuVersionId: z.uuid(),
  version: z.number().int().min(1),
  /** False when it was already in that state: nothing was published or audited. */
  changed: z.boolean(),
};

export const SetItemAvailabilityResponseSchema = z
  .object({ itemId: MenuIdSchema, ...answer })
  .strict();
export type SetItemAvailabilityResponse = z.infer<typeof SetItemAvailabilityResponseSchema>;

export const SetModifierAvailabilityResponseSchema = z
  .object({ modifierId: MenuIdSchema, ...answer })
  .strict();
export type SetModifierAvailabilityResponse = z.infer<typeof SetModifierAvailabilityResponseSchema>;

export const SetSizeAvailabilityResponseSchema = z
  .object({
    sizeKey: MenuIdSchema,
    ...answer,
    /** The items that come in this size (one turned off in the back office keeps its own setting; R-89). */
    itemIds: z.array(MenuIdSchema),
  })
  .strict();
export type SetSizeAvailabilityResponse = z.infer<typeof SetSizeAvailabilityResponseSchema>;

/**
 * The sizes a one-tap sold out may name: one some active pizza comes in. The POS sheet lists
 * these and the hub refuses any other, so a size marked out can always be brought back from
 * the POS.
 */
export function tappableSizeKeys(menu: Pick<MenuDocument, 'items'>): Set<string> {
  return new Set(
    menu.items
      .filter((i) => i.active && i.kind === 'PIZZA')
      .flatMap((i) => i.variants.map((v) => v.sizeKey)),
  );
}

export const ITEM_AVAILABILITY_ERROR_CODES = [
  'ITEM_NOT_FOUND',
  'MODIFIER_NOT_FOUND',
  'SIZE_NOT_FOUND',
  'SIZE_NOT_PIZZA',
  'MENU_NOT_PUBLISHED',
  'APPROVAL_SPENT',
] as const;
export type ItemAvailabilityErrorCode = (typeof ITEM_AVAILABILITY_ERROR_CODES)[number];
