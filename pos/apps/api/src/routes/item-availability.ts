import type { FastifyPluginCallback } from 'fastify';
import {
  ItemAvailabilityParamsSchema,
  SetItemAvailabilityRequestSchema,
  type SetItemAvailabilityResponse,
} from '@cassidys/contracts';
import { ItemAvailabilityError, setItemAvailability } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M8-T08b: POST /v1/menu/items/:itemId/availability, the one-tap "Sold out" (and back).
 * Owners and managers only (MENU_PUBLISH, Q-64). It publishes the latest published menu with
 * that one item's flag changed, so terminals, the AI phone menu and the website pick it up
 * the way they pick up any publish; half-finished draft edits stay unpublished.
 */
export const itemAvailabilityRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.post(
    '/menu/items/:itemId/availability',
    {
      config: {
        idempotency: { scope: 'POST /v1/menu/items/:itemId/availability' },
        auth: { permission: 'MENU_PUBLISH' },
      },
    },
    async (request): Promise<SetItemAvailabilityResponse> => {
      const { itemId } = parseWith(ItemAvailabilityParamsSchema, request.params, 'params');
      const body = parseWith(SetItemAvailabilityRequestSchema, request.body, 'body');
      if (app.db === undefined)
        throw ApiError.unavailable('Selling out an item needs the hub database');
      const staff = requireStaff(request);
      try {
        return await setItemAvailability(
          app.db,
          app.locationId,
          {
            itemId,
            available: body.available,
            actorId: staff.employee.id,
            deviceId: staff.deviceId,
            requestId: request.id,
          },
          { clock: app.clock, idGen: app.idGen },
        );
      } catch (error) {
        if (error instanceof ItemAvailabilityError) {
          if (error.kind === 'ITEM_NOT_FOUND') {
            throw new ApiError(404, 'ITEM_NOT_FOUND', 'That item is not on the menu', {
              path: 'itemId',
            });
          }
          throw ApiError.conflict('MENU_NOT_PUBLISHED', 'There is no published menu yet');
        }
        throw error;
      }
    },
  );
  done();
};
