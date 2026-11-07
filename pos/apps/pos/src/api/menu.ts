import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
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
