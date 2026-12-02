import { sql, type SqlBool } from 'kysely';
import { OWNER_ONLY_AUDIT_ACTION_PATTERN, OWNER_ONLY_AUDIT_ACTIONS } from '@cassidys/contracts';
import type { Db } from '../db';

/**
 * M6-T10: search the audit log for the back office. SELECTs only: reading the log writes
 * nothing, not even a row saying it was read (that row would need its own row).
 *
 * Dates are business dates in the shop's time zone and cutoff, turned into an instant
 * window here so the (location_id, occurred_at) index serves the search. Pages run newest
 * first by (occurred_at, id) and continue strictly below the last row seen, so entries
 * written while someone pages are neither repeated nor skipped.
 */

export interface AuditSearchFilter {
  from: string;
  to: string;
  /** An action code, or a prefix ending in `*`. */
  action?: string | undefined;
  employeeId?: string | undefined;
  targetType?: string | undefined;
  targetId?: string | undefined;
  /** Continue below this row (from the previous page's cursor). */
  after?: AuditCursor | undefined;
  /** False leaves out the owner's entries (staff, PINs, roles; see contracts/audit). */
  includeOwnerOnly: boolean;
  limit: number;
}

export interface AuditCursor {
  /** occurred_at in UTC with microseconds, exactly as the database holds it. */
  occurredAt: string;
  id: string;
}

export interface AuditSearchRow {
  id: string;
  occurredAt: string;
  action: string;
  employeeId: string | null;
  employeeName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  targetType: string | null;
  targetId: string | null;
  reason: string | null;
}

export interface AuditDetailRow extends AuditSearchRow {
  details: Record<string, unknown>;
  requestId: string | null;
}

interface RawRow {
  id: string;
  occurred_at: string;
  action: string;
  actor_employee_id: string | null;
  employee_name: string | null;
  device_id: string | null;
  device_name: string | null;
  target_type: string | null;
  target_id: string | null;
  reason: string | null;
  details?: Record<string, unknown>;
  request_id?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MICROS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(`${cursor.occurredAt}|${cursor.id}`, 'utf8').toString('base64url');
}

/** Undefined for anything that is not a cursor this hub made. */
export function decodeAuditCursor(text: string): AuditCursor | undefined {
  const [occurredAt, id, extra] = Buffer.from(text, 'base64url').toString('utf8').split('|');
  if (extra !== undefined || occurredAt === undefined || id === undefined) return undefined;
  if (!MICROS.test(occurredAt) || !UUID.test(id)) return undefined;
  return { occurredAt, id };
}

const columns = sql`a.id, a.action, a.actor_employee_id, a.device_id, a.target_type,
  a.target_id, a.reason, e.display_name AS employee_name, d.name AS device_name,
  to_char(a.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at`;
// Names only from this shop's own staff and devices.
const joins = sql`LEFT JOIN employees e ON e.id = a.actor_employee_id AND e.location_id = a.location_id
  LEFT JOIN devices d ON d.id = a.device_id AND d.location_id = a.location_id`;

function ownerOnly() {
  return sql<SqlBool>`(a.action = ANY(${[...OWNER_ONLY_AUDIT_ACTIONS]}::text[])
    OR a.action ~ ${OWNER_ONLY_AUDIT_ACTION_PATTERN}
    OR coalesce(a.target_type, '') = 'employee')`;
}

function toRow(r: RawRow): AuditSearchRow {
  return {
    id: r.id,
    occurredAt: r.occurred_at,
    action: r.action,
    employeeId: r.actor_employee_id,
    employeeName: r.employee_name,
    deviceId: r.device_id,
    deviceName: r.device_name,
    targetType: r.target_type,
    targetId: r.target_id,
    reason: r.reason,
  };
}

export class AuditSearchStore {
  constructor(private readonly db: Db) {}

