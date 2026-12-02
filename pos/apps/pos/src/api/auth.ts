import type { Permission } from '@cassidys/contracts';
import { request } from './request';
import { setDeviceToken, setStaffToken } from './session';

/** Shapes from apps/api routes/auth.ts and routes/devices.ts. */
export interface EmployeeSummary {
  id: string;
  displayName: string;
  roleId: string;
}

/** What the shell keeps about the signed-in employee. Never the token. */
export interface StaffSession {
  sessionId: string;
  deviceId: string;
  employee: EmployeeSummary;
  permissions: string[];
  /** Seconds of inactivity before the hub ends the session; the shell locks at the same time. */
  idleTimeoutSeconds: number;
}

/** The hub's default `SESSION_IDLE_SECONDS`; used when a restored session does not say. */
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 120;

interface PinLoginResponse {
  token: string;
  session: {
    id: string;
    employee: EmployeeSummary;
    permissions: string[];
    deviceId: string;
    expiresAt: string;
    idleTimeoutSeconds: number;
  };
}

interface RegisterDeviceResponse {
  deviceToken: string;
  device: { id: string; name: string; kind: string };
}

interface PrincipalResponse {
  sessionId: string;
  locationId: string;
  deviceId: string;
  employee: EmployeeSummary;
  permissions: string[];
  idleTimeoutSeconds?: number;
}

/** Trade a pairing code (from `pnpm hub:pair` or a manager) for this terminal's device token. */
export async function pairDevice(pairingCode: string, name: string): Promise<void> {
  const res = await request<RegisterDeviceResponse>('POST', '/v1/devices/register', {
    body: { pairingCode, name, kind: 'TERMINAL' },
  });
  setDeviceToken(res.deviceToken);
}

/** A fresh one-time pairing code (needs DEVICE_REGISTER): for a screen this person opens. */
export async function createPairingCode(): Promise<string> {
  const res = await request<{ pairingCode: string }>('POST', '/v1/devices/pairing-codes');
  return res.pairingCode;
}

export async function employeesForPicker(): Promise<EmployeeSummary[]> {
  const res = await request<{ employees: EmployeeSummary[] }>('GET', '/v1/auth/employees');
  return res.employees;
}

export async function loginWithPin(pin: string, employeeId?: string): Promise<StaffSession> {
  const res = await request<PinLoginResponse>('POST', '/v1/auth/pin', {
    body: employeeId === undefined ? { pin } : { pin, employeeId },
  });
  setStaffToken(res.token);
  return {
    sessionId: res.session.id,
    deviceId: res.session.deviceId,
    employee: res.session.employee,
    permissions: res.session.permissions,
    idleTimeoutSeconds: res.session.idleTimeoutSeconds,
  };
}

/**
 * After a page reload the tab still holds a staff token; ask the hub whether
 * it is alive. The principal does not carry the idle timeout, so the hub's
 * default applies until the next sign-in.
 */
export async function restoreSession(): Promise<StaffSession> {
  const res = await request<PrincipalResponse>('GET', '/v1/auth/session');
  return {
    sessionId: res.sessionId,
    deviceId: res.deviceId,
    employee: res.employee,
    permissions: res.permissions,
    idleTimeoutSeconds: res.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
  };
}

export interface ManagerApproval {
  overrideId: string;
  approvedBy: EmployeeSummary;
  permission: Permission;
  expiresAt: string;
}

/**
 * POST /v1/auth/override: a manager's PIN approves one action for the signed-in
 * cashier (BLUEPRINT §14, Q-07). The hub records who approved what and why. With the
 * refusal's challenge (M6-T10d) the approval is good once, for that same change, from
 * this session.
 */
export function managerOverride(
  pin: string,
  permission: Permission,
  reason: string,
  challenge?: string,
): Promise<ManagerApproval> {
  return request<ManagerApproval>('POST', '/v1/auth/override', {
    body: { pin, permission, reason, ...(challenge === undefined ? {} : { challenge }) },
  });
}

export async function logout(): Promise<void> {
  try {
    await request<undefined>('POST', '/v1/auth/logout');
  } finally {
    setStaffToken(undefined);
  }
}
