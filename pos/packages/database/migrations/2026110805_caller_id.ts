import { sql, type Kysely } from 'kysely';

/** Immutable source inbox; business retention is deferred to M10. No call audio. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE incoming_calls (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      source text NOT NULL CHECK(source = 'SIMULATOR'),
      external_id text NOT NULL CHECK(length(external_id) BETWEEN 1 AND 128),
      line_label text NOT NULL CHECK(length(line_label) BETWEEN 1 AND 64),
      occurred_at timestamptz NOT NULL,
      received_at timestamptz NOT NULL,
      caller jsonb NOT NULL CHECK(jsonb_typeof(caller) = 'object'),
      device_id text NOT NULL,
      employee_id uuid,
      UNIQUE(location_id, source, external_id)
    );
    CREATE INDEX incoming_calls_recent ON incoming_calls(location_id, occurred_at DESC, id DESC);
  `.execute(db);
}
