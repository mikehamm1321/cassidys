import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CustomerInputSchema, CustomerWriteDetailsSchema } from '@cassidys/contracts';
import { CustomerStore, CustomerStoreError } from '@cassidys/database';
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
