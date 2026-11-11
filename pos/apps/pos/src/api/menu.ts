import {
  MenuDocumentSchema,
  SetItemAvailabilityResponseSchema,
  type MenuDocument,
  type SetItemAvailabilityResponse,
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
 * POST /v1/menu/items/:itemId/availability (M8-T08b): mark an item sold out, or bring it
 * back. Never queued: a stale 86 sent hours later would be wrong, so a failure is shown.
 */
export async function setItemAvailability(
  itemId: string,
  available: boolean,
): Promise<SetItemAvailabilityResponse> {
  const res = await request<unknown>(
    'POST',
    `/v1/menu/items/${encodeURIComponent(itemId)}/availability`,
    { body: { available }, idempotent: true },
  );
  const parsed = SetItemAvailabilityResponseSchema.safeParse(res);
  if (!parsed.success) {
    throw new ApiError(
      0,
      'SCHEMA_MISMATCH',
      'The hub answered in a format this terminal does not know.',
    );
  }
  return parsed.data;
}
