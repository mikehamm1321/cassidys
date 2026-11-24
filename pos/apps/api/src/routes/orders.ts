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
import { TenderStore, type CancelAfterSaleRefusal } from '@cassidys/database';
import { requireStaff, type StaffPrincipal } from '../auth';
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
/** Q-81: each refusal of a cancel after the sale, in plain words for the terminal. */
const CANCEL_REFUSALS: Record<CancelAfterSaleRefusal, [string, string]> = {
  DAY_CLOSED: [
    'ORDER_DAY_CLOSED',
    "This order's business day is closed, so the sale stays on that day. Record the money given back as a refund on the payment record: it is recorded on today.",
  ],
  ON_RUN: [
    'ORDER_ON_ACTIVE_RUN',
    "This delivery is on a driver's run that is still out. While the run is out, the driver reports a problem on the stop and a manager cancels it from the run; once the driver is back, cancel it here.",
  ],
  DRIVER_CASH: [
    'ORDER_HOLDS_DRIVER_CASH',
    'A driver collected cash on this order and has not been cashed out yet. Cash the driver out first, then cancel the order and give the money back from the drawer.',
  ],
  CARD_READER: [
    'ORDER_CARD_READER_PAYMENT',
    'This order was paid on the POS card reader. That payment cannot be undone here, so the order cannot be cancelled here.',
  ],
  REFUNDED: [
    'ORDER_ALREADY_REFUNDED',
    'A refund is already recorded on this order. Record anything more given back as another refund; the order stays as it is.',
  ],
  CORRECTED: [
    'ORDER_PAYMENT_CORRECTED',
    'A payment on this order was changed between Cash and Credit. Record the money given back as a refund instead; the order stays as it is.',
  ],
};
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
  /**
   * ADR-0019: right after a cancel is saved (before the sale or after it), the hub puts back
   * every payment by customer credit still standing on the order, in the name of the person
   * who cancelled: nothing is handed over a counter, so nothing waits for a person. It never
   * fails the cancel. A credit that could not be put back stays on the order's Payment sheet
   * and holds the day's close like any money on a cancelled order; only how many and what
   * kind of failure is logged, never the order or the customer.
   */
  const creditReturn = (request: FastifyRequest) => {
    let returned = 0;
    return {
      afterCancel: async (cancelled: OrderSnapshot, principal: StaffPrincipal): Promise<void> => {
        const db = app.db;
        if (db === undefined) return;
        try {
          const out = await new TenderStore(db, app.clock, app.idGen).returnCreditAfterCancel(
            app.locationId,
            cancelled.id,
            { employeeId: principal.employee.id, deviceId: principal.deviceId },
          );
          returned = out.returned.length;
          if (out.failed.length > 0)
            request.log.warn(
              { failed: out.failed.length, reasons: [...new Set(out.failed.map((f) => f.reason))] },
              'customer credit was not put back after the cancel',
            );
        } catch (error) {
          request.log.warn(
            { reason: error instanceof Error ? error.name : 'ERROR' },
            'customer credit was not put back after the cancel',
          );
        }
      },
      /** The order as it stands once credit went back (each return is a new revision). */
      latest: async (saved: OrderSnapshot): Promise<OrderSnapshot> =>
        returned === 0 ? saved : ((await service().get(saved.id)) ?? saved),
    };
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
      const credit = creditReturn(request);
      const saved = await service().cancel(
        id,
        body,
        requireStaff(request),
        commandContext(request),
        { afterCancel: credit.afterCancel },
      );
      await kickPlanner(saved);
      return visible(await credit.latest(saved), request);
    },
  );

  /**
   * Q-81 (owner, 2026-11-22): re-open and cancel an order that has left the shop or is
   * completed, with a manager's approval and a reason. The hub refuses it when the order's
   * day is closed, its run is still out, or a payment on it could not be undone next.
   */
  app.post(
    '/orders/:id/cancel-after-sale',
    { config: { idempotency: { scope }, auth: {} } },
    async (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(CancelOrderRequestSchema, request.body, 'body');
      const db = app.db;
      if (db === undefined) throw ApiError.unavailable('Cancelling needs the hub database');
      const staff = requireStaff(request);
      const credit = creditReturn(request);
      const saved = await service().cancelAfterSale(id, body, staff, commandContext(request), {
        afterCancel: credit.afterCancel,
        refuse: async (current) => {
          const refusal = await new TenderStore(db, app.clock, app.idGen).cancelAfterSaleRefusal(
            app.locationId,
            current.id,
            current.businessDate,
          );
          if (refusal !== null) throw ApiError.conflict(...CANCEL_REFUSALS[refusal]);
        },
        approverOf: async (overrideId) =>
          (
            await db
              .selectFrom('manager_overrides')
              .select('approved_by_employee_id')
              .where('id', '=', overrideId)
              .where('location_id', '=', app.locationId)
              .where('consumed_at', 'is', null)
              .executeTakeFirst()
          )?.approved_by_employee_id,
      });
      // The cancel's own event and revision, found by its kind (an order has one at most),
      // not by the order's revision now: a return of customer credit right after the cancel
      // (ADR-0019) moves the order on, so a replay of this request finds it further along.
      const cancelled = (await service().events(id)).findLast(
        (e) => e.event.type === 'OrderCancelledAfterSale',
      );
      const last = cancelled?.revision ?? saved.revision;
      const event = cancelled?.event;
      // The order event is the durable record; this row puts it in the back-office audit log.
      if (event?.type === 'OrderCancelledAfterSale')
        try {
          await db
            .insertInto('audit_logs')
            .values({
              id: app.idGen.next(),
              location_id: app.locationId,
              actor_employee_id: staff.employee.id,
              device_id: staff.deviceId,
              action: 'ORDER_CANCELLED_AFTER_SALE',
              target_type: 'order',
              target_id: id,
              reason: event.reason,
              details: JSON.stringify({
                from: event.from,
                approvedBy: event.approvedBy,
                overrideId: body.overrideId ?? null,
                revision: last,
              }),
              request_id: null,
            })
            .execute();
        } catch (error) {
          request.log.warn(
            { reason: error instanceof Error ? error.name : 'ERROR' },
            'cancel after sale was not written to the audit log',
          );
        }
      await kickPlanner(saved);
      return visible(await credit.latest(saved), request);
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
