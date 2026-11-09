import type { FastifyPluginCallback } from 'fastify';
import { PricingContextSchema, QuoteRequestSchema } from '@cassidys/contracts';
import { price } from '@cassidys/pricing';
import { ApiError, parseWith } from '../errors';

/**
 * POST /v1/orders/quote — validate and price a cart without persisting
 * anything (BLUEPRINT §11.2, ADR-0004). Every channel (terminal, web, AI
 * agent) calls this for authoritative totals.
 *
 * Response is always the engine's QuoteResult with HTTP 200: pricing
 * problems (unknown item, closed store, bad coupon) are `ok: false` with
 * structured errors the caller fixes and retries. Malformed requests are a
 * 400 VALIDATION_FAILED; an unknown pinned menu version is a 404.
 */
export const quoteRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.post('/orders/quote', { config: { public: true } }, async (request) => {
    const body = parseWith(QuoteRequestSchema, request.body, 'body');
    const published =
      body.menuVersionId === undefined
        ? await app.menuSource.latest(app.locationId)
        : await app.menuSource.byId(body.menuVersionId);
    if (published === undefined) {
      if (body.menuVersionId !== undefined)
        throw ApiError.notFound(`Menu version ${body.menuVersionId}`);
      throw new ApiError(
        503,
        'MENU_NOT_PUBLISHED',
        'No menu has been published for this location yet',
        {
          retryable: true,
        },
      );
    }
    const ctx = PricingContextSchema.parse({ ...body.context, locationId: app.locationId });
    const result = price(body.cart, published.document, ctx);
    return result.ok ? { ...result, menuVersionId: published.id } : result;
  });
  done();
};
