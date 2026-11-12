import type { FastifyPluginCallback } from 'fastify';
import { AddressSuggestRequestSchema, RouteSuggestionSettingsSchema } from '@cassidys/contracts';
import type { AddressSuggester } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { MinuteLimiter } from '../integration/rate-limit';
import { AddressSuggestService } from '../customers/address-suggest';
import { shopFromZones } from './route-suggestions';

/**
 * A cashier typing a street sends a request about every few hundred milliseconds after a
 * pause; sixty a minute per terminal is plenty for that and stops a runaway screen or a
 * script from spending the shop's lookup allowance.
 */
export const ADDRESS_SUGGESTIONS_PER_MINUTE = 60;

export interface AddressSuggestRouteOptions {
  /** None until the owner chooses a lookup service (Q-34): the route answers NOT_CONFIGURED. */
  provider?: AddressSuggester | undefined;
  perMinute?: number;
  timeoutMs?: number;
}

/**
 * Wave 11 (w47): POST /v1/address-suggestions. Read-only and deliberately without an
 * Idempotency-Key: a replay record would keep the typed address in the database. The body
 * is never logged (the request serializer keeps only method and path) and no failure text
 * from the provider reaches the reply.
 */
export const addressSuggestRoutes: FastifyPluginCallback<AddressSuggestRouteOptions> = (
  app,
  options,
  done,
) => {
  const service = new AddressSuggestService(options.provider, options.timeoutMs);
  const limiter = new MinuteLimiter(options.perMinute ?? ADDRESS_SUGGESTIONS_PER_MINUTE, () =>
    app.clock.now().getTime(),
  );

  /** The shop's own position, if the hub knows it: the route setting, else the radius centre. */
  const shopPosition = async () => {
    const db = app.db;
    if (!db) return undefined;
    try {
      const location = await db
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', app.locationId)
        .executeTakeFirst();
      const route = RouteSuggestionSettingsSchema.safeParse(
        location?.settings['routeSuggestions'] ?? {},
      );
      return (
        (route.success ? route.data.shop : undefined) ??
        shopFromZones((await app.menuSource.latest(app.locationId))?.document.delivery.zones)
      );
    } catch {
      // A bias is a nicety: without it the suggestions are only less local.
      return undefined;
    }
  };

  app.post(
    '/address-suggestions',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request, reply) => {
      const staff = requireStaff(request);
      const taken = limiter.take(staff.deviceId);
      if (!taken.ok) {
        void reply.header('retry-after', String(taken.retryAfterSeconds));
        throw new ApiError(
          429,
          'ADDRESS_SUGGEST_RATE_LIMITED',
          'Too many address lookups from this terminal; keep typing the address by hand',
          { retryable: true, details: { retryAfterSeconds: taken.retryAfterSeconds } },
        );
      }
      const { text } = parseWith(AddressSuggestRequestSchema, request.body, 'body');
      if (!service.configured) return { status: 'NOT_CONFIGURED' };
      try {
        return await service.suggest(text, await shopPosition());
      } catch {
        throw new ApiError(
          503,
          'ADDRESS_SUGGEST_UNAVAILABLE',
          'Address suggestions are not available right now; type the address by hand',
          { retryable: true },
        );
      }
    },
  );
  done();
};
