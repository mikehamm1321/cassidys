import { sql, type Kysely } from 'kysely';

/** M6-T05a: card collection on a reader. Q-39 default grants it to cashier, manager and owner. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE roles SET permissions = permissions || '["CARD_COLLECT"]'::jsonb
      WHERE id IN ('OWNER','MANAGER','CASHIER') AND NOT permissions @> '["CARD_COLLECT"]'::jsonb;
  `.execute(db);
}
