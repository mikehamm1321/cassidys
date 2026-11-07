import type { FastifyPluginCallback } from 'fastify';
import { ApiError } from '../errors';

/**
 * GET /v1/menu — the latest published menu for this hub's location
 * (BLUEPRINT §11.2). Clients cache it by `menuVersionId` and show it; they
 * never price from it (ADR-0004).
 */
export const menuRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get('/menu', async (_request, reply) => {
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
  done();
};
