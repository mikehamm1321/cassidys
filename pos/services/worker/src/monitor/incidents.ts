import type { Db, SupportIncidentStore } from '@cassidys/database';
import type { AlertNotification, Severity } from '@cassidys/domain';
import type { Notifier } from './notify';

/**
 * Support S0 (SUPPORT_AGENTS.md §4.2): every problem the monitor alerts about is also an
 * incident in the back office's Support list, and clears there when the check comes back.
 *
 * - FIRING, ESCALATED and REMINDER open the incident `monitor:<checkId>` (or count it, or
 *   reopen it). REMINDER is included so an incident resolved by hand while its check still
 *   fails comes back at the next hourly reminder. It also covers a check that was already
 *   FIRING when this code was first deployed: no incident exists for it, so its next
 *   REMINDER (critical checks only) opens one; a warning that was already firing appears at
 *   its next ESCALATED, or not at all until it fires again after it clears.
 * - RESOLVED resolves it (by nobody: it cleared by itself).
 * - TEST alerts are ignored; an alert of severity "ok" never opens one.
 * - Check ids are used as they are (`kitchen:<location id>` included).
 *
 * The store is called like any channel: when the database does not answer, `send` throws, the
 * run reports it among its failures and the other channels (the phone) still go out.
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
