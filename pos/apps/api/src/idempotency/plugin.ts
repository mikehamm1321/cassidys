import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '@cassidys/domain';
import { ApiError } from '../errors';
import { classifyError } from '../error-mapping';
import { requestFingerprint } from './hash';
import type { IdempotencyStore } from './store';

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const REPLAYED_HEADER = 'idempotent-replayed';
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
/**
 * An unfinished claim lapses after this long (playbook OF-04): a hub that died mid-request
 * must not block the retry for a day. No request takes anywhere near two minutes.
 */
const IN_FLIGHT_SECONDS = 120;

/** Per-route opt-in: `{ config: { idempotency: {} } }` on the route options. */
export interface IdempotencyRouteConfig {
  /** Defaults to "METHOD routeUrl", e.g. "POST /v1/orders". */
  scope?: string | ((request: FastifyRequest) => string);
  ttlSeconds?: number;
  /**
   * Error codes that changed nothing and invite a corrected retry under the same key (an
   * AI cart the hub could not price, M7-T04): the claim is released, not stored, so the
   * corrected request is processed instead of refused as a reused key.
   */
  retryableCodes?: readonly string[];
  /**
   * The part of the body the key is bound to; default the whole body. A body holding a PIN
   * leaves it out: a plain hash of a four-digit PIN is undone in a moment, so it must never
   * be stored. Such a route should scope its keys to the device that sent them.
   */
  fingerprintBody?: (body: unknown) => unknown;
}

export interface IdempotencyPluginOptions {
  store: IdempotencyStore;
  clock: Clock;
}

interface Claim {
  scope: string;
  key: string;
  /** Fingerprint of the claimed request (method, path, body). */
  requestHash: string;
  /** How long the finished answer is kept. */
  ttlSeconds: number;
  /** This claim's expiry, which identifies it on the row (see IdempotencyStore). */
  token: Date;
}

const claimKey = Symbol('idempotencyClaim');
interface WithClaim {
  [claimKey]?: Claim | undefined;
}

/**
 * A stable hash of the scope, key and body this request claimed, for a handler that saves
 * it with its change (risk R-10: a replay after a crash finds the change it already made;
 * the same key with a different body, after the claim lapsed, never matches).
 * Undefined on routes without idempotency and on replays answered from the store.
 */
export function claimedRequestKey(request: FastifyRequest): string | undefined {
  const claim = (request as WithClaim)[claimKey];
  if (claim === undefined) return undefined;
  return createHash('sha256')
    .update(`${claim.scope}\u0000${claim.key}\u0000${claim.requestHash}`)
    .digest('hex');
}

/**
 * Idempotency-Key handling (BLUEPRINT §11.1, §4 principle 9; M1-T09).
 *
 * On a route that opts in:
 * - the header is required (400 IDEMPOTENCY_KEY_REQUIRED) and validated;
 * - the key is bound to a fingerprint of method + path + canonical body;
 * - first request: claim the key, run the handler, store status + JSON body;
 * - same key + same body again: replay the stored response with
 *   `Idempotent-Replayed: true`, without running the handler;
 * - same key + different body: 422 IDEMPOTENCY_KEY_REUSED;
 * - same key while the first is still running: 409 IDEMPOTENCY_IN_PROGRESS (retryable);
 * - handler failed with 5xx or threw: the claim is released so a retry can run.
 */
