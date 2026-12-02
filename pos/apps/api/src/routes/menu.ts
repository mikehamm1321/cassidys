import type { FastifyPluginCallback } from 'fastify';
import { buildAiMenu } from '@cassidys/pricing';
import { ApiError } from '../errors';

/** If-None-Match: `*`, or a comma list of tags, weak (`W/`) or strong (RFC 9110 weak comparison). */
export function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const tags = (Array.isArray(header) ? header.join(',') : header)
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''));
  return tags.includes('*') || tags.includes(etag);
}

/**
 * GET /v1/menu — the latest published menu for this hub's location
 * (BLUEPRINT §11.2). Clients cache it by `menuVersionId` and show it; they
 * never price from it (ADR-0004).
 */
export const menuRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get('/menu', { config: { public: true } }, async (_request, reply) => {
    const published = await app.menuSource.latest(app.locationId);
    if (published === undefined) {
      throw new ApiError(
        503,
        'MENU_NOT_PUBLISHED',
        'No menu has been published for this location yet',
        {
          retryable: true,
        },
      );
    }
    void reply.header('cache-control', 'no-cache');
    void reply.header('etag', `"${published.checksum}"`);
    return {
      menuVersionId: published.id,
      version: published.version,
      publishedAt: published.publishedAt,
      checksum: published.checksum,
      document: published.document,
    };
  });
  /**
   * GET /v1/integrations/ai/menu-schema (M7-T01): the published menu as the AI phone
   * agent reads it. Open like /v1/menu (published data only; order creation for the
   * agent gets a scoped integration key in M7-T03). The agent caches it by ETag and
   * gets 304 while the menu is unchanged.
   */
  app.get('/integrations/ai/menu-schema', { config: { public: true } }, async (request, reply) => {
    const published = await app.menuSource.latest(app.locationId);
    if (published === undefined) {
      throw new ApiError(
        503,
        'MENU_NOT_PUBLISHED',
        'No menu has been published for this location yet',
        {
          retryable: true,
        },
      );
    }
    // The version id is part of the tag: republishing an identical document gives a new
    // menuVersionId that carts must pin, so the agent must not keep the old one.
    const etag = `"ai-menu-v1-${published.id}-${published.checksum}"`;
    void reply.header('cache-control', 'no-cache');
    void reply.header('etag', etag);
    if (matchesEtag(request.headers['if-none-match'], etag)) return reply.status(304).send();
    return buildAiMenu(published.document, {
      menuVersionId: published.id,
      version: published.version,
      publishedAt: new Date(published.publishedAt).toISOString(),
    });
  });
  done();
};
