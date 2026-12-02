import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  GrantCustomerCreditRequestSchema,
  RemoveCustomerCreditRequestSchema,
  type CustomerCreditChange,
  type CustomerCredits,
} from '@cassidys/contracts';
import {
  CUSTOMER_CREDIT_PERMISSION,
  CustomerCreditError,
  CustomerCreditStore,
  type CustomerCreditWriteResult,
} from '@cassidys/database';
import { requireStaff } from '../auth';
import { claimedRequestKey } from '../idempotency';
import { canonicalJson } from '../idempotency/hash';
import { ApiError, parseWith } from '../errors';

/**
 * ADR-0019 customer credits on the customer's file (docs/specifications/CUSTOMER_CREDITS.md).
 *
 * - Read: anyone who may see customers (CUSTOMER_VIEW): the balance, the newest entries and
 *   the hub's limit for one grant.
 * - Give and remove: anyone signed in who may edit customers asks (CUSTOMER_EDIT, as the
 *   customer-edit routes), and A MANAGER'S PIN APPROVES EVERY ONE, WHOEVER IS SIGNED IN: unlike
 *   every other route, holding CUSTOMER_CREDIT in the session is not enough (a shared
 *   signed-in terminal does not say which manager approved, nor which amount). Without an
 *   approval the answer is always 403 PERMISSION_DENIED with the challenge to approve.
 *
 * The challenge (the POS builds the very same, with the same canonical JSON):
 *
 *   sha256(canonicalJson({
 *     permission: 'CUSTOMER_CREDIT',
 *     change: {
 *       action: 'GRANT' | 'REMOVE', customerId, cents, reason, orderId: orderId ?? null,
 *       overLimit,
 *     },
 *   }))
 *
 * `reason` as the hub reads it: trimmed of spaces at both ends (the request schema trims).
 * A removal's `orderId` is always null and its `overLimit` always false. `overLimit` is true
 * for a grant above the hub's usual limit (CUSTOMER_CREDIT_MAX_GRANT_CENTS, $100.00 by
 * default): the owner, 2026-11-24, "limit $100 or custom with manager code approval". Such a
 * grant is allowed up to the hard maximum when the approval is bound to `overLimit: true`, so
 * an approval given for an amount within the limit can never be spent on one above it. The
 * 403 says `overLimit` and `maxGrantCents` beside the challenge, for the PIN sheet.
 *
 * The approval is spent in the same transaction as the entry; a wrong, spent, expired or other-session approval writes nothing (403 APPROVAL_SPENT).
 *
 * Order of answers, so no manager is asked to approve what will be refused: the request's
 * shape (400, also above the hard maximum), no such customer here or an order not theirs
 * (404), a removal above the balance (409 CUSTOMER_CREDIT_SHORT), then the PIN (403), then
 * the write.
 */
const Params = z.object({ customerId: z.uuid() }).strict();

/** The challenge an approval of this change must carry (see above). */
export function customerCreditChallenge(change: {
  action: 'GRANT' | 'REMOVE';
  customerId: string;
  cents: number;
  reason: string;
  orderId: string | null;
  overLimit: boolean;
}): string {
  return createHash('sha256')
    .update(canonicalJson({ permission: CUSTOMER_CREDIT_PERMISSION, change }))
    .digest('hex');
}

