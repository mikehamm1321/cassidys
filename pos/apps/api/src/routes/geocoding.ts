import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { CustomerStore, PgGeocodeCache } from '@cassidys/database';
import { geocodingAddress, type Geocoder } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { GeocodingService } from '../customers/geocoding';

export const geocodingRoutes: FastifyPluginCallback<{ provider?: Geocoder | undefined }> = (
  app,
  options,
  done,
) => {
  let resolver: GeocodingService | undefined;
  app.post(
    '/customers/:id/addresses/:addressId/locate',
    {
      config: {
        auth: { permission: 'CUSTOMER_VIEW' },
        idempotency: {
          scope: (request) => {
            const staff = requireStaff(request);
            return `geocoding:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    async (request) => {
      const { id, addressId } = parseWith(
        z.object({ id: z.uuid(), addressId: z.uuid() }),
        request.params,
        'params',
      );
      const { expectedVersion } = parseWith(
        z.object({ expectedVersion: z.number().int().positive() }).strict(),
        request.body,
        'body',
      );
      if (!app.db)
        throw new ApiError(503, 'GEOCODING_UNAVAILABLE', 'Address lookup needs the hub database', {
          retryable: true,
        });
      try {
        const customer = await new CustomerStore(app.db, app.clock, app.idGen).get(
          app.locationId,
          id,
        );
        if (!customer) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
        if (customer.version !== expectedVersion)
          throw new ApiError(
            409,
            'CUSTOMER_VERSION_CONFLICT',
            'Customer changed; reload before looking up the address',
          );
        const address = customer.details.addresses.find((entry) => entry.id === addressId);
        if (!address) throw new ApiError(404, 'CUSTOMER_ADDRESS_NOT_FOUND', 'Address not found');
        resolver ??= new GeocodingService({
          cache: new PgGeocodeCache(app.db, app.locationId),
          clock: app.clock,
          provider: options.provider,
        });
        return {
          customerId: id,
          customerVersion: customer.version,
          addressId,
          location: await resolver.locate(geocodingAddress(address)),
        };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        // Provider/query errors can contain the input address or coordinates. Never log raw details.
        throw new ApiError(
          503,
          'GEOCODING_UNAVAILABLE',
          'Address lookup is temporarily unavailable',
          { retryable: true },
        );
      }
    },
  );
  done();
};
