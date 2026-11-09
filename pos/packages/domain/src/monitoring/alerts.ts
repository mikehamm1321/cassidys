/**
 * M10-T07 alert rules: when the hub monitor tells the owner. Pure; the monitor runs the
 * checks once a minute, keeps this state in a small file and sends what this returns.
 * - A problem must be seen on two runs in a row (a blip is not an alert).
 * - It is sent once (FIRING); a change for the worse is sent at once (ESCALATED); a critical
 *   one is reminded every hour (REMINDER); the fix is sent too (RESOLVED).
 * - A check that did not run this time (e.g. the database was down) changes nothing.
 */
export type Severity = 'ok' | 'warning' | 'critical';

export interface CheckResult {
  id: string;
  severity: Severity;
  /** One plain sentence for a phone notification. */
  summary: string;
}

export interface AlertRecord {
  severity: Exclude<Severity, 'ok'>;
  /** When the problem was first seen (ISO). */
  since: string;
  /** When the owner was last told (ISO); undefined until it is confirmed. */
  notifiedAt?: string;
  summary: string;
  /** Bad runs in a row so far. */
  runs: number;
}

export interface AlertState {
  alerts: Record<string, AlertRecord>;
}

export type AlertKind = 'FIRING' | 'ESCALATED' | 'REMINDER' | 'RESOLVED' | 'TEST';

export interface AlertNotification {
  kind: AlertKind;
  checkId: string;
  severity: Severity;
  summary: string;
  since: string;
  at: string;
}

export interface AlertPolicy {
  /** Bad runs in a row before the owner is told. */
  confirmRuns: number;
  /** Minutes between reminders while critical. */
  remindMinutes: number;
}

export const DEFAULT_ALERT_POLICY: AlertPolicy = { confirmRuns: 2, remindMinutes: 60 };

export function emptyAlertState(): AlertState {
  return { alerts: {} };
}

const RANK: Record<Severity, number> = { ok: 0, warning: 1, critical: 2 };

export function evaluateAlerts(
  previous: AlertState,
  results: readonly CheckResult[],
  at: string,
  policy: AlertPolicy = DEFAULT_ALERT_POLICY,
): { state: AlertState; notifications: AlertNotification[] } {
  const alerts = new Map<string, AlertRecord>(Object.entries(previous.alerts));
  const notifications: AlertNotification[] = [];
  const now = Date.parse(at);
  for (const result of results) {
    const before = alerts.get(result.id);
    if (result.severity === 'ok') {
      if (before?.notifiedAt !== undefined)
        notifications.push({
          kind: 'RESOLVED',
          checkId: result.id,
          severity: 'ok',
          summary: result.summary,
          since: before.since,
          at,
        });
      alerts.delete(result.id);
      continue;
    }
    const record: AlertRecord = {
      severity: result.severity,
      since: before?.since ?? at,
      summary: result.summary,
      runs: (before?.runs ?? 0) + 1,
      ...(before?.notifiedAt === undefined ? {} : { notifiedAt: before.notifiedAt }),
    };
    let kind: AlertKind | undefined;
    if (record.notifiedAt === undefined) {
      if (record.runs >= policy.confirmRuns) kind = 'FIRING';
    } else if (before !== undefined && RANK[result.severity] > RANK[before.severity]) {
      kind = 'ESCALATED';
    } else if (
      result.severity === 'critical' &&
      now - Date.parse(record.notifiedAt) >= policy.remindMinutes * 60_000
    ) {
      kind = 'REMINDER';
    }
    if (kind !== undefined) {
      record.notifiedAt = at;
      notifications.push({
        kind,
        checkId: result.id,
        severity: result.severity,
        summary: result.summary,
        since: record.since,
        at,
      });
    }
    alerts.set(result.id, record);
  }
  return { state: { alerts: Object.fromEntries(alerts) }, notifications };
}
