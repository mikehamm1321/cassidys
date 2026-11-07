import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Permission } from '@cassidys/contracts';
import type { DeviceRow } from '@cassidys/database';
import { ApiError } from '../errors';
import type { AuthService, StaffPrincipal } from './service';

export const DEVICE_TOKEN_HEADER = 'x-device-token';

/** Per-route opt-in: `{ config: { auth: { permission: 'MENU_PUBLISH' } } }`. */
export interface AuthRouteConfig {
  /** `staff` (default) needs a session; `device` needs only a paired device. */
  mode?: 'staff' | 'device';
  permission?: Permission;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: AuthRouteConfig;
  }
  interface FastifyRequest {
    staff: StaffPrincipal | undefined;
    device: DeviceRow | undefined;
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
  app.decorateRequest('staff', undefined);
  app.decorateRequest('device', undefined);

  app.addHook('preHandler', async (request) => {
    const cfg = request.routeOptions.config.auth;
    if (cfg === undefined) return;
    const service = opts.service();
    if (service === undefined) {
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Staff sign-in needs the hub database', {
        retryable: true,
      });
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
