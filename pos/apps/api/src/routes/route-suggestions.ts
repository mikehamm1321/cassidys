import type { FastifyPluginCallback } from 'fastify';
import {
  RouteSuggestionSettingsSchema,
  RouteSuggestionsResponseSchema,
  type MenuDocument,
  type RouteSuggestionsResponse,
} from '@cassidys/contracts';
import { DispatchQueries } from '@cassidys/database';
import { suggestRoutes } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError } from '../errors';

/**
 * Where the shop is, when nobody has entered it: the centre of the first delivery zone drawn
 * as a circle (those are measured from the shop). Other shapes say nothing about it.
 */
export function shopFromZones(
  zones: MenuDocument['delivery']['zones'] | undefined,
): { latitude: number; longitude: number } | undefined {
  for (const zone of zones ?? [])
    if (zone.shape?.kind === 'RADIUS_MILES' && zone.shape.center) return zone.shape.center;
  return undefined;
}

/**
 * M5-T13: which ready deliveries could go out together, and in what drop order. Read-only and
 * computed from the dispatch board on every request; nothing is stored, and nothing here can
 * assign an order. The board treats any failure as "no suggestions" and works as before.
 */
export const routeSuggestionRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.get(
    '/dispatch/route-suggestions',
    { config: { auth: { permission: 'DELIVERY_DISPATCH' } } },
    async (request): Promise<RouteSuggestionsResponse> => {
      // The same rights as reading the dispatch board: suggestions are built from its orders.
      const staff = requireStaff(request);
      if (
        !staff.permissions.includes('DELIVERY_RUN_MANAGE') ||
        !staff.permissions.includes('CUSTOMER_VIEW')
      )
        throw new ApiError(
          403,
          'PERMISSION_DENIED',
          'Dispatch management and customer access are required',
        );
      const db = app.db;
      if (!db) throw ApiError.unavailable('Route suggestions need the hub database');
      try {
        const location = await db
          .selectFrom('locations')
          .select('settings')
          .where('id', '=', app.locationId)
          .executeTakeFirst();
        const stored = location?.settings['routeSuggestions'] ?? {};
        const parsed = RouteSuggestionSettingsSchema.safeParse(stored);
        if (parsed.success && !parsed.data.enabled) return { status: 'OFF' };
        if (!parsed.success) return { status: 'NOT_CONFIGURED' };
        const settings = parsed.data;
        // The shop's own setting first; otherwise the point its delivery circle is drawn around.
        const shop =
          settings.shop ??
          shopFromZones((await app.menuSource.latest(app.locationId))?.document.delivery.zones);
        if (!shop) return { status: 'NOT_CONFIGURED' };

        const board = await new DispatchQueries(db, app.clock).board(app.locationId);
        const ids = board.readyOrders.map((o) => o.id);
        const placed = new Map(
          ids.length
            ? (
                await db
                  .selectFrom('orders')
                  .select(['id', 'created_at'])
                  .where('location_id', '=', app.locationId)
                  .where('id', 'in', ids)
                  .execute()
              ).map((row) => [row.id, row.created_at])
            : [],
        );
        const runs = suggestRoutes({
          shop,
          now: app.clock.now(),
          settings,
          // The board lists only orders that are ready and not on a run, so every one is ready.
          orders: board.readyOrders.map((o) => ({
            id: o.id,
            displayNumber: o.displayNumber,
            position: o.location?.status === 'MATCH' ? o.location.coordinates : null,
            promisedAt: o.promisedAt ? new Date(o.promisedAt) : null,
            placedAt: placed.get(o.id) ?? null,
            ready: true,
            readyAt: null,
          })),
        });
        const byId = new Map(board.readyOrders.map((o) => [o.id, o]));
        return RouteSuggestionsResponseSchema.parse({
          status: 'OK',
          asOf: board.asOf,
          truncated: board.truncated.orders,
          suggestions: runs.map((r) => ({
            kind: r.kind,
            spreadMeters: r.spreadMeters,
            waitMinutes: r.waitMinutes,
            reason: r.reason,
            stops: r.orderIds.map((orderId) => {
              const order = byId.get(orderId);
              if (!order) throw new Error('Suggested order is not on the board');
              return { orderId, revision: order.revision, displayNumber: order.displayNumber };
            }),
          })),
        });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        // Diagnostics can contain addresses or positions; keep them out of responses and logs.
        throw new ApiError(
          503,
          'ROUTE_SUGGESTIONS_UNAVAILABLE',
          'Route suggestions are temporarily unavailable',
          { retryable: true },
        );
      }
    },
  );
  done();
};
