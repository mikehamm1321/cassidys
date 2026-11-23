import {
  ClientErrorReportSchema,
  SUPPORT_INCIDENTS_MAX,
  SupportIncidentDetailSchema,
  SupportIncidentListSchema,
  SupportIncidentSchema,
  type ClientErrorReport,
  type SupportApp,
  type SupportIncident,
  type SupportIncidentDetail,
  type SupportIncidentList,
  type SupportSeverity,
} from '@cassidys/contracts';
import {
  cleanClientErrorReport,
  cleanClientErrorText,
  incidentFingerprint,
  incidentSeverity,
  incidentTitle,
  monitorIncidentTitle,
  type IdGen,
} from '@cassidys/domain';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';

/**
 * Support S0 (docs/specifications/SUPPORT_AGENTS.md §4.2): screen reports become incidents,
 * one per (location, fingerprint), deduplicated in the database by ON CONFLICT so two
 * terminals reporting the same crash at the same instant still make one row with the summed
 * count. Every text is cleaned (redacted) before it is fingerprinted or written.
 *
 * History: OPENED on first sight, REOPENED when a resolved incident is seen again, and at
 * most one SEEN per incident per device per 10 minutes (a crash loop cannot fill the table);
 * the counters always count every report.
 */

/** A SEEN event at most this often per incident and device. */
export const SUPPORT_SEEN_EVENT_MINUTES = 10;
/** Resolved incidents older than this are removed by `pruneSupport` unless told otherwise. */
export const SUPPORT_RESOLVED_RETENTION_DAYS = 90;
/** Who an event names when the monitor did it. */
export const SUPPORT_MONITOR_ACTOR = 'monitor';
/** Flood cap: new incidents one device may open in any rolling hour. */
export const SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR = 20;
/** Flood cap: incidents OPEN or ACKNOWLEDGED at one location (the overflow one not counted). */
export const SUPPORT_OPEN_INCIDENTS_MAX = 300;
/** Where reports of new problems beyond either cap are counted (no report text is kept). */
export const SUPPORT_OVERFLOW_FINGERPRINT = 'overflow:screen-errors';
export const SUPPORT_OVERFLOW_TITLE = 'A screen is reporting many different errors';

export interface QuietScreen {
  deviceId: string;
  name: string;
  app: SupportApp;
  appVersion: string;
  lastAt: string;
}

type IncidentRow = Selectable<Database['support_incidents']>;
type Trx = Transaction<Database>;

interface IncidentValues {
  fingerprint: string;
  source: 'SCREEN' | 'MONITOR';
  kind: string;
  severity: SupportSeverity;
  title: string;
  detail: string;
  app: SupportApp | null;
  appVersion: string | null;
  screen: string | null;
  stack: string | null;
  componentStack: string | null;
  frozenMs: number | null;
  count: number;
}

const iso = (d: Date) => d.toISOString();

export class SupportIncidentStore {
  constructor(
    private readonly db: Db,
    private readonly ids: IdGen,
  ) {}

  /**
   * Take a device's batch of reports. Reports of one problem in the same batch are added up
   * first; each problem is then written in its own short transaction.
   */
  async report(
    locationId: string,
    device: { id: string; name: string },
    reports: readonly unknown[],
    now: Date,
  ): Promise<{ accepted: number }> {
    const groups = new Map<
      string,
      { fingerprint: string; latest: ClientErrorReport; count: number; frozenMs?: number }
    >();
    for (const raw of reports) {
      // Cleaned BEFORE anything else looks at it: nothing below sees the raw text.
      const report = cleanClientErrorReport(ClientErrorReportSchema.parse(raw));
      const fingerprint = incidentFingerprint(report);
      // A freeze is one occurrence per start time: its start and end reports are merged.
      const freezeAt =
        report.kind === 'FREEZE' ? new Date(report.occurredAt).toISOString() : undefined;
      const key = freezeAt === undefined ? fingerprint : `${fingerprint}|${freezeAt}`;
      const group = groups.get(key);
      if (group === undefined)
        groups.set(key, {
          fingerprint,
          latest: report,
          count: report.count,
          ...(report.frozenMs === undefined ? {} : { frozenMs: report.frozenMs }),
        });
      else {
        group.latest = report;
        group.count = freezeAt === undefined ? group.count + report.count : group.count;
        const longest = Math.max(group.frozenMs ?? 0, report.frozenMs ?? 0);
        if (longest > 0) group.frozenMs = longest;
      }
    }
    // A fixed order, so two batches never wait on each other's rows the other way round.
    for (const [, group] of [...groups].sort(([a], [b]) => a.localeCompare(b)))
      await this.db
        .transaction()
        .execute((trx) => this.reportOne(trx, locationId, device, group, now));
    return { accepted: reports.length };
  }