export function installIdempotency(app: FastifyInstance, opts: IdempotencyPluginOptions): void {
  // Installed directly on the instance, not via app.register(): Fastify encapsulates
  // plugins, and these hooks must cover every route in the app.
  const { store, clock } = opts;

  app.addHook('preHandler', async (request, reply) => {
    const cfg = request.routeOptions.config.idempotency;
    if (cfg === undefined) return;

    const raw = request.headers[IDEMPOTENCY_HEADER];
    const key = Array.isArray(raw) ? raw[0] : raw;
    if (key === undefined || key === '') {
      throw ApiError.badRequest(
        'IDEMPOTENCY_KEY_REQUIRED',
        `This request needs an ${IDEMPOTENCY_HEADER} header so a retry can never run it twice`,
        { path: IDEMPOTENCY_HEADER },
      );
    }
    if (!KEY_PATTERN.test(key)) {
      throw ApiError.badRequest(
        'IDEMPOTENCY_KEY_INVALID',
        'Idempotency-Key must be 1-128 characters of A-Z a-z 0-9 . _ : -',
        { path: IDEMPOTENCY_HEADER },
      );
    }

    const scope =
      typeof cfg.scope === 'function'
        ? cfg.scope(request)
        : (cfg.scope ?? `${request.method} ${request.routeOptions.url ?? request.url}`);
    const requestHash = requestFingerprint(
      request.method,
      request.url,
      cfg.fingerprintBody === undefined ? request.body : cfg.fingerprintBody(request.body),
    );
    const now = clock.now();
    const expiresAt = new Date(now.getTime() + IN_FLIGHT_SECONDS * 1000);

    // One atomic step claims a new key or takes over a lapsed one (a claim left by a hub that
    // died mid-request): two retries arriving together can never both run the handler.
    const result = await store.claim({ scope, key, requestHash, expiresAt, now });

    if (result.kind === 'claimed') {
      (request as WithClaim)[claimKey] = {
        scope,
        key,
        requestHash,
        ttlSeconds: cfg.ttlSeconds ?? DEFAULT_TTL_SECONDS,
        token: expiresAt,
      };
      return;
    }

    const record = result.record;
    if (record.requestHash !== requestHash) {
      throw ApiError.unprocessable(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different request',
        { path: IDEMPOTENCY_HEADER },
      );
    }
    if (record.responseStatus === null) {
      throw new ApiError(
        409,
        'IDEMPOTENCY_IN_PROGRESS',
        'The original request with this Idempotency-Key is still being processed',
        { retryable: true, path: IDEMPOTENCY_HEADER },
      );
    }
    reply.header(REPLAYED_HEADER, 'true');
    await reply.status(record.responseStatus).send(record.responseBody);
    return reply;
  });

  // Store the outcome. Runs for the original request only (replays never set a claim).
  app.addHook('onSend', async (request, reply, payload) => {
    const claim = (request as WithClaim)[claimKey];
    if (claim === undefined) return payload;
    const body = parseJson(payload);
    if (reply.statusCode >= 500 || retryable(request, reply.statusCode, body)) {
      await store.release(claim.scope, claim.key, claim.token);
      return payload;
    }
    // A finished answer is kept for the full TTL from now. Only this request's own claim is
    // completed: if it ran so long that another took the key over, that one's answer counts.
    await store.complete(
      claim.scope,
      claim.key,
      reply.statusCode,
      body,
      new Date(clock.now().getTime() + claim.ttlSeconds * 1000),
      claim.token,
    );
    return payload;
  });

  // A thrown error that never reached onSend (e.g. serializer failure) must not leave a stuck claim.
  // The status is the one the error handler will answer (a ZodError is a 422 kept for the key).
  app.addHook('onError', async (request: FastifyRequest, _reply: FastifyReply, error: unknown) => {
    const claim = (request as WithClaim)[claimKey];
    if (claim === undefined) return;
    const status = classifyError(error)?.statusCode ?? 500;
    if (status >= 500) {
      await store.release(claim.scope, claim.key, claim.token);
      (request as WithClaim)[claimKey] = undefined;
    }
  });
}

/** A 4xx error whose code the route lists as retryable (it changed nothing). */
function retryable(request: FastifyRequest, status: number, body: unknown): boolean {
  const codes = request.routeOptions.config.idempotency?.retryableCodes;
  if (codes === undefined || status < 400) return false;
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' && codes.includes(code);
}

function parseJson(payload: unknown): unknown {
  if (typeof payload !== 'string') return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

declare module 'fastify' {
  interface FastifyContextConfig {
    idempotency?: IdempotencyRouteConfig;
  }
}
