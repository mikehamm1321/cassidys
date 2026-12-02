import {
  AuditLogDetailSchema,
  AuditLogPageSchema,
  type AuditLogDetail,
  type AuditLogPage,
} from '@cassidys/contracts';
import { request } from './menu-admin';

export interface ActivityFilter {
  from: string;
  to: string;
  /** An action code, or a prefix ending in `*`; empty for any. */
  action: string;
  employeeId: string;
  targetType: string;
  targetId: string;
}

/** M6-T10: one page of the audit log, newest first (CUSTOMER_PRIVACY). */
export async function getActivity(
  filter: ActivityFilter,
  cursor: string | null,
): Promise<AuditLogPage> {
  const query = new URLSearchParams({ from: filter.from, to: filter.to });
  if (filter.action !== '') query.set('action', filter.action);
  if (filter.employeeId !== '') query.set('employeeId', filter.employeeId);
  if (filter.targetType !== '') query.set('targetType', filter.targetType);
  if (filter.targetId !== '') query.set('targetId', filter.targetId);
  if (cursor !== null) query.set('cursor', cursor);
  return AuditLogPageSchema.parse(await request<unknown>('GET', `/v1/audit?${query.toString()}`));
}

/** One entry with what was stored about it (may hold names and old and new values). */
export async function getActivityEntry(id: string): Promise<AuditLogDetail> {
  return AuditLogDetailSchema.parse(
    await request<unknown>('GET', `/v1/audit/${encodeURIComponent(id)}`),
  );
}