export const customerCreditRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const store = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'CUSTOMERS_UNAVAILABLE', 'Customer credits need the hub database', {
        retryable: true,
      });
    return new CustomerCreditStore(app.db, app.clock, app.idGen);
  };
  // The customer is in the scope, so erasing them also removes the stored answers (privacy).
  const scope = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    const raw = (request.params as { customerId?: unknown }).customerId;
    const customerId = typeof raw === 'string' ? raw : '';
    return `customer-credits:${app.locationId}:${customerId}:${staff.deviceId}:${staff.employee.id}:${request.routeOptions.url ?? ''}`;
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof ZodError)
        throw new ApiError(400, 'VALIDATION_FAILED', 'The credit request is not valid');
      if (error instanceof CustomerCreditError) {
        switch (error.kind) {
          case 'CUSTOMER_NOT_FOUND':
            throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
          case 'ORDER_NOT_FOUND':
            throw new ApiError(404, 'ORDER_NOT_FOUND', error.message);
          case 'APPROVAL_SPENT':
            throw new ApiError(403, 'APPROVAL_SPENT', error.message);
          case 'SHORT':
            throw new ApiError(409, 'CUSTOMER_CREDIT_SHORT', error.message, {
              details: { balanceCents: error.balanceCents ?? 0 },
            });
          case 'KEY_REUSED':
            throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', error.message);
        }
      }
      // Two writes racing (a duplicate refused by the database, a serialization failure):
      // nothing was written by this one; a retry finds what the other did.
      const code = (error as { code?: unknown }).code;
      if (code === '23505' || code === '40001' || code === '40P01')
        throw new ApiError(
          409,
          'CUSTOMER_CREDIT_CONFLICT',
          'The credit changed at the same time; try again',
          { retryable: true },
        );
      // PostgreSQL details can quote the reason; never pass the raw error on.
      throw new ApiError(
        503,
        'CUSTOMERS_UNAVAILABLE',
        'The hub could not confirm the credit change; look at the file before trying again',
        { retryable: true },
      );
    }
  };
  const maxGrantCents = app.config.CUSTOMER_CREDIT_MAX_GRANT_CENTS;

  app.get(
    '/customers/:customerId/credits',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request): Promise<CustomerCredits> => {
      const { customerId } = parseWith(Params, request.params, 'params');
      const credits = await safe(() => store().read(app.locationId, customerId));
      if (credits === undefined)
        throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
      return { ...credits, maxGrantCents };
    },
  );

  /** The approval the change needs; throws the 403 with its challenge when there is none. */
  const approvalFor = (
    request: FastifyRequest,
    overrideId: string | undefined,
    change: Parameters<typeof customerCreditChallenge>[0],
  ) => {
    const staff = requireStaff(request);
    const challenge = customerCreditChallenge(change);
    // Never skipped for a session that holds CUSTOMER_CREDIT itself (a manager, the owner).
    if (overrideId === undefined)
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        change.action === 'GRANT'
          ? "A manager's PIN is needed to give credit"
          : "A manager's PIN is needed to take credit off",
        {
          details: {
            permission: CUSTOMER_CREDIT_PERMISSION,
            overridable: true,
            challenge,
            overLimit: change.overLimit,
            maxGrantCents,
          },
        },
      );
    return {
      actor: {
        employeeId: staff.employee.id,
        deviceId: staff.deviceId,
        sessionId: staff.sessionId,
        requestId: request.id,
      },
      approval: { overrideId, challenge },
      requestKey: claimedRequestKey(request) ?? `request:${request.id}`,
    };
  };
  /** 201 for the entry written now; 200 for a repeat that found what the first wrote. */
  const status = (result: CustomerCreditWriteResult) => (result.created ? 201 : 200);

  app.post(
    '/customers/:customerId/credits',
    { config: { auth: { permission: 'CUSTOMER_EDIT' }, idempotency: { scope } } },
    async (request, reply) => {
      const { customerId } = parseWith(Params, request.params, 'params');
      const body = parseWith(GrantCustomerCreditRequestSchema, request.body, 'body');
      // Above the usual limit is allowed, up to the hard maximum (the schema), when the PIN
      // approves it knowingly: it is part of the change the approval is bound to.
      const overLimit = body.cents > maxGrantCents;
      const orderId = body.orderId ?? null;
      await safe(() =>
        store().check(app.locationId, customerId, { action: 'GRANT', cents: body.cents, orderId }),
      );
      const write = approvalFor(request, body.overrideId, {
        action: 'GRANT',
        customerId,
        cents: body.cents,
        reason: body.reason,
        orderId,
        overLimit,
      });
      const result = await safe(() =>
        store().grant(
          app.locationId,
          customerId,
          { cents: body.cents, reason: body.reason, orderId: body.orderId, overLimit },
          write,
        ),
      );
      const change: CustomerCreditChange = result.change;
      return reply.status(status(result)).send(change);
    },
  );

  app.post(
    '/customers/:customerId/credits/remove',
    { config: { auth: { permission: 'CUSTOMER_EDIT' }, idempotency: { scope } } },
    async (request, reply) => {
      const { customerId } = parseWith(Params, request.params, 'params');
      const body = parseWith(RemoveCustomerCreditRequestSchema, request.body, 'body');
      // Before any PIN: no such customer, or more than the file holds.
      await safe(() =>
        store().check(app.locationId, customerId, { action: 'REMOVE', cents: body.cents }),
      );
      const write = approvalFor(request, body.overrideId, {
        action: 'REMOVE',
        customerId,
        cents: body.cents,
        reason: body.reason,
        orderId: null,
        overLimit: false,
      });
      const result = await safe(() =>
        store().remove(
          app.locationId,
          customerId,
          { cents: body.cents, reason: body.reason },
          write,
        ),
      );
      const change: CustomerCreditChange = result.change;
      return reply.status(status(result)).send(change);
    },
  );
  done();
};
