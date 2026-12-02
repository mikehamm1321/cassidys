import {
  SupportIncidentActionSchema,
  SupportIncidentDetailSchema,
  SupportIncidentListSchema,
  type SupportIncidentDetail,
  type SupportIncidentList,
} from '@cassidys/contracts';
import { ApiError, request } from './menu-admin';

/** What this module needs of a contract schema (zod is the contracts package's dependency). */
interface Schema<T> {
  safeParse(
    raw: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

/**
 * Support, step S0: the incidents the hub keeps (screens that crashed or froze, monitor
 * checks that fail), for staff who manage devices (DEVICE_REGISTER: managers, the owner).
 * Every answer is checked against the contract: one this screen cannot read becomes a plain
 * ApiError (SCHEMA_MISMATCH), never a crash further in.
 */

export const NOT_UNDERSTOOD = 'The hub sent something this screen does not understand.';

function parse<T>(schema: Schema<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  throw new ApiError(0, 'SCHEMA_MISMATCH', NOT_UNDERSTOOD, {
    path: first?.path.map(String).join('.'),
    issue: first?.message,
  });
}

export type SupportView = 'open' | 'all';

export async function getSupportIncidents(status: SupportView): Promise<SupportIncidentList> {
  const query = new URLSearchParams({ status }).toString();
  return parse(
    SupportIncidentListSchema,
    await request<unknown>('GET', `/v1/support/incidents?${query}`),
  );
}

export async function getSupportIncident(id: string): Promise<SupportIncidentDetail> {
  return parse(
    SupportIncidentDetailSchema,
    await request<unknown>('GET', `/v1/support/incidents/${encodeURIComponent(id)}`),
  );
}

export type SupportAction = 'acknowledge' | 'resolve';

/**
 * Mark one as seen (acknowledge) or fixed (resolve), with an optional note. The answer's body
 * is not used: the screen loads the list and the incident again afterwards.
 */
export async function actOnSupportIncident(
  id: string,
  action: SupportAction,
  note: string,
): Promise<void> {
  const trimmed = note.trim();
  const body = SupportIncidentActionSchema.parse(trimmed === '' ? {} : { note: trimmed });
  await request<unknown>('POST', `/v1/support/incidents/${encodeURIComponent(id)}/${action}`, {
    body: JSON.stringify(body),
  });
}

/** The hub did not answer at all (network down, hub off). */
export function isUnreachable(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'NETWORK';
}

export function isNotUnderstood(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'SCHEMA_MISMATCH';
}

/** Why an action was refused, in plain words; nothing was changed. */
export function describeRefusal(error: unknown): string {
  if (isUnreachable(error)) return "Can't reach the hub right now. Nothing was changed; try again.";
  if (error instanceof ApiError) {
    if (error.status === 403) return 'You are not allowed to do that. Ask the owner.';
    if (error.status === 404) return 'The hub no longer has this problem. Refresh the list.';
    if (error.code === 'SCHEMA_MISMATCH') return NOT_UNDERSTOOD;
    return `The hub did not accept that: ${error.message}`;
  }
  return 'Something went wrong. Nothing was changed; try again.';
}
