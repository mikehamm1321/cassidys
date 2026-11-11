import type { FastifyPluginCallback } from 'fastify';
import { ApiError } from '../errors';

/**
 * M8-T08b seam (worker w17 fills this): POST /v1/menu/items/:itemId/availability, the
 * one-tap "Sold out". Owners and managers only (MENU_PUBLISH, Q-64). Until it is built the
 * route answers 501 so nothing can mistake the stub for a working button.
 */
export const itemAvailabilityRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.post(
    '/menu/items/:itemId/availability',
    { config: { auth: { permission: 'MENU_PUBLISH' } } },
    () => {
      throw new ApiError(501, 'NOT_BUILT', 'Marking an item sold out is not built yet');
    },
  );
  done();
};