  /** One problem from one batch (or one freeze occurrence), in its own transaction. */
  private async reportOne(
    trx: Trx,
    locationId: string,
    device: { id: string; name: string },
    group: { fingerprint: string; latest: ClientErrorReport; count: number; frozenMs?: number },
    now: Date,
  ): Promise<void> {
    const r = group.latest;
    const { fingerprint } = group;
    let frozenMs = group.frozenMs ?? null;
    let count = group.count;
    let freeze: { at: Date; ms: number | null } | null = null;
    if (r.kind === 'FREEZE') {
      const at = new Date(r.occurredAt);
      // A freeze's start and end reports can arrive at the same moment, before this device has
      // a row to lock: this lock makes the second wait and then see the first.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`support-freeze:${locationId}:${fingerprint}:${device.id}`}, 0))`.execute(
        trx,
      );
      const previous = await trx
        .selectFrom('support_incident_devices as d')
        .innerJoin('support_incidents as i', 'i.id', 'd.incident_id')
        .select(['d.last_freeze_at', 'd.last_freeze_ms'])
        .where('i.location_id', '=', locationId)
        .where('i.fingerprint', '=', fingerprint)
        .where('d.device_id', '=', device.id)
        .forUpdate()
        .executeTakeFirst();
      if (previous?.last_freeze_at?.getTime() === at.getTime()) {
        // The end report of a freeze already counted: only its length may grow.
        count = 0;
        frozenMs = Math.max(previous.last_freeze_ms ?? 0, frozenMs ?? 0) || null;
      }
      freeze = { at, ms: frozenMs };
    }
    const lengthened = { kind: r.kind, frozenMs: frozenMs ?? undefined };
    const values: IncidentValues = (await this.mayOpen(
      trx,
      locationId,
      device.id,
      fingerprint,
      now,
      r.kind,
    ))
      ? {
          fingerprint,
          source: 'SCREEN',
          kind: r.kind,
          severity: incidentSeverity(lengthened),
          title: incidentTitle({ app: r.app, ...lengthened }),
          detail: r.message,
          app: r.app,
          appVersion: r.appVersion,
          screen: r.screen ?? null,
          stack: r.stack ?? null,
          componentStack: r.componentStack ?? null,
          frozenMs,
          count,
        }
      : overflowValues(device.name, count, await this.setAside(trx, locationId, device.id));
    const incident = await this.upsertIncident(trx, locationId, now, values);
    const written = incident.inserted || incident.reopened;
    const seen = await this.touchDevice(trx, locationId, incident.id, device.id, {
      count,
      // A freeze's end report is not a new sighting: it never writes a SEEN event.
      quiet: written || count === 0,
      freeze,
      now,
    });
    const type = incident.inserted
      ? 'OPENED'
      : incident.reopened
        ? 'REOPENED'
        : seen
          ? 'SEEN'
          : undefined;
    if (type !== undefined)
      await this.event(trx, locationId, incident.id, now, type, {
        deviceId: device.id,
        ...(count > 0 ? { count } : {}),
      });
  }

  /** "This screen is running" (or, with `closing`, "this screen was closed on purpose"). */
  async checkIn(
    locationId: string,
    deviceId: string,
    app: SupportApp,
    appVersion: string,
    closing: boolean,
    now: Date,
  ): Promise<void> {
    await this.db
      .insertInto('screen_check_ins')
      .values({
        device_id: deviceId,
        location_id: locationId,
        app,
        app_version: appVersion,
        last_at: now,
        closed_at: closing ? now : null,
      })
      .onConflict((oc) =>
        oc.column('device_id').doUpdateSet((eb) => ({
          location_id: eb.ref('excluded.location_id'),
          app: eb.ref('excluded.app'),
          app_version: eb.ref('excluded.app_version'),
          last_at: eb.ref('excluded.last_at'),
          closed_at: eb.ref('excluded.closed_at'),
        })),
      )
      .execute();
  }

  /** Paired screens that checked in, were not closed on purpose, and have gone quiet. */
  async quietScreens(
    locationId: string,
    now: Date,
    quietAfterSeconds: number,
  ): Promise<QuietScreen[]> {
    const rows = await this.db
      .selectFrom('screen_check_ins as c')
      .innerJoin('devices as v', 'v.id', 'c.device_id')
      .select(['c.device_id', 'v.name', 'c.app', 'c.app_version', 'c.last_at'])
      .where('c.location_id', '=', locationId)
      .where('v.location_id', '=', locationId)
      .where('v.revoked_at', 'is', null)
      .where('c.closed_at', 'is', null)
      .where('c.last_at', '<', new Date(now.getTime() - quietAfterSeconds * 1000))
      .orderBy('c.last_at')
      .orderBy('c.device_id')
      .execute();
    return rows.map((r) => ({
      deviceId: r.device_id,
      name: r.name,
      app: r.app,
      appVersion: r.app_version,
      lastAt: iso(r.last_at),
    }));
  }

  /** OPEN and ACKNOWLEDGED first (critical, then newest), then RESOLVED; at most 200. */
  async list(locationId: string, status: 'open' | 'all'): Promise<SupportIncidentList> {
    let query = this.db
      .selectFrom('support_incidents')
      .selectAll()
      .where('location_id', '=', locationId);
    if (status === 'open') query = query.where('status', 'in', ['OPEN', 'ACKNOWLEDGED']);
    const rows = await query
      .orderBy(sql`status = 'RESOLVED'`)
      .orderBy(sql`severity = 'critical'`, 'desc')
      .orderBy('last_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SUPPORT_INCIDENTS_MAX + 1)
      .execute();
    const shown = rows.slice(0, SUPPORT_INCIDENTS_MAX);
    const devices = await this.devicesOf(shown.map((r) => r.id));
    const open = await this.db
      .selectFrom('support_incidents')
      .select((eb) => eb.fn.countAll<string | number>().as('n'))
      .where('location_id', '=', locationId)
      .where('status', '=', 'OPEN')
      .executeTakeFirstOrThrow();
    return SupportIncidentListSchema.parse({
      incidents: shown.map((r) => incidentFrom(r, devices.get(r.id))),
      openCount: Number(open.n),
      truncated: rows.length > SUPPORT_INCIDENTS_MAX,
    });
  }

  /** One incident with its stacks and history, or undefined (unknown, or another location's). */
  async detail(locationId: string, id: string): Promise<SupportIncidentDetail | undefined> {
    const row = await this.db
      .selectFrom('support_incidents')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined) return undefined;
    const devices = await this.devicesOf([row.id]);
    const history = await this.db
      .selectFrom('support_incident_events as e')
      .leftJoin('devices as v', 'v.id', 'e.device_id')
      .select(['e.at', 'e.type', 'e.by', 'e.count', 'e.note', 'v.name as device_name'])
      .where('e.location_id', '=', locationId)
      .where('e.incident_id', '=', row.id)
      .orderBy('e.at', 'desc')
      .orderBy('e.seq', 'desc')
      .limit(50)
      .execute();
    return SupportIncidentDetailSchema.parse({
      ...incidentFrom(row, devices.get(row.id)),
      stack: row.stack,
      componentStack: row.component_stack,
      frozenMs: row.frozen_ms,
      history: history.map((e) => ({
        at: iso(e.at),
        type: e.type,
        by: e.by ?? e.device_name ?? null,
        ...(e.count === null ? {} : { count: e.count }),
        ...(e.note === null ? {} : { note: e.note }),
      })),
    });
  }

  /** OPEN -> ACKNOWLEDGED. Already acknowledged or resolved: nothing changes. */
  async acknowledge(
    locationId: string,
    id: string,
    by: string,
    note: string | undefined,
    now: Date,
  ): Promise<SupportIncidentDetail | undefined> {
    return this.staffAction(locationId, id, by, note, now, 'ACKNOWLEDGED');
  }

  /** OPEN or ACKNOWLEDGED -> RESOLVED. Already resolved: nothing changes. */
  async resolve(
    locationId: string,
    id: string,
    by: string,
    note: string | undefined,
    now: Date,
  ): Promise<SupportIncidentDetail | undefined> {
    return this.staffAction(locationId, id, by, note, now, 'RESOLVED');
  }

  /**
   * One of the monitor's checks failed: the incident `monitor:<checkId>`, opened, counted or
   * reopened by the same rules as a screen's report. The sentence is cleaned like any text.
   */
  async openFromMonitor(
    locationId: string,
    checkId: string,
    severity: SupportSeverity,
    sentence: string,
    now: Date,
  ): Promise<{ id: string; opened: boolean; reopened: boolean }> {
    const detail = cleanClientErrorText(sentence);
    // A short plain title per check; the sentence is the detail.
    const title = monitorIncidentTitle(checkId);
    return this.db.transaction().execute(async (trx) => {
      const incident = await this.upsertIncident(trx, locationId, now, {
        fingerprint: `monitor:${checkId}`,
        source: 'MONITOR',
        kind: checkId,
        severity,
        title,
        detail,
        app: null,
        appVersion: null,
        screen: null,
        stack: null,
        componentStack: null,
        frozenMs: null,
        count: 1,
      });
      // A failing check is seen on every monitor pass: only openings are history.
      if (incident.inserted || incident.reopened)
        await this.event(
          trx,
          locationId,
          incident.id,
          now,
          incident.inserted ? 'OPENED' : 'REOPENED',
          {
            by: SUPPORT_MONITOR_ACTOR,
            count: 1,
          },
        );
      return { id: incident.id, opened: incident.inserted, reopened: incident.reopened };
    });
  }

  /** The check came back: resolved by nobody (resolvedBy null). False when nothing was open. */
  async resolveFromMonitor(locationId: string, checkId: string, now: Date): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('support_incidents')
        .set({ status: 'RESOLVED', resolved_at: now, resolved_by: null })
        .where('location_id', '=', locationId)
        .where('fingerprint', '=', `monitor:${checkId}`)
        .where('status', '<>', 'RESOLVED')
        .returning('id')
        .executeTakeFirst();
      if (row === undefined) return false;
      await this.event(trx, locationId, row.id, now, 'RESOLVED', { by: SUPPORT_MONITOR_ACTOR });
      return true;
    });
  }

  /**
   * Retention (operational data, not financial): resolved incidents whose resolution is older
   * than `resolvedOlderThanDays`, with their history and device rows. Every location. Safe
   * to run often and from two hubs at once; an incident seen again meanwhile is open and stays.
   */
  async pruneSupport(
    now: Date,
    options: { resolvedOlderThanDays: number } = {
      resolvedOlderThanDays: SUPPORT_RESOLVED_RETENTION_DAYS,
    },
  ): Promise<{ incidents: number }> {
    const days = options.resolvedOlderThanDays;
    if (!Number.isInteger(days) || days < 1) throw new Error('resolvedOlderThanDays must be ≥ 1');
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('cassidys.support_prune', 'on', true)`.execute(trx);
      const gone = await trx
        .deleteFrom('support_incidents')
        .where('status', '=', 'RESOLVED')
        .where('resolved_at', '<', cutoff)
        .returning('id')
        .execute();
      await sql`SELECT set_config('cassidys.support_prune', '', true)`.execute(trx);
      return { incidents: gone.length };
    });
  }

  // ---- internals -----------------------------------------------------------------------

  private async exists(locationId: string, id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('support_incidents')
      .select('id')
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** How many reports this device already had set aside on the overflow incident. */
  private async setAside(trx: Trx, locationId: string, deviceId: string): Promise<number> {
    const row = await trx
      .selectFrom('support_incident_devices as d')
      .innerJoin('support_incidents as i', 'i.id', 'd.incident_id')
      .select('d.count')
      .where('i.location_id', '=', locationId)
      .where('i.fingerprint', '=', SUPPORT_OVERFLOW_FINGERPRINT)
      .where('d.device_id', '=', deviceId)
      .executeTakeFirst();
    return row?.count ?? 0;
  }

  /**
   * Whether a report may go to its own incident: always when the incident exists (reports of a
   * known problem are always counted); a new one only within the flood caps. Checked before
   * the upsert, so under a race the caps can be passed by the few reports in flight; the
   * upsert itself still makes one row per problem.
   */
  private async mayOpen(
    trx: Trx,
    locationId: string,
    deviceId: string,
    fingerprint: string,
    now: Date,
    kind: string,
  ): Promise<boolean> {
    // A crash is what matters most: it always opens or joins its own incident.
    if (kind === 'CRASH') return true;
    const existing = await trx
      .selectFrom('support_incidents')
      .select('id')
      .where('location_id', '=', locationId)
      .where('fingerprint', '=', fingerprint)
      .executeTakeFirst();
    if (existing !== undefined) return true;
    const opened = await trx
      .selectFrom('support_incident_events')
      .select((eb) => eb.fn.countAll<string | number>().as('n'))
      .where('location_id', '=', locationId)
      .where('device_id', '=', deviceId)
      .where('type', '=', 'OPENED')
      .where('at', '>', new Date(now.getTime() - 3_600_000))
      .executeTakeFirstOrThrow();
    if (Number(opened.n) >= SUPPORT_NEW_INCIDENTS_PER_DEVICE_HOUR) return false;
    const open = await trx
      .selectFrom('support_incidents')
      .select((eb) => eb.fn.countAll<string | number>().as('n'))
      .where('location_id', '=', locationId)
      .where('status', 'in', ['OPEN', 'ACKNOWLEDGED'])
      .where('fingerprint', '<>', SUPPORT_OVERFLOW_FINGERPRINT)
      .executeTakeFirstOrThrow();
    return Number(open.n) < SUPPORT_OPEN_INCIDENTS_MAX;
  }

  /**
   * The one statement that makes reports of one problem one row. The row lock taken by ON
   * CONFLICT decides every transition from the latest committed state: count adds up,
   * severity only rises, RESOLVED becomes OPEN (and `reopened_xact` says it happened here),
   * ACKNOWLEDGED stays acknowledged, the latest version, screen and freeze length are kept,
   * and the detail and stacks stay those of the first report (reopened or not).
   */
  private async upsertIncident(
    trx: Trx,
    locationId: string,
    now: Date,
    v: IncidentValues,
  ): Promise<{ id: string; inserted: boolean; reopened: boolean }> {
    const result = await sql<{ id: string; inserted: boolean; reopened: boolean }>`
      INSERT INTO support_incidents AS i (
        id, location_id, fingerprint, source, kind, severity, status, title, detail, app,
        app_version, screen, stack, component_stack, frozen_ms, first_at, last_at, count
      ) VALUES (
        ${this.ids.next()}, ${locationId}, ${v.fingerprint}, ${v.source}, ${v.kind},
        ${v.severity}, 'OPEN', ${v.title}, ${v.detail}, ${v.app}, ${v.appVersion}, ${v.screen},
        ${v.stack}, ${v.componentStack}, ${v.frozenMs}, ${now}, ${now}, GREATEST(${v.count}::bigint, 1)
      )
      ON CONFLICT (location_id, fingerprint) DO UPDATE SET
        count = i.count + ${v.count}::bigint,
        last_at = GREATEST(i.last_at, EXCLUDED.last_at),
        kind = EXCLUDED.kind,
        -- A monitor incident keeps the title it was opened with; a screen's title follows the
        -- latest freeze length.
        title = CASE WHEN i.source = 'MONITOR' THEN i.title ELSE EXCLUDED.title END,
        -- A report's text is kept from the one that opened it: a later report of the same
        -- problem cannot replace it. The hub's own texts (monitor, overflow) stay current.
        detail = CASE WHEN i.source = 'MONITOR' OR i.kind = 'OVERFLOW'
          THEN EXCLUDED.detail ELSE i.detail END,
        app = EXCLUDED.app,
        app_version = EXCLUDED.app_version,
        screen = EXCLUDED.screen,
        stack = i.stack,
        component_stack = i.component_stack,
        frozen_ms = EXCLUDED.frozen_ms,
        severity = CASE WHEN i.severity = 'critical' OR EXCLUDED.severity = 'critical'
          THEN 'critical' ELSE 'warning' END,
        status = CASE WHEN i.status = 'RESOLVED' THEN 'OPEN' ELSE i.status END,
        acknowledged_at = CASE WHEN i.status = 'RESOLVED' THEN NULL ELSE i.acknowledged_at END,
        acknowledged_by = CASE WHEN i.status = 'RESOLVED' THEN NULL ELSE i.acknowledged_by END,
        resolved_at = CASE WHEN i.status = 'RESOLVED' THEN NULL ELSE i.resolved_at END,
        resolved_by = CASE WHEN i.status = 'RESOLVED' THEN NULL ELSE i.resolved_by END,
        reopened_xact = CASE WHEN i.status = 'RESOLVED' THEN pg_current_xact_id()
          ELSE i.reopened_xact END
      RETURNING id, (xmax = 0) AS inserted,
        COALESCE(reopened_xact = pg_current_xact_id(), false) AS reopened
    `.execute(trx);
    const row = result.rows[0];
    if (row === undefined) throw new Error('support incident upsert returned nothing');
    return row;
  }

  /** Count the report against the device; true when a SEEN event is due (10-minute throttle). */
  private async touchDevice(
    trx: Trx,
    locationId: string,
    incidentId: string,
    deviceId: string,
    o: {
      count: number;
      /** An OPENED or REOPENED event was written, or this is no new sighting: no SEEN. */
      quiet: boolean;
      freeze: { at: Date; ms: number | null } | null;
      now: Date;
    },
  ): Promise<boolean> {
    const { count, quiet, freeze, now } = o;
    const result = await sql<{ seen: boolean }>`
      INSERT INTO support_incident_devices AS d (
        incident_id, device_id, location_id, first_at, last_at, count, seen_event_at, seen_xact,
        last_freeze_at, last_freeze_ms
      ) VALUES (
        ${incidentId}, ${deviceId}, ${locationId}, ${now}, ${now},
        GREATEST(${count}::bigint, 1), ${now},
        CASE WHEN ${quiet}::boolean THEN NULL ELSE pg_current_xact_id() END,
        ${freeze?.at ?? null}::timestamptz, ${freeze?.ms ?? null}::integer
      )
      ON CONFLICT (incident_id, device_id) DO UPDATE SET
        last_at = GREATEST(d.last_at, EXCLUDED.last_at),
        count = d.count + ${count}::bigint,
        seen_xact = CASE
          WHEN NOT ${quiet}::boolean
            AND d.seen_event_at <= EXCLUDED.last_at - make_interval(mins => ${SUPPORT_SEEN_EVENT_MINUTES})
          THEN pg_current_xact_id() ELSE d.seen_xact END,
        seen_event_at = CASE
          WHEN (${quiet}::boolean AND ${count}::bigint > 0)
            OR d.seen_event_at <= EXCLUDED.last_at - make_interval(mins => ${SUPPORT_SEEN_EVENT_MINUTES})
          THEN EXCLUDED.last_at ELSE d.seen_event_at END,
        last_freeze_at = COALESCE(EXCLUDED.last_freeze_at, d.last_freeze_at),
        last_freeze_ms = CASE WHEN EXCLUDED.last_freeze_at IS NULL THEN d.last_freeze_ms
          ELSE EXCLUDED.last_freeze_ms END
      RETURNING COALESCE(seen_xact = pg_current_xact_id(), false) AS seen
    `.execute(trx);
    return result.rows[0]?.seen === true;
  }

  private async event(
    trx: Trx,
    locationId: string,
    incidentId: string,
    at: Date,
    type: 'OPENED' | 'SEEN' | 'ACKNOWLEDGED' | 'RESOLVED' | 'REOPENED',
    extra: { by?: string; deviceId?: string; count?: number; note?: string },
  ): Promise<void> {
    await trx
      .insertInto('support_incident_events')
      .values({
        id: this.ids.next(),
        location_id: locationId,
        incident_id: incidentId,
        at,
        type,
        by: extra.by ?? null,
        device_id: extra.deviceId ?? null,
        count: extra.count === undefined ? null : Math.min(extra.count, 2_147_483_647),
        note: extra.note ?? null,
      })
      .execute();
  }

  private async staffAction(
    locationId: string,
    id: string,
    by: string,
    rawNote: string | undefined,
    now: Date,
    to: 'ACKNOWLEDGED' | 'RESOLVED',
  ): Promise<SupportIncidentDetail | undefined> {
    const name = by.slice(0, 100);
    const note = rawNote === undefined ? undefined : cleanClientErrorText(rawNote, 300).trim();
    const changed = await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('support_incidents')
        .set(
          to === 'ACKNOWLEDGED'
            ? { status: 'ACKNOWLEDGED', acknowledged_at: now, acknowledged_by: name }
            : { status: 'RESOLVED', resolved_at: now, resolved_by: name },
        )
        .where('location_id', '=', locationId)
        .where('id', '=', id)
        .where('status', 'in', to === 'ACKNOWLEDGED' ? ['OPEN'] : ['OPEN', 'ACKNOWLEDGED'])
        .returning('id')
        .executeTakeFirst();
      if (row !== undefined)
        await this.event(trx, locationId, row.id, now, to, {
          by: name,
          ...(note === undefined || note === '' ? {} : { note }),
        });
      return row !== undefined;
    });
    return changed || (await this.exists(locationId, id)) ? this.detail(locationId, id) : undefined;
  }

  /** Up to 10 devices per incident (latest first) by their names, and how many in all. */
  private async devicesOf(
    incidentIds: readonly string[],
  ): Promise<Map<string, { devices: { id: string; name: string }[]; total: number }>> {
    const out = new Map<string, { devices: { id: string; name: string }[]; total: number }>();
    if (incidentIds.length === 0) return out;
    const result = await sql<{ incident_id: string; id: string; name: string; total: string }>`
      SELECT incident_id, id, name, total FROM (
        SELECT d.incident_id, d.device_id AS id, v.name,
          count(*) OVER (PARTITION BY d.incident_id) AS total,
          row_number() OVER (PARTITION BY d.incident_id ORDER BY d.last_at DESC, d.device_id)
            AS n
        FROM support_incident_devices d
        JOIN devices v ON v.id = d.device_id
        WHERE d.incident_id = ANY(${[...incidentIds]}::uuid[])
      ) ranked
      WHERE n <= 10
      ORDER BY incident_id, n
    `.execute(this.db);
    for (const r of result.rows) {
      const entry = out.get(r.incident_id) ?? { devices: [], total: Number(r.total) };
      entry.devices.push({ id: r.id, name: r.name });
      out.set(r.incident_id, entry);
    }
    return out;
  }
}

/** The standing overflow incident: the device's name and a number, never a report's text. */
function overflowValues(deviceName: string, count: number, before: number): IncidentValues {
  const name = cleanClientErrorText(deviceName, 64).trim() || 'A device';
  const total = before + count;
  return {
    fingerprint: SUPPORT_OVERFLOW_FINGERPRINT,
    source: 'SCREEN',
    kind: 'OVERFLOW',
    severity: 'warning',
    title: SUPPORT_OVERFLOW_TITLE,
    detail: `${name}: ${String(total)} report${total === 1 ? '' : 's'} of new problems set aside over the limit (counted here; their text was not kept)`,
    app: null,
    appVersion: null,
    screen: null,
    stack: null,
    componentStack: null,
    frozenMs: null,
    count,
  };
}

function incidentFrom(
  row: IncidentRow,
  devices: { devices: { id: string; name: string }[]; total: number } | undefined,
): SupportIncident {
  return SupportIncidentSchema.parse({
    id: row.id,
    source: row.source,
    kind: row.kind,
    severity: row.severity,
    status: row.status,
    title: row.title,
    detail: row.detail,
    app: row.app,
    appVersion: row.app_version,
    screen: row.screen,
    firstAt: iso(row.first_at),
    lastAt: iso(row.last_at),
    count: row.count,
    devices: devices?.devices ?? [],
    deviceCount: devices?.total ?? 0,
    acknowledgedAt: row.acknowledged_at === null ? null : iso(row.acknowledged_at),
    acknowledgedBy: row.acknowledged_by,
    resolvedAt: row.resolved_at === null ? null : iso(row.resolved_at),
    resolvedBy: row.resolved_by,
  });
}
