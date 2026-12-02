import type { FastifyRequest } from 'fastify';
import { claimedRequestKey } from '../idempotency';
import type { OrderCommandContext } from './service';

/** The request's claimed idempotency key, saved with the change it makes (R-10). */
export function commandContext(request: FastifyRequest): OrderCommandContext {
  const requestKey = claimedRequestKey(request);
  return requestKey === undefined ? {} : { requestKey };
}
