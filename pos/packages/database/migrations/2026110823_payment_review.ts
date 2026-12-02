import { sql, type Kysely } from 'kysely';

/** M6-T10a: managers and owners see card payments that need attention (read-only). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE roles SET permissions = permissions || '["PAYMENT_REVIEW"]'::jsonb
      WHERE id IN ('OWNER','MANAGER') AND NOT permissions @> '["PAYMENT_REVIEW"]'::jsonb;
  `.execute(db);
}
