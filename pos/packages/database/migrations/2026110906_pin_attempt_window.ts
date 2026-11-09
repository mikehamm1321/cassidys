import { sql, type Kysely } from 'kysely';

/**
 * M10-T01 (threat model, PIN guessing): a terminal's wrong-PIN count belongs to a window
 * (fifteen minutes from its first try), so a typo now and then never adds up to a
 * lockout, while a correct PIN no longer wipes the count. Additive; null = no window open.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS pin_window_started_at timestamptz`.execute(
    db,
  );
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE devices DROP COLUMN IF EXISTS pin_window_started_at`.execute(db);
}
