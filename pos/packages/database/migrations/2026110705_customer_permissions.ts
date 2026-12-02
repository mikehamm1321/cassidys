import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const permission of ['CUSTOMER_VIEW', 'CUSTOMER_EDIT'])
    await sql`UPDATE roles SET permissions = permissions || ${JSON.stringify([permission])}::jsonb
      WHERE id IN ('OWNER','MANAGER','CASHIER') AND NOT permissions @> ${JSON.stringify([permission])}::jsonb`.execute(
      db,
    );
  await sql`CREATE INDEX customer_command_replay_idx ON audit_logs(location_id,request_id) WHERE action = 'CUSTOMER_SAVE'`.execute(
    db,
  );
}
