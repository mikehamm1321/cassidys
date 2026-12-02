import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { DeliveryPreviewRequestSchema, type OrderSnapshot } from '@cassidys/contracts';
import { CustomerStore, PgGeocodeCache } from '@cassidys/database';
import type { Geocoder } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { GeocodingService } from '../customers/geocoding';
import { ApiError, parseWith } from '../errors';
import { prepareDeliveryPreview } from '../orders/delivery';

export const deliveryRoutes: FastifyPluginCallback<{ provider?: Geocoder | undefined }> = (
  app,
  options,
  done,
) => {
  let resolver: GeocodingService | undefined;
  app.post(
    '/orders/:id/delivery-preview',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request) => {
      if (!requireStaff(request).permissions.includes('ORDER_EDIT'))
        throw ApiError.forbidden('Order edit permission is required');
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const { expectedRevision } = parseWith(DeliveryPreviewRequestSchema, request.body, 'body');
      if (!app.orders || !app.db)
        throw new ApiError(503, 'DELIVERY_UNAVAILABLE', 'Delivery lookup needs the hub database', {
          retryable: true,
        });
      const orders = app.orders,
        customers = new CustomerStore(app.db, app.clock, app.idGen);
      const current = async () => {
        const order = await orders.get(id);
        if (!order) throw ApiError.notFound('Order');
        if (order.revision !== expectedRevision)
          throw ApiError.conflict(
            'ORDER_REVISION_CONFLICT',
            'The order changed; reload before checking delivery',
          );
        if (order.fulfillmentStatus !== 'DRAFT')
          throw ApiError.conflict(
            'DELIVERY_DRAFT_REQUIRED',
            'Delivery preview requires a draft order',
          );
        return order;
      };
      const checkCustomer = async (order: OrderSnapshot) => {
        if (!order.customer) return;
        const customer = await customers.get(app.locationId, order.customer.customerId);
        if (!customer) throw ApiError.notFound('Customer');
        if (customer.version !== order.customer.customerVersion)
          throw ApiError.conflict(
            'CUSTOMER_VERSION_CONFLICT',
            'Customer changed; select the current profile before checking delivery',
          );
      };
      try {
        const order = await current();
        await checkCustomer(order);
        const menu = await app.menuSource.byId(order.menuVersionId);
        if (menu?.document.locationId !== app.locationId) throw ApiError.notFound('Menu version');
        resolver ??= new GeocodingService({
          cache: new PgGeocodeCache(app.db, app.locationId),
          clock: app.clock,
          provider: options.provider,
        });
        const geocoding = resolver;
        const result = await prepareDeliveryPreview({
          order,
          menu,
          clock: app.clock,
          timeZone: app.location.timeZone,
          // The same rule as saving the order (wave 21): a special is judged at its start.
          comboWindowAt: orders.comboWindowAt(order, order.createdAt, app.clock.now()),
          locate: (address) => geocoding.locate(address),
        });
        // External lookup can outlive a customer edit or another terminal's order revision.
        await checkCustomer(await current());
        return result;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(
          503,
          'DELIVERY_UNAVAILABLE',
          'Delivery lookup is temporarily unavailable',
          { retryable: true },
        );
      }
    },
  );
  done();
};
