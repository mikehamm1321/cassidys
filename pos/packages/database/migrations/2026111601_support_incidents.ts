import { sql, type Kysely } from 'kysely';

/**
 * Support S0 (docs/specifications/SUPPORT_AGENTS.md §4): what the screens report, kept as one
 * incident per distinct problem, and which screens are alive. Operational, not financial; no
 * customer data in any column (every text is redacted by the hub before it is written).
 *
 * - `support_incidents`: one row per (location, fingerprint), so reports of one problem can
 *   never make two rows; the store upserts with ON CONFLICT. `count` counts every report.
 *   `reopened_xact` is the transaction that last reopened it (PostgreSQL 16 has no RETURNING
 *   OLD, so the upsert reports a reopen by comparing it with its own transaction).
 * - `support_incident_events`: the history (OPENED, SEEN, ACKNOWLEDGED, RESOLVED, REOPENED).
 *   Append-only: UPDATE is refused; DELETE only by the retention prune
 *   (`cassidys.support_prune` = 'on') and only for a resolved or already removed incident.
 * - `support_incident_devices`: which paired devices saw it, how often; `seen_event_at` and
 *   `seen_xact` throttle SEEN events to one per incident per device per 10 minutes.
 * - Flood caps (enforced by the store): a report that would open a new incident beyond the
 *   per-device or per-location cap is counted on the standing `overflow:screen-errors`
 *   incident (source SCREEN, kind OVERFLOW, no report text) instead.
 * - One freeze arrives as two FREEZE reports from one device with the same `occurredAt` (sent
 *   while frozen, then on recovery with the full length): `last_freeze_at`/`last_freeze_ms`
 *   on the device row let the store count it once and keep the longer length.
 * - `screen_check_ins`: the latest "this screen is running" per device; `closed_at` is set
 *   when the page was closed on purpose.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE support_incidents (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      fingerprint text NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 200),
      source text NOT NULL CHECK (source IN ('SCREEN', 'MONITOR')),
      kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 60),
      severity text NOT NULL CHECK (severity IN ('warning', 'critical')),
      status text NOT NULL CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
      title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
      detail text NOT NULL CHECK (length(detail) <= 500),
      app text CHECK (app IN ('POS', 'KDS', 'ADMIN', 'DRIVER')),
      app_version text CHECK (length(app_version) BETWEEN 1 AND 40),
      screen text CHECK (screen ~ '^[a-z][a-z0-9-]{0,39}$'),
      stack text CHECK (length(stack) <= 4000),
      component_stack text CHECK (length(component_stack) <= 4000),
      frozen_ms integer CHECK (frozen_ms BETWEEN 1 AND 3600000),
      first_at timestamptz NOT NULL,
      last_at timestamptz NOT NULL,
      count bigint NOT NULL CHECK (count >= 1),
      acknowledged_at timestamptz,
      acknowledged_by text CHECK (length(acknowledged_by) <= 100),
      resolved_at timestamptz,
      resolved_by text CHECK (length(resolved_by) <= 100),
      reopened_xact xid8,
      UNIQUE (location_id, fingerprint),
      CHECK (source <> 'SCREEN' OR (kind IN ('CRASH', 'ERROR', 'REJECTION', 'FREEZE')
        AND app IS NOT NULL AND fingerprint LIKE 'screen:%')
        OR (kind = 'OVERFLOW' AND fingerprint = 'overflow:screen-errors')),
      CHECK (source <> 'MONITOR' OR fingerprint = 'monitor:' || kind),
      CHECK (last_at >= first_at),
      CHECK (status <> 'ACKNOWLEDGED' OR acknowledged_at IS NOT NULL),
      CHECK (status <> 'RESOLVED' OR resolved_at IS NOT NULL),
      CHECK (status = 'RESOLVED' OR resolved_at IS NULL)
    );
    CREATE INDEX support_incidents_list
      ON support_incidents(location_id, status, last_at DESC);

    CREATE TABLE support_incident_events (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      incident_id uuid NOT NULL REFERENCES support_incidents(id) ON DELETE CASCADE,
      at timestamptz NOT NULL,
      type text NOT NULL CHECK (type IN ('OPENED', 'SEEN', 'ACKNOWLEDGED', 'RESOLVED', 'REOPENED')),
      -- A staff member's name, or 'monitor'; null when a device reported it (device_id).
      "by" text CHECK (length("by") <= 100),
      device_id uuid REFERENCES devices(id),
      count integer CHECK (count >= 1),
      note text CHECK (length(note) <= 300),
      seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE
    );
    CREATE INDEX support_incident_events_history
      ON support_incident_events(incident_id, at DESC, seq DESC);
    -- The flood cap: incidents one device opened in the last hour.
    CREATE INDEX support_incident_events_opened_by_device
      ON support_incident_events(device_id, at) WHERE type = 'OPENED';

    CREATE TABLE support_incident_devices (
      incident_id uuid NOT NULL REFERENCES support_incidents(id) ON DELETE CASCADE,
      device_id uuid NOT NULL REFERENCES devices(id),
      location_id uuid NOT NULL REFERENCES locations(id),
      first_at timestamptz NOT NULL,
      last_at timestamptz NOT NULL,
      count bigint NOT NULL CHECK (count >= 1),
      seen_event_at timestamptz NOT NULL,
      seen_xact xid8,
      -- The freeze this device last reported (when it began, how long): its end report, sent
      -- with the same start time, is the same occurrence and is not counted again.
      last_freeze_at timestamptz,
      last_freeze_ms integer CHECK (last_freeze_ms BETWEEN 1 AND 3600000),
      PRIMARY KEY (incident_id, device_id)
    );

    CREATE TABLE screen_check_ins (
      device_id uuid PRIMARY KEY REFERENCES devices(id),
      location_id uuid NOT NULL REFERENCES locations(id),
      app text NOT NULL CHECK (app IN ('POS', 'KDS', 'ADMIN', 'DRIVER')),
      app_version text NOT NULL CHECK (length(app_version) BETWEEN 1 AND 40),
      last_at timestamptz NOT NULL,
      closed_at timestamptz
    );
    CREATE INDEX screen_check_ins_location ON screen_check_ins(location_id, last_at);

    CREATE FUNCTION support_incident_delete_only_on_prune() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('cassidys.support_prune', true) = 'on' AND OLD.status = 'RESOLVED' THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION '% on % is not allowed outside the support retention prune', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END $$;

    -- An event goes only with its resolved incident (or after it, by the cascade).
    CREATE FUNCTION support_event_delete_only_on_prune() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('cassidys.support_prune', true) = 'on' AND NOT EXISTS (
        SELECT 1 FROM support_incidents i WHERE i.id = OLD.incident_id AND i.status <> 'RESOLVED'
      ) THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION '% on % is not allowed outside the support retention prune', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END $$;

    CREATE TRIGGER support_incident_events_append_only BEFORE UPDATE ON support_incident_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER support_incident_events_no_delete BEFORE DELETE ON support_incident_events
      FOR EACH ROW EXECUTE FUNCTION support_event_delete_only_on_prune();
    CREATE TRIGGER support_incidents_no_delete BEFORE DELETE ON support_incidents
      FOR EACH ROW EXECUTE FUNCTION support_incident_delete_only_on_prune();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE IF EXISTS screen_check_ins;
    DROP TABLE IF EXISTS support_incident_devices;
    DROP TABLE IF EXISTS support_incident_events;
    DROP TABLE IF EXISTS support_incidents;
    DROP FUNCTION IF EXISTS support_event_delete_only_on_prune();
    DROP FUNCTION IF EXISTS support_incident_delete_only_on_prune();
  `.execute(db);
}
