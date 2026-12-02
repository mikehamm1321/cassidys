import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE roles SET permissions = permissions || '["CASH_COLLECT"]'::jsonb
      WHERE id IN ('OWNER','MANAGER','DRIVER') AND NOT permissions @> '["CASH_COLLECT"]'::jsonb;
    UPDATE roles SET permissions = permissions || '["CASH_MANAGE"]'::jsonb
      WHERE id IN ('OWNER','MANAGER') AND NOT permissions @> '["CASH_MANAGE"]'::jsonb;
  `.execute(db);
}
