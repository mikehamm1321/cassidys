import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  CreateOrderRequestSchema,
  FulfillmentStatusSchema,
  ReviseOrderRequestSchema,
} from '@cassidys/contracts';
import { ApiError, parseWith } from '../errors';

/**
 * Orders (BLUEPRINT §11.2, M3-T01): create, read, list, revise with
 * optimistic concurrency. Submit / accept / cancel arrive with M3-T11 once the
 * lifecycle service (M3-T03) exists. POSTs need an Idempotency-Key (the
 * installed middleware enforces it) so a retried submit never duplicates an
 * order.
 */
const ParamsSchema = z.object({ id: z.uuid() });
const ListQuerySchema = z.object({
  status: z
    .string()
    .optional()
    .transform((s) => (s === undefined || s === '' ? [] : s.split(',')))
    .pipe(z.array(FulfillmentStatusSchema)),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ordersRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const service = (): NonNullable<typeof app.orders> => {
    if (app.orders === undefined) {
      throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Orders need the hub database', {
        retryable: true,
      });
    }
    return app.orders;
  };

  app.post('/orders', { config: { idempotency: {} } }, async (request, reply) => {
    const body = parseWith(CreateOrderRequestSchema, request.body, 'body');
    const snapshot = await service().create(body);
    return reply.status(201).send(snapshot);
  });

  app.get('/orders', async (request) => {
    const query = parseWith(ListQuerySchema, request.query, 'query');
    return { orders: await service().list({ statuses: query.status, limit: query.limit }) };
  });

  app.get('/orders/:id', async (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const snapshot = await service().get(id);
    if (snapshot === undefined) throw ApiError.notFound('Order');
    return snapshot;
  });

  app.post('/orders/:id/revise', { config: { idempotency: {} } }, async (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const body = parseWith(ReviseOrderRequestSchema, request.body, 'body');
    return service().revise(id, body);
  });

  done();
};
