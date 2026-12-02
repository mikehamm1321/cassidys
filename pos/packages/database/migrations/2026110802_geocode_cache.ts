import { sql, type Kysely } from 'kysely';

/** Derived location-scoped cache only; customer-entered addresses and order history are unchanged. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE geocode_cache (
      location_id uuid NOT NULL REFERENCES locations(id),
      address_hash text NOT NULL CHECK (address_hash ~ '^[a-f0-9]{64}$'),
      provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 100),
      storage_policy text NOT NULL CHECK (storage_policy = 'PERMANENT_ALLOWED'),
      looked_up_at timestamptz NOT NULL,
      fresh_until timestamptz NOT NULL CHECK (fresh_until > looked_up_at),
      result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
      PRIMARY KEY(location_id,address_hash)
    );
  `.execute(db);
}
