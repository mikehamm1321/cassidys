import { sql, type Kysely } from 'kysely';

/** Additive permission; preserve any existing role customizations. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE roles SET permissions = permissions || '["PRINT_MANAGE"]'::jsonb
    WHERE id IN ('OWNER', 'MANAGER') AND NOT permissions @> '["PRINT_MANAGE"]'::jsonb`.execute(db);
}
export function down(): Promise<void> {
  throw new Error('Permission rollback needs an explicit reviewed migration');
}
