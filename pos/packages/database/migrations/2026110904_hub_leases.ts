import { sql, type Kysely } from 'kysely';

/**
 * Risk R-09 (playbook MG-09): one process at a time runs a hub-wide job (the realtime and
 * scheduled-order pump). A starting hub takes the lease over (an older process may be a
 * stale one left running); the holder renews it while alive, and another process takes it
 * only after it expires.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE hub_leases (
      name text PRIMARY KEY,
      holder text NOT NULL,
      expires_at timestamptz NOT NULL,
      taken_at timestamptz NOT NULL
    );
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS hub_leases;`.execute(db);
}
