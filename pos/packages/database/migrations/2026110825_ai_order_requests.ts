import { sql, type Kysely } from 'kysely';

/**
 * M7-T03b: one row per AI phone order: which integration key sent it, the agent's own
 * id for it, a hash of the request (a late retry with a different body is refused) and
 * the caller's details. Caller details live here, not in the order note, so they never
 * reach kitchen tickets and can be removed under the retention policy (M10) without
 * touching order events.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE ai_order_requests (
      order_id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      key_id uuid NOT NULL REFERENCES integration_keys(id),
      external_order_id text NOT NULL CHECK (external_order_id ~ '^[A-Za-z0-9._:-]{1,80}$'),
      request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
      caller_name text CHECK (caller_name IS NULL OR length(caller_name) BETWEEN 1 AND 60),
      caller_phone text CHECK (caller_phone IS NULL OR length(caller_phone) BETWEEN 7 AND 20),
      created_at timestamptz NOT NULL,
      UNIQUE (key_id, external_order_id),
      FOREIGN KEY (location_id, order_id) REFERENCES orders(location_id, id)
    );
  `.execute(db);
}
