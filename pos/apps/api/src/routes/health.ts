import type { FastifyPluginCallback } from 'fastify';
import { ping, type Db } from '@cassidys/database';
import {
  EventLoopDelayMonitor,
  type EventLoopDelay,
  type EventLoopDelaySource,
} from '../health/event-loop';

export interface HealthResponse {
  /** `degraded` (HTTP 503) while the database does not answer: the hub cannot save anything. */
  status: 'ok' | 'degraded';
  service: 'cassidys-hub-api';
  version: string;
  locationId: string;
  /**
   * The shop this hub serves, for screen headers, with its clock: the IANA time zone and the
   * business-day cutoff ("HH:MM") the hub counts days by, so a screen shows the same day and
   * times as the hub whatever zone its own computer is set to.
   */
  location: { id: string; name: string; timeZone: string; businessDayCutoff: string };
  time: string;
  uptimeSeconds: number;
  /** Subsystem checks are added as they exist (DB in M1-T04, printers in M4, sync in M8). */
  checks: Record<string, 'ok' | 'degraded' | 'down' | 'not_configured'>;
  /**
   * How long the longest-waiting screen update or job has been due and not yet sent, in whole
   * seconds; null when nothing is due (or there is no database to ask). A number that keeps
   * growing means the outbox pump is stuck.
   */
  outboxOldestPendingSeconds: number | null;
  /** Card-present payments are configured on this hub (terminals show "Pay by card"). */
  cardPayments: boolean;
  /** This hub takes orders from the shop's website (terminals show the Web orders list). */
  onlineOrdering: boolean;
  /** Whether the shop's internet answers (BLUEPRINT §5.2): cards need it. `off`: not checked. */
  internet: 'up' | 'down' | 'unknown' | 'off';
  /**
   * Support S0: how late the hub's own event loop ran, in whole milliseconds, over about the
   * last minute; null until measured. A number for the monitor (`hub-loop`): it does not
   * change `status`.
   */
  eventLoopDelayMs: EventLoopDelay | null;
}

export interface HealthRouteOptions {
  /** Where the event-loop delay comes from; a fake in tests. Default: Node's histogram. */
  eventLoopDelay?: EventLoopDelaySource;
}

/**
 * The due outbox event that has waited longest. Reads one row through the pending partial
 * index (`outbox_events_pending_idx` on available_at, created_at), never the whole table.
 * Events due later (a scheduled order's fire time) are not waiting yet and are left out.
 */
async function oldestPendingSeconds(db: Db, now: Date): Promise<number | null> {
  const row = await db
    .selectFrom('outbox_events')
    .select('available_at')
    .where('published_at', 'is', null)
    .where('dead_at', 'is', null)
    .where('available_at', '<=', now)
    .orderBy('available_at')
    .limit(1)
    .executeTakeFirst();
  if (row === undefined) return null;
  return Math.max(0, Math.floor((now.getTime() - row.available_at.getTime()) / 1000));
}

export const healthRoutes: FastifyPluginCallback<HealthRouteOptions> = (app, opts, done) => {
  // Started with the app and stopped on close, like the internet check (no leaked timer).
  const loop = opts.eventLoopDelay ?? new EventLoopDelayMonitor();
  app.addHook('onReady', (ready) => {
    loop.start();
    ready();
  });
  app.addHook('onClose', (_instance, closed) => {
    loop.stop();
    closed();
  });
  const eventLoopDelayMs = (): EventLoopDelay | null => {
    try {
      return loop.snapshot();
    } catch (err) {
      app.log.warn({ err }, 'health: event-loop delay unreadable');
      return null;
    }
  };
  app.get('/health', { config: { public: true } }, async (_request, reply) => {
    const now = app.clock.now();
    let database: HealthResponse['checks'][string] = 'not_configured';
    let outboxOldestPendingSeconds: number | null = null;
    if (app.db !== undefined) {
      try {
        await ping(app.db);
        database = 'ok';
      } catch (err) {
        app.log.warn({ err }, 'health: database check failed');
        database = 'down';
      }
      if (database === 'ok') {
        try {
          outboxOldestPendingSeconds = await oldestPendingSeconds(app.db, now);
        } catch (err) {
          app.log.warn({ err }, 'health: outbox age unreadable');
        }
      }
    }
    const body: HealthResponse = {
      status: database === 'down' ? 'degraded' : 'ok',
      service: 'cassidys-hub-api',
      version: app.config.APP_VERSION,
      locationId: app.config.LOCATION_ID,
      location: {
        id: app.locationId,
        name: app.location.name,
        timeZone: app.location.timeZone,
        businessDayCutoff: app.location.businessDayCutoff,
      },
      time: now.toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((now.getTime() - app.startedAt.getTime()) / 1000)),
      checks: { database },
      outboxOldestPendingSeconds,
      cardPayments: app.cards !== undefined,
      onlineOrdering: app.onlineIntake !== undefined,
      internet: app.internet.state,
      eventLoopDelayMs: eventLoopDelayMs(),
    };
    // 503 so a load check, the upgrade script or the monitor sees a problem without reading
    // the body; screens read the body either way.
    return reply.status(database === 'down' ? 503 : 200).send(body);
  });
  done();
};
