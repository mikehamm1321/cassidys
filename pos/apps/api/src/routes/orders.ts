import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CancelOrderRequestSchema,
  ChannelSchema,
  CreateOrderRequestSchema,
  FulfillmentActionRequestSchema,
  FulfillmentStatusSchema,
  ReviseOrderRequestSchema,
  SubmitOrderRequestSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { commandContext } from '../orders/command-context';
import { replanQuietly } from './dispatch-plan';

/**
 * Orders (BLUEPRINT §11.2; M3-T01/T03/T04): create, read, list, revise,
 * submit, cancel and move through fulfillment, with optimistic concurrency.
 * Every route needs a staff session on a paired device; POSTs need an
 * Idempotency-Key so a retried submit never duplicates an order or a number.
 * Creating and submitting need ORDER_CREATE, revising ORDER_EDIT; the
 * service checks the finer rules (void after send, cancel, kitchen steps) and
 * accepts a manager override where Q-07 allows one.
 */
const ParamsSchema = z.object({ id: z.uuid() });
const ListQuerySchema = z.object({
  scheduled: z.enum(['ONLY', 'NONE']).optional(),
  status: z
    .string()
    .optional()
    .transform((s) => (s === undefined || s === '' ? [] : s.split(',')))
    .pipe(z.array(FulfillmentStatusSchema)),
  channel: ChannelSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ordersRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const mayViewCustomer = (request: FastifyRequest) =>
    requireStaff(request).permissions.includes('CUSTOMER_VIEW');
  const scope = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return `orders:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${String(mayViewCustomer(request))}:${request.method}:${request.routeOptions.url ?? ''}`;
  };
  const visible = (snapshot: OrderSnapshot, request: FastifyRequest): OrderSnapshot => {
    if (mayViewCustomer(request)) return snapshot;
    const { customer: _private, delivery: _privateLocation, ...publicSnapshot } = snapshot;
    return publicSnapshot;
  };
  /**
   * Backlog 19: a command that can change whether an order is delivered, or when, runs the
   * delivery planner at once (after its own write committed), so the board and the drivers'
   * phones show the new plan now rather than at the next timer pass. A draft is never on a
   * plan; a pickup or dine-in only matters when it was a delivery a moment ago, which a
   * revise can do and the snapshot after it cannot show. `replanQuietly` never fails the
   * command and logs only an error's name and code.
   */
  const kickPlanner = async (snapshot: OrderSnapshot, typeMayHaveChanged = false) => {
    if (snapshot.fulfillmentStatus === 'DRAFT') return;
    if (snapshot.fulfillment.type !== 'DELIVERY' && !typeMayHaveChanged) return;
    await replanQuietly(app);
  };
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
    { config: { idempotency: { scope }, auth: { permission: 'ORDER_CREATE' } } },
    async (request, reply) => {
      const body = parseWith(CreateOrderRequestSchema, request.body, 'body');
      const snapshot = await service().create(body, requireStaff(request));
      return reply.status(201).send(visible(snapshot, request));
    },
  );

  app.get('/orders', { config: { auth: {} } }, async (request) => {
    const query = parseWith(ListQuerySchema, request.query, 'query');
    return {
      orders: await service().list({
        statuses: query.status,
        limit: query.limit,
        ...(query.scheduled ? { scheduled: query.scheduled } : {}),
        ...(query.channel ? { channel: query.channel } : {}),
      }),
    };
  });

  app.get('/orders/:id', { config: { auth: {} } }, async (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const snapshot = await service().get(id);
    if (snapshot === undefined) throw ApiError.notFound('Order');
    return visible(snapshot, request);
  });

  app.post(
    '/orders/:id/revise',
    { config: { idempotency: { scope }, auth: { permission: 'ORDER_EDIT' } } },
    async (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(ReviseOrderRequestSchema, request.body, 'body');
      const saved = await service().revise(
        id,
        body,
        requireStaff(request),
        commandContext(request),
      );
      await kickPlanner(
        saved,
        body.events.some((e) => e.type === 'FulfillmentSet'),
      );
      return visible(saved, request);
    },
  );

  app.post(
    '/orders/:id/submit',
    { config: { idempotency: { scope }, auth: { permission: 'ORDER_CREATE' } } },
    async (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(SubmitOrderRequestSchema, request.body, 'body');
      const saved = await service().submit(
        id,
        body,
        requireStaff(request),
        commandContext(request),
      );
      await kickPlanner(saved);
      return visible(saved, request);
    },
  );

  app.post(
    '/orders/:id/cancel',
    { config: { idempotency: { scope }, auth: {} } },
    async (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(CancelOrderRequestSchema, request.body, 'body');
      const saved = await service().cancel(
        id,
        body,
        requireStaff(request),
        commandContext(request),
      );
      await kickPlanner(saved);
      return visible(saved, request);
    },
  );

  app.post(
    '/orders/:id/fulfillment',
    { config: { idempotency: { scope }, auth: {} } },
    async (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(FulfillmentActionRequestSchema, request.body, 'body');
      const saved = await service().fulfillment(
        id,
        body,
        requireStaff(request),
        commandContext(request),
      );
      await kickPlanner(saved);
      return visible(saved, request);
    },
  );

  done();
};
