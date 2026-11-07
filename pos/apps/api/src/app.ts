import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { AppConfig } from './config';
import { ApiError, type ApiErrorBody } from './errors';
import { loggerOptions } from './logging';
import { healthRoutes } from './routes/health';

export interface AppDeps {
  config: AppConfig;
  /** Injected so tests can freeze time. Replaced by the domain Clock port once M1-T07 lands. */
  now?: () => Date;
  /** Injected so tests get predictable request IDs. TODO(M1-T07): use domain IdGen (UUIDv7). */
  newRequestId?: () => string;
}

const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Build the hub API without starting it (used by tests via `app.inject`). */
export function buildApp(deps: AppDeps): FastifyInstance {
  const { config } = deps;
  const now = deps.now ?? (() => new Date());
  const newRequestId = deps.newRequestId ?? (() => randomUUID());
  const startedAt = now();

  const app = Fastify({
    logger: loggerOptions(config),
    requestIdHeader: false,
    genReqId: (req) => {
      const incoming = req.headers[REQUEST_ID_HEADER];
      const value = Array.isArray(incoming) ? incoming[0] : incoming;
      return value !== undefined && SAFE_REQUEST_ID.test(value) ? value : newRequestId();
    },
    logController: new LogController({
      requestIdLogLabel: 'requestId',
      disableRequestLogging: config.NODE_ENV === 'test',
    }),
  });

  app.decorate('config', config);
  app.decorate('now', now);
  app.decorate('startedAt', startedAt);

  app.addHook('onSend', (request, reply, payload, done) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    done(null, payload);
  });

  app.setNotFoundHandler((request, reply) => {
    const body: ApiErrorBody = {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
        retryable: false,
        requestId: request.id,
      },
    };
    void reply.status(404).send(body);
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof ApiError) {
      const body: ApiErrorBody = {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
          ...(error.path !== undefined ? { path: error.path } : {}),
          retryable: error.retryable,
          requestId: request.id,
        },
      };
      if (error.statusCode >= 500) request.log.error({ err: error }, error.code);
      void reply.status(error.statusCode).send(body);
      return;
    }

    // Fastify's own errors (bad JSON, payload too large, etc.) carry a statusCode < 500.
    const fastifyStatus = (error as { statusCode?: unknown }).statusCode;
    if (typeof fastifyStatus === 'number' && fastifyStatus >= 400 && fastifyStatus < 500) {
      const fastifyCode = (error as { code?: unknown }).code;
      const body: ApiErrorBody = {
        error: {
          code: typeof fastifyCode === 'string' ? fastifyCode : 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Bad request',
          retryable: false,
          requestId: request.id,
        },
      };
      void reply.status(fastifyStatus).send(body);
      return;
    }

    // Anything else is a bug or an outage: log it fully, tell the client nothing specific.
    request.log.error({ err: error }, 'unhandled error');
    const body: ApiErrorBody = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong on the server. The request may be retried.',
        retryable: true,
        requestId: request.id,
      },
    };
    void reply.status(500).send(body);
  });

  void app.register(healthRoutes, { prefix: '/v1' });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    now: () => Date;
    startedAt: Date;
  }
}
