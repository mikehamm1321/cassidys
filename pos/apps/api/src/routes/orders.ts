import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  CreateOrderRequestSchema,
  FulfillmentStatusSchema,
  ReviseOrderRequestSchema,
  type OrderActor,
} from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * Orders (BLUEPRINT §11.2, M3-T01): create, read, list, revise with
 * optimistic concurrency. Submit / accept / cancel arrive with M3-T11 once the
 * lifecycle service (M3-T03) exists. POSTs need an Idempotency-Key (the
 * installed middleware enforces it) so a retried submit never duplicates an
 * order. Every route needs a staff session; creating needs ORDER_CREATE and
 * revising ORDER_EDIT (M3-T02); the actor recorded on events is that session.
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

const actorOf = (request: Parameters<typeof requireStaff>[0]): OrderActor => {
  const staff = requireStaff(request);
  return { deviceId: staff.deviceId, employeeId: staff.employee.id };
};

export const ordersRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const service = (): NonNullable<typeof app.orders> => {
    if (app.orders === undefined) {
      throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Orders need the hub database', {
        retryable: true,
      });
    }
    return app.orders;
  };

  app.post(
    '/orders',
    { config: { idempotency: {}, auth: { permission: 'ORDER_CREATE' } } },
    async (request, reply) => {
      const body = parseWith(CreateOrderRequestSchema, request.body, 'body');
      const snapshot = await service().create(body, actorOf(request));
      return reply.status(201).send(snapshot);
    },
  );

  app.get('/orders', { config: { auth: {} } }, async (request) => {
    const query = parseWith(ListQuerySchema, request.query, 'query');
    return { orders: await service().list({ statuses: query.status, limit: query.limit }) };
  });

  app.get('/orders/:id', { config: { auth: {} } }, async (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const snapshot = await service().get(id);
    if (snapshot === undefined) throw ApiError.notFound('Order');
    return snapshot;
  });

  app.post(
    '/orders/:id/revise',
    { config: { idempotency: {}, auth: { permission: 'ORDER_EDIT' } } },
    async (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(ReviseOrderRequestSchema, request.body, 'body');
      return service().revise(id, body, actorOf(request));
    },
  );

  done();
};
