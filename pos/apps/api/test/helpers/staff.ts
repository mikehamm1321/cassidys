import type { FastifyInstance } from 'fastify';
import type { PinLoginResponse, RoleId } from '@cassidys/contracts';
import { hashPin, newToken, StaffStore, tokenHash, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';

export interface StaffLogin {
  employeeId: string;
  pin: string;
  token: string;
  headers: Record<string, string>;
}

export interface StaffFixture {
  deviceId: string;
  deviceToken: string;
  owner: StaffLogin;
  manager: StaffLogin;
  cashier: StaffLogin;
}

export const PINS: Record<'owner' | 'manager' | 'cashier', string> = {
  owner: '1111',
  manager: '2222',
  cashier: '3333',
};

/** Headers a paired terminal sends once staff signed in. */
export function staffHeaders(token: string, deviceToken: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'x-device-token': deviceToken };
}

export async function loginWithPin(
  app: FastifyInstance,
  deviceToken: string,
  pin: string,
  employeeId?: string,
): Promise<PinLoginResponse> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/auth/pin',
    headers: { 'x-device-token': deviceToken },
    payload: employeeId === undefined ? { pin } : { pin, employeeId },
  });
  if (res.statusCode !== 201) {
    throw new Error(`login failed: ${String(res.statusCode)} ${res.body}`);
  }
  return res.json<PinLoginResponse>();
}

/** Sign the three fixture employees in again (sessions idle out when tests advance the clock). */
export async function refreshLogins(
  app: FastifyInstance,
  staff: StaffFixture,
): Promise<StaffFixture> {
  const again = async (login: StaffLogin): Promise<StaffLogin> => {
    const { token } = await loginWithPin(app, staff.deviceToken, login.pin, login.employeeId);
    return { ...login, token, headers: staffHeaders(token, staff.deviceToken) };
  };
  return {
    ...staff,
    owner: await again(staff.owner),
    manager: await again(staff.manager),
    cashier: await again(staff.cashier),
  };
}

/**
 * Seed an owner, a manager and a cashier plus one paired terminal straight
 * into the database (as the dev seed does), then sign each in through the API.
 */
export async function seedStaff(
  db: Db,
  app: FastifyInstance,
  locationId: string,
  now: Date = new Date(),
): Promise<StaffFixture> {
  const store = new StaffStore(db);
  const make = async (displayName: string, roleId: RoleId, pin: string): Promise<string> => {
    const id = systemIdGen.next();
    await store.createEmployee({
      id,
      locationId,
      displayName,
      roleId,
      pinHash: await hashPin(pin),
      now,
    });
    return id;
  };
  const ownerId = await make('Owner', 'OWNER', PINS.owner);
  const managerId = await make('Manager', 'MANAGER', PINS.manager);
  const cashierId = await make('Cashier', 'CASHIER', PINS.cashier);

  const deviceToken = newToken();
  const deviceId = systemIdGen.next();
  await store.registerDevice({
    id: deviceId,
    locationId,
    kind: 'TERMINAL',
    name: 'Test terminal',
    tokenHash: tokenHash(deviceToken),
    now,
  });

  const login = async (employeeId: string, pin: string): Promise<StaffLogin> => {
    const { token } = await loginWithPin(app, deviceToken, pin, employeeId);
    return { employeeId, pin, token, headers: staffHeaders(token, deviceToken) };
  };
  return {
    deviceId,
    deviceToken,
    owner: await login(ownerId, PINS.owner),
    manager: await login(managerId, PINS.manager),
    cashier: await login(cashierId, PINS.cashier),
  };
}
