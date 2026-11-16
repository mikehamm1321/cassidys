import type { Db, SupportIncidentStore } from '@cassidys/database';
import type { AlertNotification, AlertState, CheckResult, Severity } from '@cassidys/domain';
import type { Notifier } from './notify';

/**
 * Support S0 (SUPPORT_AGENTS.md §4.2): every problem the monitor alerts about is also an
 * incident in the back office's Support list, and clears there when the check comes back.
 *
 * - FIRING, ESCALATED and REMINDER open the incident `monitor:<checkId>` (or count it, or
 *   reopen it). REMINDER is included so an incident resolved by hand while its check still
 *   fails comes back at the next hourly reminder. A check already firing when this code was
 *   first deployed (a warning has no reminder) is opened by the reconcile below.
 * - RESOLVED resolves it (by nobody: it cleared by itself).
 * - TEST alerts are ignored; an alert of severity "ok" never opens one.
 * - Check ids are used as they are (`kitchen:<location id>` included).
 *
 * The store is called like any channel: when the database does not answer, `send` throws, the
 * run reports it among its failures and the other channels (the phone) still go out.
 *
 * Alerts alone can drift from the list (an alert sent while the database was down, a RESOLVED
 * missed, a warning already firing when this code was deployed), so every run also reconciles
 * the list with the monitor state (`reconcileMonitorIncidents`, below).
 */

/** The part of SupportIncidentStore this channel uses. */
export type MonitorIncidentSink = Pick<
  SupportIncidentStore,
  'openFromMonitor' | 'resolveFromMonitor'
>;
type IncidentSeverity = Parameters<SupportIncidentStore['openFromMonitor']>[2];

/** The incident's severity for an alert's; undefined for "ok" (never opens an incident). */
export function incidentSeverityFor(severity: Severity): IncidentSeverity | undefined {
  return severity === 'critical' ? 'critical' : severity === 'warning' ? 'warning' : undefined;
}

export const INCIDENTS_NOTIFIER = 'incidents';

export class IncidentNotifier implements Notifier {
  readonly name = INCIDENTS_NOTIFIER;
  constructor(
    private readonly deps: {
      store: MonitorIncidentSink;
      /** The hub's location row id (LOCATION_ID's slug, resolved from the database). */
      locationId: () => Promise<string>;
      /** False when this run found the database down: fail at once, without waiting on it. */
      databaseUp?: () => boolean;
    },
  ) {}

  async send(alert: AlertNotification): Promise<void> {
    if (alert.kind === 'TEST') return;
    const severity = incidentSeverityFor(alert.severity);
    if (alert.kind !== 'RESOLVED' && severity === undefined) return;
    if (this.deps.databaseUp !== undefined && !this.deps.databaseUp())
      throw new Error('the hub database does not answer: the Support list was not updated');
    const at = new Date(alert.at);
    if (Number.isNaN(at.getTime())) throw new Error('the alert has no readable time');
    const locationId = await this.deps.locationId();
    if (alert.kind === 'RESOLVED') {
      await this.deps.store.resolveFromMonitor(locationId, alert.checkId, at);
      return;
    }
    if (severity === undefined) return;
    await this.deps.store.openFromMonitor(locationId, alert.checkId, severity, alert.summary, at);
  }
}

/** The part of SupportIncidentStore the reconcile uses: its public methods only. */
export type MonitorIncidentLedger = Pick<
  SupportIncidentStore,
  'list' | 'openFromMonitor' | 'resolveFromMonitor'
>;

export interface ReconcileOutcome {
  opened: string[];
  resolved: string[];
  /** Plain sentences; reported like a failing channel. */
  errors: string[];
}

/**
 * Support S0i: once per run, after the channels, make the Support list agree with the monitor
 * state, so it cannot drift for good:
 *
 * - A check alerting in the state and told to the owner (`notifiedAt` set) has an OPEN or
 *   ACKNOWLEDGED MONITOR incident; one is opened (the state's severity and sentence) if not.
 *   Not when a person resolved it since the problem began: that was their call, and the hourly
 *   REMINDER of a critical check reopens it as before. Opening an incident that is already
 *   open would only count it again, so it is never done.
 * - An OPEN or ACKNOWLEDGED MONITOR incident whose check is not alerting is resolved by the
 *   monitor. "Not alerting" means the check ran this time (it is in `results`) and either came
 *   back ok or is not in the state (one bad run is not an alert yet). A check that did not run
 *   (the database was down, so its result is absent) keeps its incident as it is.
 *
 * Idempotent (a second run with the same state changes nothing), never sends a notification
 * (it only writes the list), and never throws: every failure is a sentence in `errors`. Screen
 * incidents are never touched.
 */
