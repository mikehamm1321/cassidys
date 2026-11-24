import {
  MenuDocumentSchema,
  SetItemAvailabilityResponseSchema,
  SetModifierAvailabilityResponseSchema,
  SetSizeAvailabilityResponseSchema,
  type MenuDocument,
  type SetItemAvailabilityResponse,
  type SetModifierAvailabilityResponse,
  type SetSizeAvailabilityResponse,
} from '@cassidys/contracts';
import { ApiError, request } from './request';

export interface PublishedMenu {
  menuVersionId: string;
  version: number;
  document: MenuDocument;
}

/** GET /v1/menu, validated against the shared schema (a mismatch means hub and terminal disagree). */
export async function getPublishedMenu(): Promise<PublishedMenu> {
  const res = await request<{ menuVersionId: string; version: number; document: unknown }>(
    'GET',
    '/v1/menu',
  );
  const parsed = MenuDocumentSchema.safeParse(res.document);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ApiError(
      0,
      'SCHEMA_MISMATCH',
      `The published menu does not match this terminal's menu format${
        first === undefined ? '' : ` (${first.path.map(String).join('.')}: ${first.message})`
      }`,
    );
  }
  return { menuVersionId: res.menuVersionId, version: res.version, document: parsed.data };
}

/**
 * POST /v1/menu/{items|modifiers|sizes}/:id/availability (M8-T08b, Q-80): mark an item, a
 * topping or a size sold out, or bring it back. Never queued: a stale 86 sent hours later
 * would be wrong, so a failure is shown. `overrideId` is a manager's PIN approval for a
 * terminal whose employee may not do it alone.
 */
async function setAvailability<T>(
  path: string,
  available: boolean,
  overrideId: string | undefined,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
): Promise<T> {
  const res = await request<unknown>('POST', path, {
    body: overrideId === undefined ? { available } : { available, overrideId },
    idempotent: true,
  });
  const parsed = schema.safeParse(res);
  if (!parsed.success) {
    throw new ApiError(
      0,
      'SCHEMA_MISMATCH',
      'The hub answered in a format this terminal does not know.',
    );
  }
  return parsed.data;
}

export function setItemAvailability(
  itemId: string,
  available: boolean,
  overrideId?: string,
): Promise<SetItemAvailabilityResponse> {
  return setAvailability(
    `/v1/menu/items/${encodeURIComponent(itemId)}/availability`,
    available,
    overrideId,
    SetItemAvailabilityResponseSchema,
  );
}

export function setModifierAvailability(
  modifierId: string,
  available: boolean,
  overrideId?: string,
): Promise<SetModifierAvailabilityResponse> {
  return setAvailability(
    `/v1/menu/modifiers/${encodeURIComponent(modifierId)}/availability`,
    available,
    overrideId,
    SetModifierAvailabilityResponseSchema,
  );
}

/** A size by its key ("large"): out on every item that comes in it. */
export function setSizeAvailability(
  sizeKey: string,
  available: boolean,
  overrideId?: string,
): Promise<SetSizeAvailabilityResponse> {
  return setAvailability(
    `/v1/menu/sizes/${encodeURIComponent(sizeKey)}/availability`,
    available,
    overrideId,
    SetSizeAvailabilityResponseSchema,
  );
}
