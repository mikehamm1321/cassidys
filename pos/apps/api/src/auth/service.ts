import type {
  CreateEmployeeRequest,
  Device,
  Employee,
  EmployeeSummary,
  IntegrationScope,
  ManagerOverrideRequest,
  ManagerOverrideResponse,
  PairingCodeResponse,
  Permission,
  PinLoginRequest,
  PinLoginResponse,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
  RoleId,
} from '@cassidys/contracts';
import {
  hashPin,
  newPairingCode,
  newToken,
  tokenHash,
  verifyPin,
  type DeviceRow,
  type EmployeeRow,
  type StaffStore,
  type IntegrationKeyStore,
} from '@cassidys/database';
import type { Clock, IdGen } from '@cassidys/domain';
import { ApiError } from '../errors';

/** Where a PIN was typed, for the audit of wrong PINs. */
export type PinSource = 'SIGN_IN' | 'TIME_CLOCK' | 'APPROVAL' | 'STAFF_PIN_SET';

/** A terminal's PIN-try count restarts this long after the first try in its window (M10-T01). */
export const PIN_WINDOW_SECONDS = 15 * 60;

export interface AuthPolicy {
  /** Session ends after this many seconds without a request (shared terminals: short). */
  idleSeconds: number;
  /**
   * The idle time for a driver on a paired driver phone, and nobody else: a manager or
   * cashier signing in on that phone, and a driver on a shop terminal, get `idleSeconds`.
   */
  driverPhoneIdleSeconds: number;
  /**
   * The idle time for a cook on a paired kitchen screen, and nobody else. A wall screen is
   * read, not touched: at the terminal time it would lock itself in every quiet spell and
   * hide the next ticket. A cook's rights are the menu and bumping tickets, nothing more.
   */
  kitchenScreenIdleSeconds: number;
  /** Session ends this many seconds after login no matter what. */
  maxSeconds: number;
  pinMaxFailures: number;
  pinLockoutSeconds: number;
  overrideSeconds: number;
  pairingSeconds: number;
  /** A WebSocket ticket (POST /v1/auth/ws-ticket) must be redeemed within this long; single use. */
  wsTicketSeconds: number;
}

/**
 * How long a new session may sit idle. Two pairs get a longer time, and only as a pair: a
 * driver on a device paired as a driver phone (kind DISPATCH), and a cook on a device paired
 * as a kitchen screen (kind KDS). The role keeps manager rights off a device left unlocked,
 * and the device kind keeps the shared shop terminals short for everyone.
 */
export function idleSecondsFor(
  policy: Pick<AuthPolicy, 'idleSeconds' | 'driverPhoneIdleSeconds' | 'kitchenScreenIdleSeconds'>,
  deviceKind: string,
  roleId: string,
): number {
  if (deviceKind === 'DISPATCH' && roleId === 'DRIVER')
    return Math.max(policy.idleSeconds, policy.driverPhoneIdleSeconds);
  if (deviceKind === 'KDS' && roleId === 'COOK')
    return Math.max(policy.idleSeconds, policy.kitchenScreenIdleSeconds);
  return policy.idleSeconds;
}

/** Who is on the other end of a WebSocket (BLUEPRINT §11.3): a paired device, maybe with a signed-in employee. */
export interface WsPrincipal {
  locationId: string;
  deviceId: string;
  employeeId: string | null;
  permissions?: readonly Permission[];
  /** The staff session the ticket was issued under; null for a device-only screen (A6-05). */
  sessionId?: string | null;
}

export interface StaffPrincipal {
  sessionId: string;
  locationId: string;
  deviceId: string;
  employee: EmployeeSummary;
  permissions: Permission[];
  /** Seconds of inactivity after which this session ends (terminals lock locally on it). */
  idleTimeoutSeconds: number;
}

/** The integration (not a person) calling an integration route (M7-T03a). */
export interface IntegrationPrincipal {
  keyId: string;
  name: string;
  scope: IntegrationScope;
  keyPrefix: string;
}

export interface AuthDeps {
  store: StaffStore;
  /** Integration API keys; absent without a database. */
  integrationKeys?: IntegrationKeyStore | undefined;
  clock: Clock;
  idGen: IdGen;
  readonly locationId: string;
  policy: AuthPolicy;
}

