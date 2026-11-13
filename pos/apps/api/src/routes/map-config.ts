import type { FastifyPluginCallback } from 'fastify';
import { MapConfigResponseSchema, type MapConfigResponse } from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { shopPosition } from '../customers/address-lookup';

export interface MapConfigRouteOptions {
  /** A public `pk.` token for the terminals' map, or none (`addressLookupFor`). */
  mapToken?: string | undefined;
}

/**
 * Wave 12 (w49, ADR-0016): GET /v1/map-config, what a terminal needs to draw the delivery
 * map. Any signed-in staff member on a paired terminal (the map shows nothing the screen
 * does not already show). The answer goes through the frozen contract, so only a public
 * token can ever leave: a secret one fails the schema and the map is simply off. Nothing
 * here logs; the reply body is never logged by the hub.
 */
export const mapConfigRoutes: FastifyPluginCallback<MapConfigRouteOptions> = (
  app,
  options,
  done,
) => {
  app.get('/map-config', { config: { auth: {} } }, async (request): Promise<MapConfigResponse> => {
    requireStaff(request);
    const token = options.mapToken;
    const map = MapConfigResponseSchema.shape.map.safeParse(
      token === undefined ? null : { provider: 'mapbox', publicToken: token },
    );
    const position = await shopPosition(app);
    // Only the two numbers, so an odd stored setting cannot break the map for everyone.
    const shop = MapConfigResponseSchema.shape.shop.safeParse(
      position ? { latitude: position.latitude, longitude: position.longitude } : null,
    );
    return MapConfigResponseSchema.parse({
      map: map.success ? map.data : null,
      shop: shop.success ? shop.data : null,
    });
  });
  done();
};
