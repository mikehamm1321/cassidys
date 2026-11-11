import { sql } from 'kysely';
import type { DeviceKind, Permission, RoleId } from '@cassidys/contracts';
import type { Db } from '../db';

/**
 * Persistence for staff, devices, sessions and overrides (M3-T02). No
 * hashing or policy here: AuthService (apps/api) decides; this store reads
 * and writes rows. Every method takes explicit times from the caller's Clock.
 */

export interface EmployeeRow {
  id: string;
  locationId: string;
  displayName: string;
  roleId: RoleId;
  pinHash: string;
  active: boolean;
  failedPinAttempts: number;
  lockedUntil: Date | null;
  createdAt: Date;
}

export interface DeviceRow {
  id: string;
  locationId: string;
  kind: DeviceKind;
  name: string;
  registeredAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  failedPinAttempts: number;
  lockedUntil: Date | null;
}

export interface SessionRow {
  id: string;
  locationId: string;
  employeeId: string;
  deviceId: string;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  idleTimeoutSeconds: number;
  revokedAt: Date | null;
}

export interface OverrideRow {
  id: string;
  locationId: string;
  approvedByEmployeeId: string;
  requestedBySessionId: string | null;
  deviceId: string;
  permission: Permission;
  reason: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
  /** The change this approval is for (M6-T10d); null when none was named. */
  challenge: string | null;
}

export interface AuditEntry {
  id: string;
  locationId: string;
  action: string;
  actorEmployeeId?: string | null;
  deviceId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  reason?: string | null;
  details?: Record<string, unknown>;
  requestId?: string | null;
}

export class StaffStore {
  constructor(private readonly db: Db) {}

  // ---- roles -------------------------------------------------------------------

  async rolePermissions(): Promise<Map<RoleId, Permission[]>> {
    const rows = await this.db.selectFrom('roles').select(['id', 'permissions']).execute();
    return new Map(rows.map((r) => [r.id as RoleId, r.permissions as Permission[]]));
  }

  // ---- employees ---------------------------------------------------------------

  async createEmployee(input: {
    id: string;
    locationId: string;
    displayName: string;
    roleId: RoleId;
    pinHash: string;
    now: Date;
  }): Promise<void> {
    await this.db
      .insertInto('employees')
      .values({
        id: input.id,
        location_id: input.locationId,
        display_name: input.displayName,
        role_id: input.roleId,
        pin_hash: input.pinHash,
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: input.now,
        updated_at: input.now,
      })
      .execute();
  }

  async getEmployee(id: string): Promise<EmployeeRow | undefined> {
    const row = await this.db
      .selectFrom('employees')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : employeeRow(row);
  }

  async listEmployees(
    locationId: string,
    options: { activeOnly?: boolean } = {},
  ): Promise<EmployeeRow[]> {
    let q = this.db
      .selectFrom('employees')
      .selectAll()
      .where('location_id', '=', locationId)
      .orderBy('display_name');
    if (options.activeOnly === true) q = q.where('active', '=', true);
    return (await q.execute()).map(employeeRow);
  }

  async setEmployeePin(id: string, pinHash: string, now: Date): Promise<void> {
    await this.db
      .updateTable('employees')
      .set({ pin_hash: pinHash, failed_pin_attempts: 0, locked_until: null, updated_at: now })
      .where('id', '=', id)
      .execute();
  }

  async setEmployeeRole(id: string, roleId: RoleId, now: Date): Promise<void> {
    await this.db
      .updateTable('employees')
      .set({ role_id: roleId, updated_at: now })
      .where('id', '=', id)
      .execute();
  }

  async setEmployeeActive(id: string, active: boolean, now: Date): Promise<void> {
    await this.db
      .updateTable('employees')
      .set({ active, updated_at: now })
      .where('id', '=', id)
      .execute();
  }

  async setEmployeeName(id: string, displayName: string, now: Date): Promise<void> {
    await this.db
      .updateTable('employees')
      .set({ display_name: displayName, updated_at: now })
      .where('id', '=', id)
      .execute();
  }

