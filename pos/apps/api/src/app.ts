import { TopicSchema } from '@cassidys/contracts';
import { OutboxQueue, OutboxWorker, type Db } from '@cassidys/database';
import { systemClock, systemIdGen, type Clock, type IdGen } from '@cassidys/domain';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { AppConfig } from './config';
import { ApiError, type ApiErrorBody } from './errors';
import {
  installIdempotency,
  MemoryIdempotencyStore,
  PgIdempotencyStore,
  type IdempotencyStore,
} from './idempotency';
import { loggerOptions } from './logging';
import { healthRoutes } from './routes/health';
import { RealtimeHub } from './ws/hub';
import { realtimePlugin } from './ws/plugin';

export interface AppDeps {
  config: AppConfig;
  /** Hub database. Optional only so the skeleton and unit tests can run without Postgres. */
  db?: Db;
  /** Defaults to PgIdempotencyStore when `db` is given, else an in-memory store (never in production). */
  idempotencyStore?: IdempotencyStore;
  /** Realtime hub tuning (replay buffer size, heartbeat). */
  realtime?: { bufferSize?: number; heartbeatMs?: number };
  /** In-process outbox pump (needs `db`): forwards committed outbox events to the realtime hub. */
  outbox?: { enabled?: boolean; pollMs?: number };
  /** Time source (BLUEPRINT §7.1). Tests pass a FakeClock; production uses the system clock. */
  clock?: Clock;
  /** ID source for generated request IDs (UUIDv7 in production). */
  idGen?: IdGen;
}

const REQUEST_ID_HEADER = 'x-request-id';
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Build the hub API without starting it (used by tests via `app.inject`). */
export function buildApp(deps: AppDeps): FastifyInstance {
  const { config } = deps;
  const clock = deps.clock ?? systemClock;
  const idGen = deps.idGen ?? systemIdGen;
  const startedAt = clock.now();

  const app = Fastify({
    logger: loggerOptions(config),
    requestIdHeader: false,
    genReqId: (req) => {
      const incoming = req.headers[REQUEST_ID_HEADER];
      const value = Array.isArray(incoming) ? incoming[0] : incoming;
      return value !== undefined && SAFE_REQUEST_ID.test(value) ? value : idGen.next();
    },
    logController: new LogController({
      requestIdLogLabel: 'requestId',
      disableRequestLogging: config.NODE_ENV === 'test',
    }),
  });

  const realtime = new RealtimeHub({
    clock,
    idGen,
    ...(deps.realtime?.bufferSize === undefined ? {} : { bufferSize: deps.realtime.bufferSize }),
  });

  const idempotencyStore =
    deps.idempotencyStore ??
    (deps.db === undefined ? new MemoryIdempotencyStore() : new PgIdempotencyStore(deps.db));
  if (config.NODE_ENV === 'production' && idempotencyStore instanceof MemoryIdempotencyStore) {
    throw new Error(
      'Refusing to start in production without a database-backed idempotency store (BLUEPRINT §4 principle 9)',
    );
  }

  // Durable path for realtime events (BLUEPRINT §4 principle 6): business code writes
  // outbox rows in its transaction; this pump publishes them to connected screens after
  // commit. Topics that are not realtime topics are left for the worker service.
  const outbox = deps.db === undefined ? undefined : new OutboxQueue(deps.db);
  const outboxPump =
    outbox === undefined || deps.outbox?.enabled === false
      ? undefined
      : new OutboxWorker({
          queue: outbox,
          clock,
          workerId: `api-${idGen.next()}`,
          pollMs: deps.outbox?.pollMs ?? 250,
          onError: ({ event, error, outcome }) => {
            app.log.error({ err: error, eventId: event.id, topic: event.topic, outcome }, 'outbox');
          },
        });
  if (outboxPump !== undefined) {
    const toRealtime = (event: { topic: string; eventType: string; payload: unknown }): void => {
      const topic = TopicSchema.parse(event.topic);
      realtime.publish(topic, event.eventType, event.payload);
    };
    for (const prefix of ['orders', 'kitchen', 'dispatch', 'printers', 'system']) {
      outboxPump.register(prefix, toRealtime);
    }
    app.addHook('onReady', (done) => {
      void outboxPump.start();
      done();
    });
    app.addHook('onClose', async () => {
      await outboxPump.stop();
    });
  }

  app.decorate('config', config);
  app.decorate('clock', clock);
  app.decorate('startedAt', startedAt);
  app.decorate('realtime', realtime);
  app.decorate('db', deps.db);
  app.decorate('outbox', outbox);
  app.decorate('outboxPump', outboxPump);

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

  installIdempotency(app, { store: idempotencyStore, clock });
  void app.register(healthRoutes, { prefix: '/v1' });
  void app.register(realtimePlugin, {
    prefix: '/v1',
    hub: realtime,
    idGen,
    ...(deps.realtime?.heartbeatMs === undefined ? {} : { heartbeatMs: deps.realtime.heartbeatMs }),
  });

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    clock: Clock;
    startedAt: Date;
    realtime: RealtimeHub;
    db: Db | undefined;
    outbox: OutboxQueue | undefined;
    outboxPump: OutboxWorker | undefined;
  }
}
