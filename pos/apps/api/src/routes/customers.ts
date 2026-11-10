import { appendFile, readFile } from 'node:fs/promises';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CustomerEraseRequestSchema,
  CustomerInputSchema,
  CustomerWriteDetailsSchema,
} from '@cassidys/contracts';
import {
  CustomerStore,
  CustomerStoreError,
  PrivacyError,
  PrivacyStore,
  privacyRegisterLine,
} from '@cassidys/database';
import { customerPhonePrefix, normalizeCustomerPhone } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

export const customerRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const store = () => {
    if (!app.db)
      throw new ApiError(503, 'CUSTOMERS_UNAVAILABLE', 'Customer records need the hub database');
    return new CustomerStore(app.db, app.clock, app.idGen);
  };
  const scope = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return `customers:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${request.method}`;
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof CustomerStoreError)
        throw new ApiError(
          error.kind === 'NOT_FOUND' ? 404 : error.kind === 'KEY_REUSED' ? 422 : 409,
          `CUSTOMER_${error.kind}`,
          error.message,
        );
      if ((error as { code?: string }).code === '23505')
        throw new ApiError(
          409,
          'CUSTOMER_CONFLICT',
          'Customer or contact identifier is already in use; reload before saving',
        );
      // PostgreSQL details can include names, phone/address values. Do not log the raw error.
      throw new ApiError(
        503,
        'CUSTOMERS_UNAVAILABLE',
        'Customer records are temporarily unavailable',
        { retryable: true },
      );
    }
  };
  app.get(
    '/customers/search',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request) => {
      const query = parseWith(
        z.object({ phone: z.string().min(1).max(100) }).strict(),
        request.query,
        'query',
      );
      let prefix: string;
      try {
        prefix = customerPhonePrefix(query.phone);
      } catch {
        throw ApiError.badRequest(
          'CUSTOMER_PHONE_INVALID',
          'Enter at least three phone digits; use + for an international number',
        );
      }
      return safe(() => store().search(app.locationId, prefix));
    },
  );
  app.get(
    '/customers/:id',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      return safe(async () => {
        const customer = await store().get(app.locationId, id);
        if (!customer) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
        return customer;
      });
    },
  );
  // M10-T08 privacy (ADR-0013, docs/security/PRIVACY.md): the owner or a manager exports a
  // customer's data or erases the customer. The export is logged (who, when; not the data).
  const privacy = () => {
    if (!app.db)
      throw new ApiError(503, 'CUSTOMERS_UNAVAILABLE', 'Customer records need the hub database');
    return new PrivacyStore(app.db, app.clock, app.idGen);
  };
  app.get(
    '/customers/:id/privacy-export',
    { config: { auth: { permission: 'CUSTOMER_PRIVACY' } } },
    async (request, reply) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const principal = requireStaff(request);
      return safe(async () => {
        const data = await privacy().export(app.locationId, id);
        if (!data) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
        await app.db
          ?.insertInto('audit_logs')
          .values({
            id: app.idGen.next(),
            location_id: app.locationId,
            occurred_at: app.clock.now(),
            actor_employee_id: principal.employee.id,
            device_id: principal.deviceId,
            action: 'CUSTOMER_EXPORT',
            target_type: 'customer',
            target_id: id,
            reason: null,
            request_id: null,
            details: JSON.stringify({ orders: data.orders.length }),
          })
          .execute();
        return reply
          .header('content-disposition', `attachment; filename="customer-${id}.json"`)
          .send(data);
      });
    },
  );
  app.post(
    '/customers/:id/erase',
    { config: { auth: { permission: 'CUSTOMER_PRIVACY' }, idempotency: { scope } } },
    async (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const body = parseWith(CustomerEraseRequestSchema, request.body, 'body');
      const principal = requireStaff(request);
      try {
        const result = await privacy().erase({
          locationId: app.locationId,
          customerId: id,
          reason: body.reason,
          actor: { deviceId: principal.deviceId, employeeId: principal.employee.id },
        });
        const file = app.config.PRIVACY_REGISTER_FILE;
        if (file !== undefined) {
          // The erasure is committed; a failed copy is logged loudly, never undone, and is
          // written when the request is repeated (a repeat finds it missing from the file).
          const copied = await readFile(file, 'utf8').then(
            (text) => text.includes(`"customerId":"${id}"`),
            () => false,
          );
          if (!copied)
            await appendFile(
              file,
              privacyRegisterLine(app.locationId, {
                customerId: id,
                reason: body.reason,
                erasedAt: result.erasedAt,
              }),
              'utf8',
            ).catch((error: unknown) => {
              request.log.error(
                { err: error },
                'could not copy the erasure to the privacy register file; it is in the database',
              );
            });
        }
        return result;
      } catch (error) {
        if (error instanceof PrivacyError) {
          if (error.kind === 'NOT_FOUND')
            throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
          throw new ApiError(409, `CUSTOMER_${error.kind}`, error.message, {
            details: { openOrders: error.openOrders },
          });
        }
        return safe(() => {
          throw error;
        });
      }
    },
  );
  for (const method of ['POST', 'PATCH'] as const)
    app.route({
      method,
      url: method === 'POST' ? '/customers' : '/customers/:id',
      config: { auth: { permission: 'CUSTOMER_EDIT' }, idempotency: { scope } },
      handler: async (request, reply) => {
        const body =
          method === 'POST'
            ? parseWith(
                z.object({ id: z.uuid(), details: CustomerWriteDetailsSchema }).strict(),
                request.body,
                'body',
              )
            : parseWith(
                z
                  .object({
                    expectedVersion: z.number().int().positive(),
                    details: CustomerWriteDetailsSchema,
                  })
                  .strict(),
                request.body,
                'body',
              );
        const id =
          'id' in body
            ? body.id
            : parseWith(z.object({ id: z.uuid() }), request.params, 'params').id;
        const expectedVersion = 'expectedVersion' in body ? body.expectedVersion : 0;
        let canonical;
        try {
          canonical = {
            ...body.details,
            phones: body.details.phones.map((phone) => ({
              ...phone,
              number: normalizeCustomerPhone(phone.number),
            })),
          };
        } catch {
          throw ApiError.badRequest(
            'CUSTOMER_PHONE_INVALID',
            'Enter a complete phone number with country or area code; extensions are not supported',
          );
        }
        const details = parseWith(CustomerInputSchema, canonical, 'details');
        const principal = requireStaff(request);
        const result = await safe(() =>
          store().save({
            locationId: app.locationId,
            id,
            expectedVersion,
            details,
            key: `${principal.deviceId}:${principal.employee.id}:${String(request.headers['idempotency-key'])}`,
            actor: { deviceId: principal.deviceId, employeeId: principal.employee.id },
          }),
        );
        return reply.status(method === 'POST' ? 201 : 200).send(result);
      },
    });
  done();
};
