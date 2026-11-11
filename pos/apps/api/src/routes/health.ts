import type { FastifyPluginCallback } from 'fastify';
import { ping } from '@cassidys/database';

export interface HealthResponse {
  status: 'ok';
  service: 'cassidys-hub-api';
  version: string;
  locationId: string;
  /** The shop this hub serves, for screen headers. */
  location: { id: string; name: string };
  time: string;
  uptimeSeconds: number;
  /** Subsystem checks are added as they exist (DB in M1-T04, printers in M4, sync in M8). */
  checks: Record<string, 'ok' | 'degraded' | 'down' | 'not_configured'>;
  /** Card-present payments are configured on this hub (terminals show "Pay by card"). */
  cardPayments: boolean;
  /** This hub takes orders from the shop's website (terminals show the Web orders list). */
  onlineOrdering: boolean;
  /** Whether the shop's internet answers (BLUEPRINT §5.2): cards need it. `off`: not checked. */
  internet: 'up' | 'down' | 'unknown' | 'off';
}

export const healthRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get('/health', { config: { public: true } }, async (): Promise<HealthResponse> => {
    const now = app.clock.now();
    let database: HealthResponse['checks'][string] = 'not_configured';
    if (app.db !== undefined) {
      try {
        await ping(app.db);
        database = 'ok';
      } catch (err) {
        app.log.warn({ err }, 'health: database check failed');
        database = 'down';
      }
    }
    return {
      status: 'ok',
      service: 'cassidys-hub-api',
      version: app.config.APP_VERSION,
      locationId: app.config.LOCATION_ID,
      location: { id: app.locationId, name: app.location.name },
      time: now.toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((now.getTime() - app.startedAt.getTime()) / 1000)),
      checks: { database },
      cardPayments: app.cards !== undefined,
      onlineOrdering: app.onlineIntake !== undefined,
      internet: app.internet.state,
    };
  });
  done();
};
