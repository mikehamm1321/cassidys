import { sql, type Kysely } from 'kysely';

/** Group H, M4-T01. Configuration is deliberately empty until explicitly set.
 * No hardware I/O, station policy, price changes or production data backfill.
 * SENT means transport completion, never proof that paper physically printed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE printers (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      name text NOT NULL CHECK (btrim(name) <> ''),
      profile text NOT NULL CHECK (profile IN ('escpos', 'star-line', 'starprnt', 'star-graphic')),
      transport text NOT NULL CHECK (transport IN ('TCP', 'WINDOWS')),
      host text,
      port integer NOT NULL DEFAULT 9100 CHECK (port BETWEEN 1 AND 65535),
      queue_name text,
      columns integer NOT NULL DEFAULT 48 CHECK (columns BETWEEN 16 AND 96),
      width_dots integer NOT NULL DEFAULT 576 CHECK (width_dots BETWEEN 128 AND 2048),
      enabled boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (location_id, id),
      CHECK ((transport = 'TCP' AND host IS NOT NULL AND btrim(host) <> '' AND queue_name IS NULL)
          OR (transport = 'WINDOWS' AND queue_name IS NOT NULL AND btrim(queue_name) <> '' AND host IS NULL))
    );
    CREATE TABLE kitchen_stations (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      name text NOT NULL CHECK (btrim(name) <> ''),
      mode text NOT NULL DEFAULT 'BOTH' CHECK (mode IN ('PAPER', 'KDS', 'BOTH')),
      primary_printer_id uuid,
      backup_printer_id uuid,
      enabled boolean NOT NULL DEFAULT false,
      sort integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (location_id, id),
      UNIQUE (location_id, name),
      FOREIGN KEY (location_id, primary_printer_id) REFERENCES printers(location_id, id),
      FOREIGN KEY (location_id, backup_printer_id) REFERENCES printers(location_id, id),
      CHECK (primary_printer_id IS NULL OR backup_printer_id IS NULL OR primary_printer_id <> backup_printer_id)
    );
    CREATE TABLE routing_rules (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      station_id uuid NOT NULL,
      target_type text NOT NULL CHECK (target_type IN ('ITEM', 'CATEGORY', 'ALL')),
      target_id text,
      priority integer NOT NULL DEFAULT 0,
      enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (location_id, station_id) REFERENCES kitchen_stations(location_id, id),
      CHECK ((target_type = 'ALL' AND target_id IS NULL)
          OR (target_type IN ('ITEM', 'CATEGORY') AND target_id IS NOT NULL AND btrim(target_id) <> ''))
    );
    CREATE UNIQUE INDEX routing_rules_target_key
      ON routing_rules(location_id, station_id, target_type, coalesce(target_id, ''));
    CREATE INDEX routing_rules_lookup_idx ON routing_rules(location_id, target_type, target_id) WHERE enabled;

    ALTER TABLE orders ADD CONSTRAINT orders_location_id_key UNIQUE (location_id, id);
    CREATE TABLE production_tickets (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      order_id uuid NOT NULL,
      order_revision integer NOT NULL CHECK (order_revision >= 1),
      station_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('ORIGINAL', 'MODIFIED', 'CANCELLED')),
      status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'IN_PROGRESS', 'DONE', 'CANCELLED')),
      version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
      promised_at timestamptz,
      fired_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (location_id, id),
      UNIQUE (order_id, station_id, order_revision),
      FOREIGN KEY (location_id, order_id) REFERENCES orders(location_id, id),
      FOREIGN KEY (order_id, order_revision) REFERENCES order_revisions(order_id, revision),
      FOREIGN KEY (location_id, station_id) REFERENCES kitchen_stations(location_id, id)
    );
    CREATE INDEX production_tickets_queue_idx ON production_tickets(location_id, station_id, status, fired_at);
    CREATE TABLE production_items (
      ticket_id uuid NOT NULL REFERENCES production_tickets(id),
      line_id text NOT NULL,
      position integer NOT NULL CHECK (position >= 0),
      quantity integer NOT NULL CHECK (quantity >= 1),
      action text NOT NULL DEFAULT 'ADD' CHECK (action IN ('ADD', 'CHANGE', 'REMOVE')),
      kitchen jsonb NOT NULL CHECK (jsonb_typeof(kitchen) = 'object'),
      PRIMARY KEY (ticket_id, line_id),
      UNIQUE (ticket_id, position)
    );
    CREATE TABLE production_events (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      ticket_id uuid NOT NULL,
      seq integer NOT NULL CHECK (seq >= 1),
      type text NOT NULL CHECK (type IN ('FIRED', 'STARTED', 'BUMPED', 'RECALLED', 'CANCELLED')),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      idempotency_key text NOT NULL CHECK (btrim(idempotency_key) <> ''),
      device_id text NOT NULL,
      employee_id text,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (ticket_id, seq),
      UNIQUE (ticket_id, idempotency_key),
      FOREIGN KEY (location_id, ticket_id) REFERENCES production_tickets(location_id, id)
    );
    CREATE TRIGGER production_events_append_only BEFORE UPDATE OR DELETE ON production_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

    CREATE TABLE print_jobs (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      printer_id uuid NOT NULL,
      ticket_id uuid,
      job_key text NOT NULL CHECK (btrim(job_key) <> ''),
      document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
      status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'SENDING', 'SENT', 'FAILED', 'UNKNOWN')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at timestamptz NOT NULL DEFAULT now(),
      locked_by text,
      locked_at timestamptz,
      last_error text,
      sent_at timestamptz,
      reprint_of uuid,
      reprint_reason text,
      requested_by_employee_id text,
      requested_by_device_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (location_id, id),
      UNIQUE (location_id, job_key),
      FOREIGN KEY (location_id, printer_id) REFERENCES printers(location_id, id),
      FOREIGN KEY (location_id, ticket_id) REFERENCES production_tickets(location_id, id),
      FOREIGN KEY (location_id, reprint_of) REFERENCES print_jobs(location_id, id),
      CHECK ((locked_by IS NULL) = (locked_at IS NULL)),
      CHECK (reprint_of IS NULL OR reprint_of <> id),
      CHECK ((reprint_of IS NULL AND reprint_reason IS NULL)
          OR (reprint_of IS NOT NULL AND reprint_reason IS NOT NULL AND btrim(reprint_reason) <> ''))
    );
    CREATE INDEX print_jobs_pending_idx ON print_jobs(location_id, available_at, created_at) WHERE status = 'QUEUED';
    CREATE INDEX print_jobs_attention_idx ON print_jobs(location_id, printer_id, status) WHERE status IN ('FAILED', 'UNKNOWN');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE print_jobs;
    DROP TABLE production_events;
    DROP TABLE production_items;
    DROP TABLE production_tickets;
    ALTER TABLE orders DROP CONSTRAINT orders_location_id_key;
    DROP TABLE routing_rules;
    DROP TABLE kitchen_stations;
    DROP TABLE printers;
  `.execute(db);
}
