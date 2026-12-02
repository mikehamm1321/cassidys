import { request } from './menu-admin';
import { setDeviceToken, setStaffToken } from './session';

/** Shapes from apps/api routes/auth.ts, routes/devices.ts (contracts grow typed responses later). */
export interface EmployeeSummary {
  id: string;
  displayName: string;
  roleId: string;
}

export interface StaffPrincipal {
  sessionId: string;
  locationId: string;
  deviceId: string;
  employee: EmployeeSummary;
  permissions: string[];
}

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

/** Trade a pairing code (from `pnpm hub:pair` or a manager) for this machine's device token. */
export async function pairDevice(pairingCode: string, name: string): Promise<void> {
  const res = await request<RegisterDeviceResponse>('POST', '/v1/devices/register', {
    body: JSON.stringify({ pairingCode, name, kind: 'TERMINAL' }),
  });
  setDeviceToken(res.deviceToken);
}

export async function employeesForPicker(): Promise<EmployeeSummary[]> {
  const res = await request<{ employees: EmployeeSummary[] }>('GET', '/v1/auth/employees');
  return res.employees;
}

export async function loginWithPin(pin: string, employeeId?: string): Promise<StaffPrincipal> {
  const res = await request<PinLoginResponse>('POST', '/v1/auth/pin', {
    body: JSON.stringify(employeeId === undefined ? { pin } : { pin, employeeId }),
  });
  setStaffToken(res.token);
  return {
    sessionId: res.session.id,
    locationId: '',
    deviceId: res.session.deviceId,
    employee: res.session.employee,
    permissions: res.session.permissions,
  };
}

export function currentSession(): Promise<StaffPrincipal> {
  return request<StaffPrincipal>('GET', '/v1/auth/session');
}

export async function logout(): Promise<void> {
  try {
    await request<unknown>('POST', '/v1/auth/logout');
  } finally {
    setStaffToken(undefined);
  }
}
