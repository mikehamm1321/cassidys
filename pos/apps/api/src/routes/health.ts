import type { FastifyPluginCallback } from 'fastify';

export interface HealthResponse {
  status: 'ok';
  service: 'cassidys-hub-api';
  version: string;
  locationId: string;
  time: string;
  uptimeSeconds: number;
  /** Subsystem checks are added as they exist (DB in M1-T04, printers in M4, sync in M8). */
  checks: Record<string, 'ok' | 'degraded' | 'down' | 'not_configured'>;
}

export const healthRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get('/health', (): HealthResponse => {
    const now = app.clock.now();
    return {
      status: 'ok',
      service: 'cassidys-hub-api',
      version: app.config.APP_VERSION,
      locationId: app.config.LOCATION_ID,
      time: now.toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((now.getTime() - app.startedAt.getTime()) / 1000)),
      checks: {
        database: app.config.DATABASE_URL === undefined ? 'not_configured' : 'ok',
      },
    };
  });
  done();
};