  async countActiveOwners(locationId: string): Promise<number> {
    const row = await this.db
      .selectFrom('employees')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('location_id', '=', locationId)
      .where('active', '=', true)
      .where('role_id', '=', 'OWNER')
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /**
   * Run `work` in one transaction that first locks the location's row, so changes that could
   * leave the shop without an active owner (deactivate, role change) are checked and written
   * one at a time: two owners removing each other at the same instant cannot both pass.
   * FOR NO KEY UPDATE, not FOR UPDATE: rows that only reference the location (orders,
   * punches) are not held up by it. `work` gets a store bound to the transaction; whatever
   * it throws rolls everything back.
   */
  async withOwnerLock<T>(locationId: string, work: (store: StaffStore) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .execute();
      return work(new StaffStore(trx));
    });
  }

  async recordEmployeePinFailure(
    id: string,
    now: Date,
    policy: { maxFailures: number; lockoutSeconds: number },
  ): Promise<{ attempts: number; lockedUntil: Date | null }> {
    const row = await this.db
      .updateTable('employees')
      .set((eb) => ({ failed_pin_attempts: eb('failed_pin_attempts', '+', 1), updated_at: now }))
      .where('id', '=', id)
      .returning(['failed_pin_attempts'])
      .executeTakeFirstOrThrow();
    return this.applyLock('employees', id, row.failed_pin_attempts, now, policy);
  }

  async clearEmployeePinFailures(id: string, now: Date): Promise<void> {
    await this.db
      .updateTable('employees')
      .set({ failed_pin_attempts: 0, locked_until: null, updated_at: now })
      .where('id', '=', id)
      .execute();
  }

  // ---- devices -----------------------------------------------------------------

  async registerDevice(input: {
    id: string;
    locationId: string;
    kind: DeviceKind;
    name: string;
    tokenHash: string;
    now: Date;
  }): Promise<DeviceRow> {
    await this.db
      .insertInto('devices')
      .values({
        id: input.id,
        location_id: input.locationId,
        kind: input.kind,
        name: input.name,
        token_hash: input.tokenHash,
        registered_at: input.now,
        last_seen_at: input.now,
        revoked_at: null,
        failed_pin_attempts: 0,
        locked_until: null,
      })
      .execute();
    const row = await this.getDevice(input.id);
    if (row === undefined) throw new Error('device vanished after insert');
    return row;
  }

  async getDevice(id: string): Promise<DeviceRow | undefined> {
    const row = await this.db
      .selectFrom('devices')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : deviceRow(row);
  }

  async deviceByTokenHash(hash: string): Promise<DeviceRow | undefined> {
    const row = await this.db
      .selectFrom('devices')
      .selectAll()
      .where('token_hash', '=', hash)
      .executeTakeFirst();
    return row === undefined ? undefined : deviceRow(row);
  }

  async listDevices(locationId: string): Promise<DeviceRow[]> {
    const rows = await this.db
      .selectFrom('devices')
      .selectAll()
      .where('location_id', '=', locationId)
      .orderBy('registered_at')
      .execute();
    return rows.map(deviceRow);
  }

  async touchDevice(id: string, now: Date): Promise<void> {
    await this.db.updateTable('devices').set({ last_seen_at: now }).where('id', '=', id).execute();
  }

  async revokeDevice(id: string, now: Date): Promise<void> {
    await this.db
      .updateTable('devices')
      .set({ revoked_at: now, token_hash: null })
      .where('id', '=', id)
      .execute();
    await this.db
      .updateTable('staff_sessions')
      .set({ revoked_at: now, revoke_reason: 'device revoked' })
      .where('device_id', '=', id)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async recordDevicePinFailure(
    id: string,
    now: Date,
    policy: { maxFailures: number; lockoutSeconds: number },
  ): Promise<{ attempts: number; lockedUntil: Date | null }> {
    const row = await this.db
      .updateTable('devices')
      .set((eb) => ({ failed_pin_attempts: eb('failed_pin_attempts', '+', 1) }))
      .where('id', '=', id)
      .returning(['failed_pin_attempts'])
      .executeTakeFirstOrThrow();
    return this.applyLock('devices', id, row.failed_pin_attempts, now, policy);
  }

  /**
   * M10-T01: take one PIN try from the terminal's budget BEFORE the PIN is checked, in one
   * atomic update, so guesses sent at once cannot all pass a stale "not locked" read. The
   * count restarts when the window (from the first try in it) has passed. Over the budget,
   * the terminal locks and the try is refused unchecked.
   */
  async claimDevicePinAttempt(
    id: string,
    now: Date,
    policy: { maxFailures: number; lockoutSeconds: number; windowSeconds: number },
  ): Promise<{
    allowed: boolean;
    attempts: number;
    lockedUntil: Date | null;
    lockedNow: boolean;
    /** The window this try belongs to: its refund applies only there. */
    windowStartedAt: Date | null;
  }> {
    const windowStart = new Date(now.getTime() - policy.windowSeconds * 1000);
    const row = await this.db
      .updateTable('devices')
      .set({
        failed_pin_attempts: sql<number>`CASE
          WHEN locked_until > ${now} THEN failed_pin_attempts
          WHEN pin_window_started_at IS NULL OR pin_window_started_at <= ${windowStart} THEN 1
          ELSE failed_pin_attempts + 1 END`,
        pin_window_started_at: sql<Date | null>`CASE
          WHEN locked_until > ${now} THEN pin_window_started_at
          WHEN pin_window_started_at IS NULL OR pin_window_started_at <= ${windowStart} THEN ${now}::timestamptz
          ELSE pin_window_started_at END`,
      })
      .where('id', '=', id)
      .returning(['failed_pin_attempts', 'locked_until', 'pin_window_started_at'])
      .executeTakeFirstOrThrow();
    const windowStartedAt = row.pin_window_started_at;
    if (row.locked_until !== null && row.locked_until > now)
      return {
        allowed: false,
        attempts: row.failed_pin_attempts,
        lockedUntil: row.locked_until,
        lockedNow: false,
        windowStartedAt,
      };
    if (row.failed_pin_attempts > policy.maxFailures) {
      const lockedUntil = await this.lockDevicePins(id, now, policy.lockoutSeconds);
      return {
        allowed: false,
        attempts: row.failed_pin_attempts,
        lockedUntil,
        lockedNow: true,
        windowStartedAt,
      };
    }
    return {
      allowed: true,
      attempts: row.failed_pin_attempts,
      lockedUntil: null,
      lockedNow: false,
      windowStartedAt,
    };
  }

  /**
   * A correct PIN gives back only its own try, and only in the window it was taken from
   * (a refund landing after a new window opened must not erase that window's wrong PINs);
   * it never wipes earlier wrong ones.
   */
  async refundDevicePinAttempt(id: string, windowStartedAt: Date | null): Promise<void> {
    if (windowStartedAt === null) return;
    await this.db
      .updateTable('devices')
      .set({ failed_pin_attempts: sql<number>`GREATEST(failed_pin_attempts - 1, 0)` })
      .where('id', '=', id)
      .where('pin_window_started_at', '=', windowStartedAt)
      .where('failed_pin_attempts', '>', 0)
      .execute();
  }

  /** Lock the terminal's PIN entry; the count and window start again after it. */
  async lockDevicePins(id: string, now: Date, lockoutSeconds: number): Promise<Date> {
    const lockedUntil = new Date(now.getTime() + lockoutSeconds * 1000);
    await this.db
      .updateTable('devices')
      .set({ locked_until: lockedUntil, failed_pin_attempts: 0, pin_window_started_at: null })
      .where('id', '=', id)
      .execute();
    return lockedUntil;
  }

  async clearDevicePinFailures(id: string): Promise<void> {
    await this.db
      .updateTable('devices')
      .set({ failed_pin_attempts: 0, locked_until: null })
      .where('id', '=', id)
      .execute();
  }

  // ---- pairing codes -----------------------------------------------------------

  async createPairingCode(input: {
    id: string;
    locationId: string;
    codeHash: string;
    createdByEmployeeId: string | null;
    now: Date;
    expiresAt: Date;
  }): Promise<void> {
    await this.db
      .insertInto('device_pairing_codes')
      .values({
        id: input.id,
        location_id: input.locationId,
        code_hash: input.codeHash,
        created_by_employee_id: input.createdByEmployeeId,
        created_at: input.now,
        expires_at: input.expiresAt,
        used_at: null,
        used_by_device_id: null,
      })
      .execute();
  }

  /** Atomically mark a live, unused code as used; false when no such code. */
  async consumePairingCode(
    locationId: string,
    codeHash: string,
    deviceId: string,
    now: Date,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('device_pairing_codes')
      .set({ used_at: now, used_by_device_id: deviceId })
      .where('location_id', '=', locationId)
      .where('code_hash', '=', codeHash)
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  // ---- sessions ----------------------------------------------------------------

  async createSession(input: {
    id: string;
    locationId: string;
    employeeId: string;
    deviceId: string;
    tokenHash: string;
    now: Date;
    expiresAt: Date;
    idleTimeoutSeconds: number;
  }): Promise<void> {
    await this.db
      .insertInto('staff_sessions')
      .values({
        id: input.id,
        location_id: input.locationId,
        employee_id: input.employeeId,
        device_id: input.deviceId,
        token_hash: input.tokenHash,
        created_at: input.now,
        last_seen_at: input.now,
        expires_at: input.expiresAt,
        idle_timeout_seconds: input.idleTimeoutSeconds,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
  }

  async sessionByTokenHash(
    hash: string,
  ): Promise<{ session: SessionRow; employee: EmployeeRow } | undefined> {
    const row = await this.db
      .selectFrom('staff_sessions as s')
      .innerJoin('employees as e', 'e.id', 's.employee_id')
      .select([
        's.id as s_id',
        's.location_id as s_location_id',
        's.employee_id as s_employee_id',
        's.device_id as s_device_id',
        's.created_at as s_created_at',
        's.last_seen_at as s_last_seen_at',
        's.expires_at as s_expires_at',
        's.idle_timeout_seconds as s_idle',
        's.revoked_at as s_revoked_at',
      ])
      .selectAll('e')
      .where('s.token_hash', '=', hash)
      .executeTakeFirst();
    if (row === undefined) return undefined;
    return {
      session: {
        id: row.s_id,
        locationId: row.s_location_id,
        employeeId: row.s_employee_id,
        deviceId: row.s_device_id,
        createdAt: row.s_created_at,
        lastSeenAt: row.s_last_seen_at,
        expiresAt: row.s_expires_at,
        idleTimeoutSeconds: row.s_idle,
        revokedAt: row.s_revoked_at,
      },
      employee: employeeRow(row),
    };
  }

  async touchSession(id: string, now: Date): Promise<void> {
    await this.db
      .updateTable('staff_sessions')
      .set({ last_seen_at: now })
      .where('id', '=', id)
      .execute();
  }

  async revokeSession(id: string, now: Date, reason: string): Promise<void> {
    await this.db
      .updateTable('staff_sessions')
      .set({ revoked_at: now, revoke_reason: reason })
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async revokeEmployeeSessions(employeeId: string, now: Date, reason: string): Promise<void> {
    await this.db
      .updateTable('staff_sessions')
      .set({ revoked_at: now, revoke_reason: reason })
      .where('employee_id', '=', employeeId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  // ---- manager overrides -------------------------------------------------------

  async createOverride(input: Omit<OverrideRow, 'consumedAt'>): Promise<void> {
    await this.db
      .insertInto('manager_overrides')
      .values({
        id: input.id,
        location_id: input.locationId,
        approved_by_employee_id: input.approvedByEmployeeId,
        requested_by_session_id: input.requestedBySessionId,
        device_id: input.deviceId,
        permission: input.permission,
        reason: input.reason,
        created_at: input.createdAt,
        expires_at: input.expiresAt,
        consumed_at: null,
        challenge: input.challenge,
      })
      .execute();
  }

  async getOverride(id: string): Promise<OverrideRow | undefined> {
    const r = await this.db
      .selectFrom('manager_overrides')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (r === undefined) return undefined;
    return {
      id: r.id,
      locationId: r.location_id,
      approvedByEmployeeId: r.approved_by_employee_id,
      requestedBySessionId: r.requested_by_session_id,
      deviceId: r.device_id,
      permission: r.permission as Permission,
      reason: r.reason,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      consumedAt: r.consumed_at,
      challenge: r.challenge,
    };
  }

  // ---- audit -------------------------------------------------------------------

  async audit(entry: AuditEntry): Promise<void> {
    await this.db
      .insertInto('audit_logs')
      .values({
        id: entry.id,
        location_id: entry.locationId,
        actor_employee_id: entry.actorEmployeeId ?? null,
        device_id: entry.deviceId ?? null,
        action: entry.action,
        target_type: entry.targetType ?? null,
        target_id: entry.targetId ?? null,
        reason: entry.reason ?? null,
        details: JSON.stringify(entry.details ?? {}),
        request_id: entry.requestId ?? null,
      })
      .execute();
  }

  private async applyLock(
    table: 'employees' | 'devices',
    id: string,
    attempts: number,
    now: Date,
    policy: { maxFailures: number; lockoutSeconds: number },
  ): Promise<{ attempts: number; lockedUntil: Date | null }> {
    if (attempts < policy.maxFailures) return { attempts, lockedUntil: null };
    const lockedUntil = new Date(now.getTime() + policy.lockoutSeconds * 1000);
    await this.db
      .updateTable(table)
      .set({ locked_until: lockedUntil, failed_pin_attempts: 0 })
      .where('id', '=', id)
      .execute();
    return { attempts, lockedUntil };
  }
}

function employeeRow(r: {
  id: string;
  location_id: string;
  display_name: string;
  role_id: string;
  pin_hash: string;
  active: boolean;
  failed_pin_attempts: number;
  locked_until: Date | null;
  created_at: Date;
}): EmployeeRow {
  return {
    id: r.id,
    locationId: r.location_id,
    displayName: r.display_name,
    roleId: r.role_id as RoleId,
    pinHash: r.pin_hash,
    active: r.active,
    failedPinAttempts: r.failed_pin_attempts,
    lockedUntil: r.locked_until,
    createdAt: r.created_at,
  };
}

function deviceRow(r: {
  id: string;
  location_id: string;
  kind: string;
  name: string;
  registered_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  failed_pin_attempts: number;
  locked_until: Date | null;
}): DeviceRow {
  return {
    id: r.id,
    locationId: r.location_id,
    kind: r.kind as DeviceKind,
    name: r.name,
    registeredAt: r.registered_at,
    lastSeenAt: r.last_seen_at,
    revokedAt: r.revoked_at,
    failedPinAttempts: r.failed_pin_attempts,
    lockedUntil: r.locked_until,
  };
}