const TOUCH_INTERVAL_MS = 10_000;

const plusSeconds = (d: Date, s: number): Date => new Date(d.getTime() + s * 1000);
const isLocked = (until: Date | null, now: Date): boolean => until !== null && until > now;
/**
 * The employees a PIN given without a name is tried against. A locked employee is left out:
 * their PIN is then a wrong PIN like any other (it spends the terminal's try and is recorded),
 * so nothing in the answer says it was right.
 */
const notLocked = (employees: readonly EmployeeRow[], now: Date): EmployeeRow[] =>
  employees.filter((e) => !isLocked(e.lockedUntil, now));
const secondsLeft = (until: Date, now: Date): number =>
  Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));
const summary = (e: EmployeeRow): EmployeeSummary => ({
  id: e.id,
  displayName: e.displayName,
  roleId: e.roleId,
});

/**
 * Staff authentication (BLUEPRINT §11.1, §14; M3-T02).
 *
 * - A terminal first trades a pairing code (minted on the hub) for a device token.
 * - Staff log in with a PIN from a registered device; failures are counted per
 *   device (and per employee when one was named) and lock for a while.
 * - Sessions are opaque bearer tokens with idle and absolute expiry.
 * - A manager override is a second PIN, checked against the permission needed
 *   and recorded with a reason.
 */
export class AuthService {
  /** Outstanding WebSocket tickets, hashed; the hub is one process, so memory is enough. */
  private readonly wsTickets = new Map<string, { principal: WsPrincipal; expiresAt: Date }>();

  constructor(private readonly deps: AuthDeps) {}

  // ---- WebSocket tickets ------------------------------------------------------------

