import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import {
  NoSaleRequestSchema,
  SetRegisterDrawerRequestSchema,
  type NoSaleResult,
  type RegisterState,
} from '@cassidys/contracts';
import { RegisterError, RegisterStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';
import { canonicalJson } from '../idempotency/hash';

/**
 * M6-T11: the register's cash drawer. The drawer hangs on a printer's drawer port; a manager
 * says, at each terminal that stands at a register, which printer that is. "No sale" opens
 * it without a payment and is always logged with who pressed it. The hub only writes the
 * request; the hardware service sends it within seconds or never.
 */
export const registerRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('The register needs the hub database');
    return new RegisterStore(app.db, app.clock, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      if (error instanceof ZodError)
        throw new ApiError(400, 'VALIDATION_FAILED', 'The register request is not valid');
      if (error instanceof RegisterError)
        throw new ApiError(
          error.kind === 'FORBIDDEN' || error.kind === 'APPROVAL_SPENT'
            ? 403
            : error.kind === 'PRINTER_NOT_FOUND' || error.kind === 'DEVICE_NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `REGISTER_${error.kind}`,
          error.message,
        );
      // A lost commit acknowledgement can leave an opening on record despite this error.
      throw ApiError.unavailable(
        'The hub could not confirm whether the register request was logged. Check the drawer.',
      );
    }
  };
  const actorOf = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return { employeeId: staff.employee.id, deviceId: staff.deviceId };
  };

  // Which printer this terminal's drawer hangs on, if any. Any signed-in employee.
  app.get('/register', { config: { auth: {} } }, (request) =>
    safe((): Promise<RegisterState> =>
      store().state(app.locationId, requireStaff(request).deviceId),
    ),
  );

  // A manager, signed in at the terminal that stands at the register, names its printer.
  app.put('/register/drawer', { config: { auth: { permission: 'PRINT_MANAGE' } } }, (request) => {
    const body = parseWith(SetRegisterDrawerRequestSchema, request.body, 'body');
    return safe((): Promise<RegisterState> =>
      store().setDrawer(app.locationId, body, actorOf(request)),
    );
  });

  /**
   * NO_SALE held by the session (cashiers, managers, the owner), or a cashier/manager approval for
   * one opening from this terminal: only from the session that asked, spent with the opening.
   */
  app.post(
    '/register/no-sale',
    {
      config: {
        auth: {},
        idempotency: {
          scope: (request: FastifyRequest) => {
            const staff = requireStaff(request);
            return `no-sale:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    (request, reply) => {
      const body = parseWith(NoSaleRequestSchema, request.body ?? {}, 'body');
      return safe(async (): Promise<NoSaleResult> => {
        const staff = requireStaff(request);
        const base = {
          actor: actorOf(request),
          key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
        };
        const canNoSale = staff.permissions.includes('NO_SALE');
        const challenge = createHash('sha256')
          .update(canonicalJson({ permission: 'NO_SALE', change: { noSaleAt: staff.deviceId } }))
          .digest('hex');
        if (!canNoSale && body.overrideId === undefined)
          throw new ApiError(
            403,
            'PERMISSION_DENIED',
            "A cashier's or manager's PIN is needed to open the register",
            {
              details: { permission: 'NO_SALE', overridable: true, challenge },
            },
          );
        const opened = await store().noSale(app.locationId, body, {
          ...base,
          canNoSale,
          ...(canNoSale || body.overrideId === undefined
            ? {}
            : {
                approval: { overrideId: body.overrideId, sessionId: staff.sessionId, challenge },
              }),
        });
        void reply.status(201);
        return opened;
      });
    },
  );
  done();
};
