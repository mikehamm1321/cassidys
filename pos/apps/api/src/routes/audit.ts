import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  AUDIT_MAX_DAYS,
  AUDIT_PAGE_SIZE,
  AuditLogQuerySchema,
  auditActionLabel,
  type AuditLogDetail,
  type AuditLogEntry,
  type AuditLogPage,
} from '@cassidys/contracts';
import {
  AuditSearchStore,
  decodeAuditCursor,
  encodeAuditCursor,
  withholdSecrets,
  type AuditSearchRow,
} from '@cassidys/database';
import { requireStaff } from '../auth/plugin';
import type { StaffPrincipal } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M6-T10: the audit log in the back office, read-only.
 *
 * Reading needs CUSTOMER_PRIVACY, the narrowest manager right that fits: entries carry
 * customer and staff names and old and new values, which that right already guards
 * (REPORTS_VIEW is the wider one, the right to see sales). Entries about staff, PINs and
 * roles are returned only to the owner (the OWNER role): for anyone else, even a role the
 * owner gave STAFF_MANAGE, they are left out of the list and a direct look-up answers 404.
 *
 * The list never carries the stored details; one entry does, with anything that looks like a
 * PIN, key or token withheld and named. Neither read writes anything: no audit row (reading
 * the log would then fill the log), no idempotency key, no outbox event.
 */
const DAY_MS = 86_400_000;
const auth = { config: { auth: { permission: 'CUSTOMER_PRIVACY' } } } as const;
const ParamsSchema = z.object({ id: z.uuid() }).strict();

/**
 * Owner-only entries go to the OWNER role itself, not to a right: the owner may hand
 * STAFF_MANAGE to another role, which must not open the owner's own entries too.
 */
const isOwner = (staff: StaffPrincipal): boolean => staff.employee.roleId === 'OWNER';

function toEntry(row: AuditSearchRow): AuditLogEntry {
  return { ...row, label: auditActionLabel(row.action) };
}

export const auditRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const store = () => {
    if (app.db === undefined) throw ApiError.unavailable('The audit log needs the hub database');
    return new AuditSearchStore(app.db);
  };

  app.get('/audit', auth, async (request): Promise<AuditLogPage> => {
    const staff = requireStaff(request);
    const query = parseWith(AuditLogQuerySchema, request.query, 'query');
    const days =
      (Date.parse(`${query.to}T00:00:00Z`) - Date.parse(`${query.from}T00:00:00Z`)) / DAY_MS;
    if (days < 0)
      throw ApiError.badRequest('AUDIT_RANGE_INVALID', 'The start date is after the end date');
    if (days >= AUDIT_MAX_DAYS)
      throw ApiError.badRequest(
        'AUDIT_RANGE_INVALID',
        `Choose at most ${String(AUDIT_MAX_DAYS)} days`,
      );
    const after = query.cursor === undefined ? undefined : decodeAuditCursor(query.cursor);
    if (query.cursor !== undefined && after === undefined)
      throw ApiError.badRequest('AUDIT_CURSOR_INVALID', 'Start the search again');
    const rows = await store().search(app.locationId, {
      from: query.from,
      to: query.to,
      action: query.action,
      employeeId: query.employeeId,
      targetType: query.targetType,
      targetId: query.targetId,
      after,
      includeOwnerOnly: isOwner(staff),
      limit: AUDIT_PAGE_SIZE + 1,
    });
    const page = rows.slice(0, AUDIT_PAGE_SIZE);
    const last = page[page.length - 1];
    return {
      from: query.from,
      to: query.to,
      entries: page.map(toEntry),
      nextCursor:
        rows.length > AUDIT_PAGE_SIZE && last !== undefined
          ? encodeAuditCursor({ occurredAt: last.occurredAt, id: last.id })
          : null,
    };
  });

  app.get('/audit/:id', auth, async (request): Promise<AuditLogDetail> => {
    const staff = requireStaff(request);
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const row = await store().get(app.locationId, id, isOwner(staff));
    if (row === undefined) throw ApiError.notFound('Audit entry');
    const { details, requestId, ...rest } = row;
    const safe = withholdSecrets(details);
    if (safe.withheld.length > 0)
      // A writer stored something that looks secret: say so in the hub log (paths only).
      request.log.warn(
        { auditId: id, action: row.action, withheld: safe.withheld },
        'audit entry holds secret-looking values',
      );
    return { entry: toEntry(rest), details: safe.details, requestId, withheld: safe.withheld };
  });

  done();
};
