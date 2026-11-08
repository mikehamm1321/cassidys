import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { RepeatPreviewRequestSchema } from '@cassidys/contracts';
import { CustomerOrderHistoryStore, CustomerStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

const params = z.object({ id: z.uuid() });
const historyQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    beforeCreatedAt: z.iso.datetime().optional(),
    beforeId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.beforeCreatedAt) === Boolean(value.beforeId),
    'Supply both cursor fields',
  );
export const orderHistoryRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get(
    '/customers/:id/orders',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request) => {
      const { id } = parseWith(params, request.params, 'params');
      const query = parseWith(historyQuery, request.query, 'query');
      if (!app.db)
        throw new ApiError(
          503,
          'CUSTOMERS_UNAVAILABLE',
          'Customer history needs the hub database',
          { retryable: true },
        );
      try {
        const customer = await new CustomerStore(app.db, app.clock, app.idGen).get(
          app.locationId,
          id,
        );
        if (!customer) throw ApiError.notFound('Customer');
        return await new CustomerOrderHistoryStore(app.db).list(
          app.locationId,
          id,
          query.limit,
          query.beforeCreatedAt && query.beforeId
            ? { createdAt: query.beforeCreatedAt, id: query.beforeId }
            : undefined,
        );
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(
          503,
          'CUSTOMERS_UNAVAILABLE',
          'Customer history is temporarily unavailable',
          { retryable: true },
        );
      }
    },
  );
  app.post(
    '/orders/:id/repeat-preview',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request) => {
      const { id } = parseWith(params, request.params, 'params');
      const body = parseWith(RepeatPreviewRequestSchema, request.body, 'body');
      if (!app.orders)
        throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Order history needs the hub database', {
          retryable: true,
        });
      return app.orders.repeatPreview(id, body, requireStaff(request));
    },
  );
  done();
};
