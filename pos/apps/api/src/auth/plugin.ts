import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { IntegrationScope, Permission } from '@cassidys/contracts';
import type { DeviceRow } from '@cassidys/database';
import { ApiError } from '../errors';
import type { AuthService, IntegrationPrincipal, StaffPrincipal } from './service';

export const DEVICE_TOKEN_HEADER = 'x-device-token';
/** Integration API key header (M7-T03a); redacted in logs. */
export const API_KEY_HEADER = 'x-api-key';

/**
 * Per-route opt-in: `{ config: { auth: { permission: 'MENU_PUBLISH' } } }`.
 * `staff` (default) needs a session; `device` needs only a paired device;
 * `integration` needs an integration API key and must name its scope (`'any'` only
 * for routes every integration may call, like whoami), so a route cannot forget it.
 */
export type AuthRouteConfig =
  | { mode?: 'staff' | 'device'; permission?: Permission }
  | { mode: 'integration'; scope: IntegrationScope | 'any' };

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: AuthRouteConfig;
    /** Open to anyone on the LAN (M10-T02): every route says `auth` or `public: true`. */
    public?: true;
  }
  interface FastifyInstance {
    /** Every route and what it needs, for the access review (route-access.test.ts). */
    routeAccess: RouteAccess[];
  }
  interface FastifyRequest {
    staff: StaffPrincipal | undefined;
    device: DeviceRow | undefined;
    integration: IntegrationPrincipal | undefined;
  }
}

export function bearer(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim();
}

function deviceToken(request: FastifyRequest): string | undefined {
  const raw = request.headers[DEVICE_TOKEN_HEADER];
  return Array.isArray(raw) ? raw[0] : raw;
}

export interface RouteAccess {
  method: string;
  url: string;
  /** 'public', 'device', 'integration', 'staff' (any signed-in person) or a permission. */
  access: string;
}

/**
 * Authentication hook (BLUEPRINT §11.1; M3-T02). Installed on the root
 * instance before the idempotency hook, so an unauthenticated retry is never
 * recorded as the idempotent answer. Routes without an `auth` config stay
 * open (health, menu, quote).
 */
export function installAuth(
  app: FastifyInstance,
  opts: { service: () => AuthService | undefined },
): void {
  // M10-T02: a route that declares nothing would be open, silently. Refuse to start instead.
  const routes: RouteAccess[] = [];
  app.decorate('routeAccess', routes);
  app.addHook('onRoute', (route) => {
    const all = [route.method].flat();
    const cfg = route.config as { auth?: AuthRouteConfig; public?: true } | undefined;
    // Every method is checked, HEAD included (the automatic HEAD twin of a GET carries the
    // GET's config, so it passes); only the list of routes leaves HEAD out.
    if (cfg?.auth === undefined && cfg?.public !== true)
      throw new Error(
        `Route ${all.join(',')} ${route.url} declares neither auth nor public: true (M10-T02)`,
      );
    const methods = all.filter((m) => m !== 'HEAD');
    for (const method of methods)
      routes.push({
        method,
        url: route.url,
        access:
          cfg.auth === undefined
            ? 'public'
            : cfg.auth.mode === 'integration'
              ? 'integration'
              : cfg.auth.mode === 'device'
                ? 'device'
                : (cfg.auth.permission ?? 'staff'),
      });
  });

  app.decorateRequest('staff', undefined);
  app.decorateRequest('device', undefined);
  app.decorateRequest('integration', undefined);

  app.addHook('preHandler', async (request) => {
    const cfg = request.routeOptions.config.auth;
    if (cfg === undefined) return;
    const service = opts.service();
    if (service === undefined) {
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Staff sign-in needs the hub database', {
        retryable: true,
      });
    }
    if (cfg.mode === 'integration') {
      const raw = request.headers[API_KEY_HEADER];
      request.integration = await service.integration(Array.isArray(raw) ? raw[0] : raw, cfg.scope);
      return;
    }
    if (cfg.mode === 'device') {
      request.device = await service.device(deviceToken(request));
      return;
    }
    const principal = await service.authenticate(bearer(request));
    request.staff = principal;
    if (cfg.permission !== undefined && !principal.permissions.includes(cfg.permission)) {
      throw new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
        details: { permission: cfg.permission },
      });
    }
  });
}

/** The signed-in principal on a route that declared `auth`; throws if the hook did not run. */
export function requireStaff(request: FastifyRequest): StaffPrincipal {
  if (request.staff === undefined) throw ApiError.unauthorized();
  return request.staff;
}

export function requireDevice(request: FastifyRequest): DeviceRow {
  if (request.device === undefined) {
    throw new ApiError(401, 'DEVICE_TOKEN_REQUIRED', 'This device is not paired with the hub');
  }
  return request.device;
}

export function requireIntegration(request: FastifyRequest): IntegrationPrincipal {
  if (request.integration === undefined)
    throw new ApiError(401, 'INTEGRATION_KEY_REQUIRED', 'Send the integration key as X-Api-Key');
  return request.integration;
}
