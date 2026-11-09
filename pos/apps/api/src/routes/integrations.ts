import type { FastifyPluginCallback } from 'fastify';
import type { IntegrationWhoami } from '@cassidys/contracts';
import { requireIntegration } from '../auth/plugin';

/**
 * Integration routes (M7). GET /v1/integrations/whoami lets an integration (the AI
 * phone agent) check its key: which key, which scope. It never returns the key.
 */
export const integrationRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.get(
    '/integrations/whoami',
    { config: { auth: { mode: 'integration', scope: 'any' } } },
    (request): IntegrationWhoami => {
      const who = requireIntegration(request);
      return { name: who.name, scope: who.scope, keyPrefix: who.keyPrefix };
    },
  );
  done();
};
