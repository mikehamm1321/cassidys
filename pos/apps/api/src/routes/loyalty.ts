import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  LoyaltyAdjustRequestSchema,
  LoyaltySettingsSchema,
  type LoyaltyAccount,
  type LoyaltySettings,
  type LoyaltySettleResult,
  type Permission,
} from '@cassidys/contracts';
import { LoyaltyError, LoyaltyStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { claimedRequestKey } from '../idempotency';
import { ApiError, parseWith } from '../errors';

/**
 * M8-T10a loyalty points: a ledger only (no redemption yet).
 *
 * - Balance and history: anyone who reads customers (CUSTOMER_VIEW).
 * - Join and leave: anyone who edits customers (CUSTOMER_EDIT); the customer's yes is
 *   recorded with who recorded it and when.
 * - Corrections, the settings and settling one order by hand: the owner and managers
 *   (CUSTOMER_PRIVACY, the right they already hold for customer data). A cashier cannot.
 *
 * Points are settled by the hub's sweep (below) or by hand; nothing in order or payment
 * handling calls this, so earning points can never hold up or change a sale.
 */
const SWEEP_EVERY_MS = 15 * 60_000;
const SWEEP_FIRST_MS = 60_000;
/** The sweep looks back this far, so an order completed while the hub was off still earns. */
const SWEEP_WINDOW_MS = 7 * 86_400_000;

/** The right a correction needs; also the right that sees a correction's reason and author. */
const ADJUST_RIGHT: Permission = 'CUSTOMER_PRIVACY';

const CustomerParams = z.object({ id: z.uuid() }).strict();
const OrderParams = z.object({ id: z.uuid() }).strict();
const EmptyBody = z.union([z.undefined(), z.null(), z.object({}).strict()]);

export const loyaltyRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const store = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'LOYALTY_UNAVAILABLE', 'Loyalty points need the hub database', {
        retryable: true,
      });
    return new LoyaltyStore(app.db, app.clock, app.idGen);
  };
  const scope = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return `loyalty:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${request.routeOptions.url ?? ''}`;
  };
  const actor = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return { employeeId: staff.employee.id, deviceId: staff.deviceId, requestId: request.id };
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof LoyaltyError) {
        switch (error.kind) {
          case 'CUSTOMER_NOT_FOUND':
            throw new ApiError(404, 'CUSTOMER_NOT_FOUND', error.message);
          case 'ORDER_NOT_FOUND':
            throw new ApiError(404, 'ORDER_NOT_FOUND', error.message);
          default:
            throw new ApiError(409, `LOYALTY_${error.kind}`, error.message, {
              retryable: error.kind === 'CONFLICT',
            });
        }
      }
      // A second write racing the first (the database refused a duplicate or a negative
      // balance): nothing was written; a retry finds what the first one did.
      const code = (error as { code?: string }).code;
      if (code === '23505' || code === '23514' || code === '40001' || code === '40P01')
        throw new ApiError(409, 'LOYALTY_CONFLICT', 'Points changed at the same time; try again', {
          retryable: true,
        });
      throw error;
    }
  };

  app.get(
    '/loyalty/settings',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (): Promise<LoyaltySettings> => store().settings(app.locationId),
  );

  app.put(
    '/loyalty/settings',
    { config: { auth: { permission: 'CUSTOMER_PRIVACY' } } },
    async (request): Promise<LoyaltySettings> => {
      const body = parseWith(LoyaltySettingsSchema, request.body, 'body');
      return store().saveSettings(app.locationId, body, actor(request));
    },
  );

  /**
   * A correction's free-text reason and who made it go only to someone who may make
   * corrections (the adjust route's right); anyone else reading the balance (a cashier)
   * gets the entries without them.
   */
  const forCaller = (request: FastifyRequest, account: LoyaltyAccount): LoyaltyAccount => {
    if (requireStaff(request).permissions.includes(ADJUST_RIGHT)) return account;
    return {
      ...account,
      entries: account.entries.map(
        ({ reason: _reason, employeeId: _employeeId, ...entry }) => entry,
      ),
    };
  };

  app.get(
    '/loyalty/customers/:id',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request): Promise<LoyaltyAccount> => {
      const { id } = parseWith(CustomerParams, request.params, 'params');
      const account = await safe(() => store().account(app.locationId, id));
      if (account === undefined)
        throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
      return forCaller(request, account);
    },
  );

  for (const [path, action] of [
    ['join', 'JOIN'],
    ['leave', 'LEAVE'],
  ] as const)
    app.post(
      `/loyalty/customers/:id/${path}`,
      { config: { auth: { permission: 'CUSTOMER_EDIT' }, idempotency: { scope } } },
      async (request): Promise<LoyaltyAccount> => {
        const { id } = parseWith(CustomerParams, request.params, 'params');
        parseWith(EmptyBody, request.body, 'body');
        return forCaller(
          request,
          await safe(() => store().setMembership(app.locationId, id, action, actor(request))),
        );
      },
    );

  app.post(
    '/loyalty/customers/:id/adjust',
    { config: { auth: { permission: ADJUST_RIGHT }, idempotency: { scope } } },
    async (request, reply) => {
      const { id } = parseWith(CustomerParams, request.params, 'params');
      const body = parseWith(LoyaltyAdjustRequestSchema, request.body, 'body');
      const key = claimedRequestKey(request) ?? `request:${request.id}`;
      const result = await safe(() =>
        store().adjust(app.locationId, id, body, actor(request), key),
      );
      return reply.status(result.created ? 201 : 200).send(result.account);
    },
  );

  app.post(
    '/loyalty/orders/:id/settle',
    { config: { auth: { permission: 'CUSTOMER_PRIVACY' } } },
    async (request): Promise<LoyaltySettleResult> => {
      const { id } = parseWith(OrderParams, request.params, 'params');
      parseWith(EmptyBody, request.body, 'body');
      return safe(() => store().settle(app.locationId, id));
    },
  );

  // Settle sweep: shortly after start, then every 15 minutes. Idempotent, so two hub
  // processes sweeping is harmless. Off in tests (they call the store's sweep directly).
  const sweepDb = app.db;
  if (sweepDb !== undefined && app.config.NODE_ENV !== 'test') {
    let timer: NodeJS.Timeout | undefined;
    // One sweep walks the whole window, which can take a while: never start a second
    // while the first is still running.
    let running = false;
    const sweep = () => {
      if (running) return;
      running = true;
      const now = app.clock.now();
      new LoyaltyStore(sweepDb, app.clock, app.idGen)
        .sweep(app.locationId, new Date(now.getTime() - SWEEP_WINDOW_MS))
        .then((result) => {
          if (result.earned + result.reversed > 0) app.log.info(result, 'loyalty points sweep');
        })
        .catch((error: unknown) => {
          app.log.error({ err: error }, 'loyalty points sweep failed');
        })
        .finally(() => {
          running = false;
        });
    };
    app.addHook('onReady', (ready) => {
      timer = setTimeout(function again() {
        sweep();
        timer = setTimeout(again, SWEEP_EVERY_MS).unref();
      }, SWEEP_FIRST_MS).unref();
      ready();
    });
    app.addHook('onClose', (_instance, closed) => {
      if (timer !== undefined) clearTimeout(timer);
      closed();
    });
  }
  done();
};