  async search(locationId: string, filter: AuditSearchFilter): Promise<AuditSearchRow[]> {
    const where = [
      sql<SqlBool>`a.location_id = ${locationId}`,
      // The business-day rule of reports/business-day.ts, as a window of instants.
      sql<SqlBool>`a.occurred_at >= ((${filter.from}::date + l.business_day_cutoff::text::interval) AT TIME ZONE l.timezone)`,
      sql<SqlBool>`a.occurred_at < (((${filter.to}::date + 1) + l.business_day_cutoff::text::interval) AT TIME ZONE l.timezone)`,
    ];
    if (filter.action !== undefined)
      where.push(
        filter.action.endsWith('*')
          ? sql<SqlBool>`starts_with(a.action, ${filter.action.slice(0, -1)})`
          : sql<SqlBool>`a.action = ${filter.action}`,
      );
    if (filter.employeeId !== undefined)
      where.push(sql<SqlBool>`a.actor_employee_id = ${filter.employeeId}::uuid`);
    if (filter.targetType !== undefined)
      where.push(sql<SqlBool>`a.target_type = ${filter.targetType}`);
    if (filter.targetId !== undefined) where.push(sql<SqlBool>`a.target_id = ${filter.targetId}`);
    if (!filter.includeOwnerOnly) where.push(sql<SqlBool>`NOT ${ownerOnly()}`);
    if (filter.after !== undefined)
      where.push(
        sql<SqlBool>`(a.occurred_at, a.id) < (${filter.after.occurredAt}::timestamptz, ${filter.after.id}::uuid)`,
      );
    const { rows } = await sql<RawRow>`
      SELECT ${columns}
      FROM audit_logs a
      JOIN locations l ON l.id = a.location_id
      ${joins}
      WHERE ${sql.join(where, sql` AND `)}
      ORDER BY a.occurred_at DESC, a.id DESC
      LIMIT ${filter.limit}`.execute(this.db);
    return rows.map(toRow);
  }

  /** One entry of this shop with its stored details; undefined when not found or not allowed. */
  async get(
    locationId: string,
    id: string,
    includeOwnerOnly: boolean,
  ): Promise<AuditDetailRow | undefined> {
    const { rows } = await sql<RawRow>`
      SELECT ${columns}, a.details, a.request_id
      FROM audit_logs a
      ${joins}
      WHERE a.location_id = ${locationId} AND a.id = ${id}::uuid
        ${includeOwnerOnly ? sql`` : sql`AND NOT ${ownerOnly()}`}`.execute(this.db);
    const r = rows[0];
    if (r === undefined) return undefined;
    return { ...toRow(r), details: r.details ?? {}, requestId: r.request_id ?? null };
  }
}

/** Words that, ending a key's name, mark its value as a secret or a digest of one. */
const SECRET_WORDS = new Set([
  'pin',
  'pins',
  'passcode',
  'password',
  'secret',
  'token',
  'hash',
  'key',
  'apikey',
]);
/** A long opaque string: a token, a key or a hex digest (a UUID is an id, not a secret). */
const OPAQUE = /^[A-Za-z0-9+/_=-]{32,}$/;

function secretKey(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
  const last = words[words.length - 1];
  return last !== undefined && SECRET_WORDS.has(last);
}

function secretValue(value: unknown): boolean {
  return typeof value === 'string' && OPAQUE.test(value) && !UUID.test(value);
}

/**
 * Stored details with anything that looks like a PIN, key, token or digest replaced by
 * "[withheld]", and the paths replaced. Nothing should match (writers never store
 * secrets); when something does, the screen says which value was withheld.
 */
export function withholdSecrets(details: Record<string, unknown>): {
  details: Record<string, unknown>;
  withheld: string[];
} {
  const withheld: string[] = [];
  const walk = (value: unknown, path: string, key: string | undefined): unknown => {
    if ((key !== undefined && secretKey(key) && value !== null) || secretValue(value)) {
      withheld.push(path);
      return '[withheld]';
    }
    if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}[${String(i)}]`, key));
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
          k,
          walk(v, path === '' ? k : `${path}.${k}`, k),
        ]),
      );
    return value;
  };
  return { details: walk(details, '', undefined) as Record<string, unknown>, withheld };
}