export async function reconcileMonitorIncidents(deps: {
  store: MonitorIncidentLedger;
  locationId: () => Promise<string>;
  state: AlertState;
  results: readonly CheckResult[];
  now: Date;
}): Promise<ReconcileOutcome> {
  const outcome: ReconcileOutcome = { opened: [], resolved: [], errors: [] };
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  let locationId: string;
  let list: Awaited<ReturnType<MonitorIncidentLedger['list']>>;
  try {
    locationId = await deps.locationId();
    list = await deps.store.list(locationId, 'all');
  } catch (error) {
    outcome.errors.push(`the Support list could not be read: ${message(error)}`);
    return outcome;
  }
  const monitor = list.incidents.filter((i) => i.source === 'MONITOR');
  const live = new Set(
    monitor.filter((i) => i.status === 'OPEN' || i.status === 'ACKNOWLEDGED').map((i) => i.kind),
  );
  const ran = new Map(deps.results.map((r) => [r.id, r.severity]));
  const records = Object.entries(deps.state.alerts);

  for (const [checkId, record] of records) {
    if (record.notifiedAt === undefined || live.has(checkId)) continue;
    const severity = incidentSeverityFor(record.severity);
    if (severity === undefined) continue;
    const since = Date.parse(record.since);
    const byHand = monitor.some(
      (i) =>
        i.kind === checkId &&
        i.status === 'RESOLVED' &&
        i.resolvedBy !== null &&
        i.resolvedAt !== null &&
        !(Date.parse(i.resolvedAt) < since),
    );
    if (byHand) continue;
    // A list cut at its limit may hide the open incident: opening it again would count it twice.
    if (list.truncated) {
      outcome.errors.push(
        `the Support list is too long to check; ${checkId} was not added to it this run`,
      );
      continue;
    }
    try {
      await deps.store.openFromMonitor(locationId, checkId, severity, record.summary, deps.now);
      outcome.opened.push(checkId);
    } catch (error) {
      outcome.errors.push(`${checkId} could not be added to the Support list: ${message(error)}`);
    }
  }

  for (const checkId of live) {
    const severity = ran.get(checkId);
    if (severity === undefined) continue; // did not run this time
    const alerting = deps.state.alerts[checkId] !== undefined && severity !== 'ok';
    if (alerting) continue;
    try {
      if (await deps.store.resolveFromMonitor(locationId, checkId, deps.now))
        outcome.resolved.push(checkId);
    } catch (error) {
      outcome.errors.push(`${checkId} could not be cleared in the Support list: ${message(error)}`);
    }
  }
  return outcome;
}

export interface HubLocation {
  id: string;
  name: string;
  timeZone: string;
}

/** The default slug, as `pnpm hub:pair` and `pnpm hub:key` use it. */
export const DEFAULT_LOCATION_SLUG = 'loc_main';

/** The location the hub serves: LOCATION_ID is its slug (as the hub reads it at startup). */
export async function hubLocation(db: Db, slug: string): Promise<HubLocation | undefined> {
  const row = await db
    .selectFrom('locations')
    .select(['id', 'name', 'timezone'])
    .where('slug', '=', slug)
    .executeTakeFirst();
  return row === undefined ? undefined : { id: row.id, name: row.name, timeZone: row.timezone };
}

/** `hubLocation`'s id, looked up once and remembered; a plain error when there is none. */
export function locationIdOnce(db: Db, slug: string): () => Promise<string> {
  let id: string | undefined;
  return async () => {
    if (id !== undefined) return id;
    const location = await hubLocation(db, slug);
    if (location === undefined)
      throw new Error(`no location with slug "${slug}" (LOCATION_ID) in the hub database`);
    id = location.id;
    return id;
  };
}