  /**
   * Browsers cannot set headers on a WebSocket upgrade, so the terminal first
   * asks for a short-lived single-use ticket and puts it in the URL. Tickets
   * are random, expire in seconds and die on first use, so a logged URL is
   * worthless.
   */
  issueWsTicket(
    device: DeviceRow,
    staff: StaffPrincipal | undefined,
  ): { ticket: string; expiresAt: Date } {
    const now = this.deps.clock.now();
    this.pruneWsTickets(now);
    const ticket = newToken();
    const expiresAt = plusSeconds(now, this.deps.policy.wsTicketSeconds);
    this.wsTickets.set(tokenHash(ticket), {
      principal: {
        locationId: device.locationId,
        deviceId: device.id,
        employeeId: staff?.employee.id ?? null,
        permissions: staff?.permissions ?? [],
        sessionId: staff?.sessionId ?? null,
      },
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  /** Spend a ticket; undefined when unknown, used or expired. */
  redeemWsTicket(ticket: string | undefined): WsPrincipal | undefined {
    if (ticket === undefined || ticket === '') return undefined;
    const now = this.deps.clock.now();
    this.pruneWsTickets(now);
    const key = tokenHash(ticket);
    const found = this.wsTickets.get(key);
    if (found === undefined) return undefined;
    this.wsTickets.delete(key);
    return found.expiresAt > now ? found.principal : undefined;
  }

  private pruneWsTickets(now: Date): void {
    for (const [key, t] of this.wsTickets) if (t.expiresAt <= now) this.wsTickets.delete(key);
  }

  // ---- integrations --------------------------------------------------------------

  /**
   * Resolve the `X-Api-Key` header to a live key of this location (M7-T03a). One
   * answer for every unknown key, so callers learn nothing about which keys exist; a
   * key for another scope is a 403. Use is recorded at most once a minute.
   */
  async integration(
    key: string | undefined,
    // 'any' must be explicit: a route that leaves the scope out (JS, a cast) is refused.
    scope: IntegrationScope | 'any',
  ): Promise<IntegrationPrincipal> {
    const keys = this.deps.integrationKeys;
    if (keys === undefined)
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Integrations need the hub database', {
        retryable: true,
      });
    if (key === undefined || key === '')
      throw new ApiError(401, 'INTEGRATION_KEY_REQUIRED', 'Send the integration key as X-Api-Key');
    const row = await keys.byKey(key);
    if (row?.locationId !== this.deps.locationId || row.revokedAt !== null)
      throw new ApiError(401, 'INTEGRATION_KEY_INVALID', 'This integration key is not valid here');
    if (scope !== 'any' && row.scope !== scope)
      throw new ApiError(403, 'INTEGRATION_SCOPE_DENIED', `This key cannot be used for ${scope}`);
    const now = this.deps.clock.now();
    await keys.touch(row.id, now, new Date(now.getTime() - 60_000));
    return { keyId: row.id, name: row.name, scope: row.scope, keyPrefix: row.keyPrefix };
  }

  // ---- devices -----------------------------------------------------------------

  /** Resolve the `X-Device-Token` header to a registered, live device of this location. */
  async device(token: string | undefined): Promise<DeviceRow> {
    if (token === undefined || token === '') {
      throw new ApiError(401, 'DEVICE_TOKEN_REQUIRED', 'This device is not paired with the hub');
    }
    const device = await this.deps.store.deviceByTokenHash(tokenHash(token));
    if (device?.locationId !== this.deps.locationId) {
      throw new ApiError(401, 'DEVICE_UNKNOWN', 'This device is not paired with the hub');
    }
    if (device.revokedAt !== null) {
      throw new ApiError(401, 'DEVICE_REVOKED', 'This device was removed; pair it again');
    }
    return device;
  }

  async registerDevice(
    request: RegisterDeviceRequest,
    requestId: string | null,
  ): Promise<RegisterDeviceResponse> {
    const { store, clock, idGen, locationId } = this.deps;
    const now = clock.now();
    const deviceId = idGen.next();
    const ok = await store.consumePairingCode(
      locationId,
      tokenHash(request.pairingCode),
      deviceId,
      now,
    );
    if (!ok) {
      throw new ApiError(
        401,
        'PAIRING_CODE_INVALID',
        'That pairing code is wrong, used or expired',
      );
    }
    const token = newToken();
    const device = await store.registerDevice({
      id: deviceId,
      locationId,
      kind: request.kind,
      name: request.name,
      tokenHash: tokenHash(token),
      now,
    });
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'DEVICE_REGISTERED',
      deviceId,
      targetType: 'device',
      targetId: deviceId,
      details: { name: request.name, kind: request.kind },
      requestId,
    });
    return { device: toDevice(device), deviceToken: token };
  }

  async createPairingCode(by: StaffPrincipal | null): Promise<PairingCodeResponse> {
    const { store, clock, idGen, locationId, policy } = this.deps;
    const now = clock.now();
    const code = newPairingCode();
    const expiresAt = plusSeconds(now, policy.pairingSeconds);
    await store.createPairingCode({
      id: idGen.next(),
      locationId,
      codeHash: tokenHash(code),
      createdByEmployeeId: by?.employee.id ?? null,
      now,
      expiresAt,
    });
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'PAIRING_CODE_ISSUED',
      actorEmployeeId: by?.employee.id ?? null,
      deviceId: by?.deviceId ?? null,
    });
    return { pairingCode: code, expiresAt: expiresAt.toISOString() };
  }

  async listDevices(): Promise<Device[]> {
    return (await this.deps.store.listDevices(this.deps.locationId)).map(toDevice);
  }

  async revokeDevice(by: StaffPrincipal, deviceId: string): Promise<void> {
    const { store, clock, idGen, locationId } = this.deps;
    const device = await store.getDevice(deviceId);
    if (device?.locationId !== locationId) throw ApiError.notFound('Device');
    await store.revokeDevice(deviceId, clock.now());
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'DEVICE_REVOKED',
      actorEmployeeId: by.employee.id,
      deviceId: by.deviceId,
      targetType: 'device',
      targetId: deviceId,
    });
  }

  // ---- login / sessions ----------------------------------------------------------

  /** Active employees for the terminal's staff picker (names only; never hashes). */
  async employeesForPicker(): Promise<EmployeeSummary[]> {
    const rows = await this.deps.store.listEmployees(this.deps.locationId, { activeOnly: true });
    return rows.map(summary);
  }

  async login(device: DeviceRow, request: PinLoginRequest): Promise<PinLoginResponse> {
    const { store, clock, idGen, locationId, policy } = this.deps;
    const matched = await this.identify(device, request);
    const now = clock.now();
    await store.touchDevice(device.id, now);
    const token = newToken();
    const sessionId = idGen.next();
    const expiresAt = plusSeconds(now, policy.maxSeconds);
    const idleTimeoutSeconds = idleSecondsFor(policy, device.kind, matched.roleId);
    await store.createSession({
      id: sessionId,
      locationId,
      employeeId: matched.id,
      deviceId: device.id,
      tokenHash: tokenHash(token),
      now,
      expiresAt,
      idleTimeoutSeconds,
    });
    return {
      token,
      session: {
        id: sessionId,
        employee: summary(matched),
        permissions: await this.permissionsFor(matched.roleId),
        deviceId: device.id,
        issuedAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
        idleTimeoutSeconds,
      },
    };
  }

  /**
   * Who this PIN belongs to, with the same lockouts as sign-in (device and employee
   * failure counts): used by sign-in and by time clock punches (M9-T08b), which identify
   * the employee without starting a session.
   */
  async identify(
    device: DeviceRow,
    request: PinLoginRequest,
    source: PinSource = 'SIGN_IN',
  ): Promise<EmployeeRow> {
    const { store, clock, locationId, policy } = this.deps;
    const now = clock.now();
    const active = await store.listEmployees(locationId, { activeOnly: true });
    const named =
      request.employeeId === undefined
        ? undefined
        : active.find((e) => e.id === request.employeeId);
    // A locked employee's PIN is not looked at (security review S-3, 2026-11-24). The lock
    // used to be checked after the PIN matched, so "locked" meant "that PIN was right". By
    // name: refused before anything is tried, the same for every PIN, no try spent.
    if (named !== undefined && isLocked(named.lockedUntil, now))
      throw lockedError('EMPLOYEE_LOCKED', named.lockedUntil, now);
    const matched = await this.tryPin(
      device.id,
      request.pin,
      request.employeeId === undefined ? notLocked(active, now) : named ? [named] : [],
      now,
      { source, employeeId: null },
    );
    if (matched === undefined) {
      if (named !== undefined)
        await store.recordEmployeePinFailure(named.id, now, {
          maxFailures: policy.pinMaxFailures,
          lockoutSeconds: policy.pinLockoutSeconds,
        });
      throw new ApiError(401, 'PIN_INVALID', 'Wrong PIN');
    }
    await store.clearEmployeePinFailures(matched.id, now);
    return matched;
  }

  /**
   * M10-T01: every way to try a PIN (sign-in, time clock, manager approval) spends the
   * terminal's budget: a try is taken before the PIN is checked (so guesses sent at once
   * count too), a wrong PIN keeps it, a right one gives back only its own try (signing in
   * with your own PIN buys no more guesses). Five wrong in the window lock the terminal.
   */
  private async tryPin(
    deviceId: string,
    pin: string,
    candidates: readonly EmployeeRow[],
    now: Date,
    by: { source: PinSource; employeeId: string | null },
  ): Promise<EmployeeRow | undefined> {
    const { store, idGen, locationId, policy } = this.deps;
    const lockout = (until: Date) =>
      store.audit({
        id: idGen.next(),
        locationId,
        action: 'DEVICE_LOCKED',
        deviceId,
        details: { failures: policy.pinMaxFailures, until: until.toISOString() },
      });
    const claim = await store.claimDevicePinAttempt(deviceId, now, {
      maxFailures: policy.pinMaxFailures,
      lockoutSeconds: policy.pinLockoutSeconds,
      windowSeconds: PIN_WINDOW_SECONDS,
    });
    if (!claim.allowed) {
      if (claim.lockedNow && claim.lockedUntil !== null) await lockout(claim.lockedUntil);
      throw lockedError('DEVICE_LOCKED', claim.lockedUntil, now);
    }
    for (const employee of candidates)
      if (await verifyPin(pin, employee.pinHash)) {
        await store.refundDevicePinAttempt(deviceId, claim.windowStartedAt);
        return employee;
      }
    // Every wrong PIN leaves a trace (never the PIN itself), so slow guessing that stays under
    // the lockout still shows: the monitor alerts the owner when they pile up (M10-T01).
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'PIN_REJECTED',
      deviceId,
      ...(by.employeeId === null ? {} : { actorEmployeeId: by.employeeId }),
      details: { source: by.source, tries: claim.attempts },
    });
    if (claim.attempts >= policy.pinMaxFailures) {
      const until = await store.lockDevicePins(deviceId, now, policy.pinLockoutSeconds);
      await lockout(until);
      throw lockedError('DEVICE_LOCKED', until, now);
    }
    return undefined;
  }

  /** Resolve a bearer token to a live session, sliding the idle window. */
  async authenticate(token: string | undefined): Promise<StaffPrincipal> {
    if (token === undefined || token === '') throw ApiError.unauthorized('Sign in with your PIN');
    const { store, clock } = this.deps;
    const found = await store.sessionByTokenHash(tokenHash(token));
    if (found === undefined) {
      throw new ApiError(401, 'SESSION_INVALID', 'Sign in again');
    }
    const { session, employee } = found;
    if (
      session.locationId !== this.deps.locationId ||
      employee.locationId !== this.deps.locationId
    ) {
      throw new ApiError(401, 'SESSION_INVALID', 'Sign in at this location');
    }
    const now = clock.now();
    if (session.revokedAt !== null || !employee.active) {
      throw new ApiError(401, 'SESSION_REVOKED', 'You were signed out; sign in again');
    }
    const idleDeadline = plusSeconds(session.lastSeenAt, session.idleTimeoutSeconds);
    if (session.expiresAt <= now || idleDeadline <= now) {
      await store.revokeSession(session.id, now, idleDeadline <= now ? 'idle' : 'expired');
      throw new ApiError(401, 'SESSION_EXPIRED', 'Your session timed out; sign in again');
    }
    if (now.getTime() - session.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
      await store.touchSession(session.id, now);
    }
    return {
      sessionId: session.id,
      locationId: session.locationId,
      deviceId: session.deviceId,
      employee: summary(employee),
      permissions: await this.permissionsFor(employee.roleId),
      idleTimeoutSeconds: session.idleTimeoutSeconds,
    };
  }

  async logout(principal: StaffPrincipal): Promise<void> {
    await this.deps.store.revokeSession(principal.sessionId, this.deps.clock.now(), 'logout');
  }

  // ---- manager override ------------------------------------------------------------

  async override(
    by: StaffPrincipal,
    request: ManagerOverrideRequest,
    requestId: string | null,
  ): Promise<ManagerOverrideResponse> {
    const { store, clock, idGen, locationId, policy } = this.deps;
    const now = clock.now();
    // A locked employee's PIN approves nothing and is answered like a wrong one (S-3).
    const employees = notLocked(await store.listEmployees(locationId, { activeOnly: true }), now);
    // The approver's PIN is tried against the requesting terminal's budget (M10-T01).
    const approver = await this.tryPin(by.deviceId, request.pin, employees, now, {
      source: 'APPROVAL',
      employeeId: by.employee.id,
    });
    if (approver === undefined) throw new ApiError(401, 'PIN_INVALID', 'Wrong PIN');
    const permissions = await this.permissionsFor(approver.roleId);
    if (!permissions.includes(request.permission)) {
      // Who asked and whose PIN it was, for the owner: never in the answer (M10-T01).
      await store.audit({
        id: idGen.next(),
        locationId,
        action: 'OVERRIDE_DENIED',
        actorEmployeeId: by.employee.id,
        deviceId: by.deviceId,
        details: { permission: request.permission, pinOwnerId: approver.id },
        ...(requestId === null ? {} : { requestId }),
      });
      throw new ApiError(403, 'OVERRIDE_DENIED', 'That PIN cannot approve this', {
        details: { permission: request.permission },
      });
    }
    const id = idGen.next();
    const expiresAt = plusSeconds(now, policy.overrideSeconds);
    await store.createOverride({
      id,
      locationId,
      approvedByEmployeeId: approver.id,
      requestedBySessionId: by.sessionId,
      deviceId: by.deviceId,
      permission: request.permission,
      reason: request.reason,
      createdAt: now,
      expiresAt,
      // The change it approves (M6-T10d): an order write spends it only for that change.
      challenge: request.challenge ?? null,
    });
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'MANAGER_OVERRIDE',
      actorEmployeeId: approver.id,
      deviceId: by.deviceId,
      targetType: 'employee',
      targetId: by.employee.id,
      reason: request.reason,
      details: {
        permission: request.permission,
        overrideId: id,
        ...(request.challenge === undefined ? {} : { challenge: request.challenge }),
      },
      requestId,
    });
    return {
      overrideId: id,
      approvedBy: summary(approver),
      permission: request.permission,
      expiresAt: expiresAt.toISOString(),
    };
  }

  // ---- staff management ------------------------------------------------------------

  async listEmployees(): Promise<Employee[]> {
    return (await this.deps.store.listEmployees(this.deps.locationId)).map(toEmployee);
  }

  async createEmployee(by: StaffPrincipal, request: CreateEmployeeRequest): Promise<Employee> {
    const { store, clock, idGen, locationId } = this.deps;
    this.assertOwnerFor(by, request.roleId);
    await this.assertPinUnused(by, request.pin);
    const now = clock.now();
    const id = idGen.next();
    await store.createEmployee({
      id,
      locationId,
      displayName: request.displayName,
      roleId: request.roleId,
      pinHash: await hashPin(request.pin),
      now,
    });
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'STAFF_CREATED',
      actorEmployeeId: by.employee.id,
      deviceId: by.deviceId,
      targetType: 'employee',
      targetId: id,
      details: { roleId: request.roleId },
    });
    const row = await store.getEmployee(id);
    if (row === undefined) throw new Error('employee vanished after insert');
    return toEmployee(row);
  }

  async setPin(by: StaffPrincipal, employeeId: string, pin: string): Promise<void> {
    const { store, clock, idGen, locationId } = this.deps;
    const employee = await this.employeeOf(employeeId);
    // Setting someone's PIN is signing in as them: an owner's only by an owner.
    this.assertOwnerFor(by, employee.roleId);
    await this.assertPinUnused(by, pin, employee.id);
    const now = clock.now();
    await store.setEmployeePin(employee.id, await hashPin(pin), now);
    await store.revokeEmployeeSessions(employee.id, now, 'pin changed');
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'STAFF_PIN_SET',
      actorEmployeeId: by.employee.id,
      deviceId: by.deviceId,
      targetType: 'employee',
      targetId: employee.id,
    });
  }

  /**
   * Check, write and audit in one transaction under the location lock (see
   * StaffStore.withOwnerLock): the person is read again inside it, so the owner count and
   * their role are what the write will actually change.
   */
  async deactivate(by: StaffPrincipal, employeeId: string): Promise<void> {
    const { clock, idGen, locationId } = this.deps;
    await this.deps.store.withOwnerLock(locationId, async (store) => {
      const employee = await this.employeeOf(employeeId, store);
      if (employee.id === by.employee.id) {
        throw ApiError.conflict('CANNOT_DEACTIVATE_SELF', 'Ask another owner to deactivate you');
      }
      this.assertOwnerFor(by, employee.roleId);
      await this.assertNotLastOwner(employee, store);
      const now = clock.now();
      await store.setEmployeeActive(employee.id, false, now);
      await store.revokeEmployeeSessions(employee.id, now, 'deactivated');
      await store.audit({
        id: idGen.next(),
        locationId,
        action: 'STAFF_DEACTIVATED',
        actorEmployeeId: by.employee.id,
        deviceId: by.deviceId,
        targetType: 'employee',
        targetId: employee.id,
      });
    });
  }

  /**
   * Change someone's role; their next request already has the new role's permissions.
   * Same single transaction under the location lock as deactivate.
   */
  async setRole(by: StaffPrincipal, employeeId: string, roleId: RoleId): Promise<Employee> {
    const { clock, idGen, locationId } = this.deps;
    return this.deps.store.withOwnerLock(locationId, async (store) => {
      const employee = await this.employeeOf(employeeId, store);
      if (employee.id === by.employee.id) {
        // You could lock yourself out of this screen; another owner does it.
        throw ApiError.conflict('CANNOT_CHANGE_OWN_ROLE', 'Ask another owner to change your role');
      }
      this.assertOwnerFor(by, employee.roleId);
      this.assertOwnerFor(by, roleId);
      if (employee.roleId === roleId) return toEmployee(employee);
      if (roleId !== 'OWNER') await this.assertNotLastOwner(employee, store);
      await store.setEmployeeRole(employee.id, roleId, clock.now());
      await store.audit({
        id: idGen.next(),
        locationId,
        action: 'STAFF_ROLE_CHANGED',
        actorEmployeeId: by.employee.id,
        deviceId: by.deviceId,
        targetType: 'employee',
        targetId: employee.id,
        details: { from: employee.roleId, to: roleId },
      });
      return toEmployee(await this.employeeOf(employee.id, store));
    });
  }

  /**
   * Fix a misspelt name (w13). An owner's name only by an owner, like the rest of an owner's
   * account; anyone may rename themselves. The PIN is not touched and sessions stay.
   */
  async rename(by: StaffPrincipal, employeeId: string, displayName: string): Promise<Employee> {
    const { store, clock, idGen, locationId } = this.deps;
    const employee = await this.employeeOf(employeeId);
    if (employee.id !== by.employee.id) this.assertOwnerFor(by, employee.roleId);
    if (employee.displayName === displayName) return toEmployee(employee);
    await store.setEmployeeName(employee.id, displayName, clock.now());
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'STAFF_RENAMED',
      actorEmployeeId: by.employee.id,
      deviceId: by.deviceId,
      targetType: 'employee',
      targetId: employee.id,
      details: { from: employee.displayName, to: displayName },
    });
    return toEmployee(await this.employeeOf(employee.id));
  }

  /**
   * Bring a deactivated person back. Their old PIN may belong to someone else by now (PINs
   * are only unique among active staff, and hashes cannot be compared), so they get a new one.
   */
  async reactivate(by: StaffPrincipal, employeeId: string, pin: string): Promise<void> {
    const { store, clock, idGen, locationId } = this.deps;
    const employee = await this.employeeOf(employeeId);
    if (employee.active) {
      throw ApiError.conflict('EMPLOYEE_ACTIVE', 'This person is already active');
    }
    this.assertOwnerFor(by, employee.roleId);
    await this.assertPinUnused(by, pin, employee.id);
    const now = clock.now();
    await store.setEmployeePin(employee.id, await hashPin(pin), now);
    await store.setEmployeeActive(employee.id, true, now);
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'STAFF_REACTIVATED',
      actorEmployeeId: by.employee.id,
      deviceId: by.deviceId,
      targetType: 'employee',
      targetId: employee.id,
    });
  }

  // ---- helpers -------------------------------------------------------------------

  /**
   * The shop always keeps one active owner: only owners manage staff by default, but the
   * owner may give STAFF_MANAGE to another role, so this is not left to permissions alone.
   */
  /**
   * Owners are made and changed by owners only. The staff right can be given to another
   * role; without this, whoever holds it could make themselves an owner, or set the owner's
   * PIN and sign in as them.
   */
  private assertOwnerFor(by: StaffPrincipal, roleId: RoleId): void {
    if (roleId === 'OWNER' && by.employee.roleId !== 'OWNER')
      throw new ApiError(403, 'OWNER_ONLY', 'Only an owner can add or change an owner');
  }

  /** Call only inside StaffStore.withOwnerLock, with its store: the count is then still true at the write. */
  private async assertNotLastOwner(employee: EmployeeRow, store: StaffStore): Promise<void> {
    if (!employee.active || employee.roleId !== 'OWNER') return;
    if ((await store.countActiveOwners(this.deps.locationId)) <= 1) {
      throw ApiError.conflict('LAST_OWNER', 'The shop needs at least one active owner');
    }
  }

  async permissionsFor(roleId: RoleId): Promise<Permission[]> {
    // Revoked customer access must also block previously cached HTTP responses.
    // The small local role table is authoritative on every staff request.
    return (await this.deps.store.rolePermissions()).get(roleId) ?? [];
  }

  private async employeeOf(
    employeeId: string,
    store: StaffStore = this.deps.store,
  ): Promise<EmployeeRow> {
    const employee = await store.getEmployee(employeeId);
    if (employee?.locationId !== this.deps.locationId) {
      throw ApiError.notFound('Employee');
    }
    return employee;
  }

  /**
   * PIN-only login needs PINs unique per location. "Already in use" is a right guess at
   * someone's PIN (A6-06), so it spends the terminal's PIN budget like a wrong sign-in and is
   * recorded; a PIN nobody has gives its try back, as a right sign-in does.
   */
  private async assertPinUnused(
    by: StaffPrincipal,
    pin: string,
    exceptEmployeeId?: string,
  ): Promise<void> {
    const { store, clock, idGen, locationId, policy } = this.deps;
    const now = clock.now();
    const claim = await store.claimDevicePinAttempt(by.deviceId, now, {
      maxFailures: policy.pinMaxFailures,
      lockoutSeconds: policy.pinLockoutSeconds,
      windowSeconds: PIN_WINDOW_SECONDS,
    });
    if (!claim.allowed) {
      if (claim.lockedNow && claim.lockedUntil !== null)
        await this.auditLockout(by.deviceId, claim.lockedUntil);
      throw lockedError('DEVICE_LOCKED', claim.lockedUntil, now);
    }
    const employees = await store.listEmployees(locationId, { activeOnly: true });
    for (const e of employees) {
      if (e.id === exceptEmployeeId) continue;
      if (await verifyPin(pin, e.pinHash)) {
        // Never the PIN itself, nor whose it is: the owner sees who tried, and for whom.
        await store.audit({
          id: idGen.next(),
          locationId,
          action: 'PIN_REJECTED',
          deviceId: by.deviceId,
          actorEmployeeId: by.employee.id,
          details: {
            source: 'STAFF_PIN_SET' satisfies PinSource,
            reason: 'PIN_IN_USE',
            tries: claim.attempts,
            ...(exceptEmployeeId === undefined ? {} : { targetEmployeeId: exceptEmployeeId }),
          },
        });
        if (claim.attempts >= policy.pinMaxFailures) {
          const until = await store.lockDevicePins(by.deviceId, now, policy.pinLockoutSeconds);
          await this.auditLockout(by.deviceId, until);
          throw lockedError('DEVICE_LOCKED', until, now);
        }
        throw ApiError.conflict('PIN_IN_USE', 'That PIN is already in use; choose another');
      }
    }
    await store.refundDevicePinAttempt(by.deviceId, claim.windowStartedAt);
  }

  private async auditLockout(deviceId: string, until: Date): Promise<void> {
    const { store, idGen, locationId, policy } = this.deps;
    await store.audit({
      id: idGen.next(),
      locationId,
      action: 'DEVICE_LOCKED',
      deviceId,
      details: { failures: policy.pinMaxFailures, until: until.toISOString() },
    });
  }
}

function lockedError(
  code: 'DEVICE_LOCKED' | 'EMPLOYEE_LOCKED',
  until: Date | null,
  now: Date,
): ApiError {
  const retryAfterSeconds = until === null ? 0 : secondsLeft(until, now);
  return new ApiError(
    423,
    code,
    `Too many wrong PINs; try again in ${String(retryAfterSeconds)} seconds`,
    { details: { retryAfterSeconds }, retryable: true },
  );
}

function toDevice(d: DeviceRow): Device {
  return {
    id: d.id,
    name: d.name,
    kind: d.kind,
    registeredAt: d.registeredAt.toISOString(),
    lastSeenAt: d.lastSeenAt === null ? null : d.lastSeenAt.toISOString(),
    revokedAt: d.revokedAt === null ? null : d.revokedAt.toISOString(),
    lockedUntil: d.lockedUntil === null ? null : d.lockedUntil.toISOString(),
  };
}

function toEmployee(e: EmployeeRow): Employee {
  return {
    ...summary(e),
    active: e.active,
    lockedUntil: e.lockedUntil === null ? null : e.lockedUntil.toISOString(),
    createdAt: e.createdAt.toISOString(),
  };
}
