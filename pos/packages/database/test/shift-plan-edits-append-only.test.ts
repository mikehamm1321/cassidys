import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { down, up } from '../migrations/2026111021_shift_plan_edits_append_only';

const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: shift plan edit log tests skipped');

/** The shift plan's manager change log only grows, like every other change log. */
describe.skipIf(!base)('shift_plan_edits is append-only', () => {
  let db: Db;
  const location = systemIdGen.next(),
    manager = systemIdGen.next(),
    edit = systemIdGen.next();
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_shift_plan_edits'),
      max: 2,
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},'plan_log','Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    await sql`INSERT INTO employees(id,location_id,display_name,role_id,active,pin_hash,failed_pin_attempts,locked_until,created_at,updated_at) VALUES(${manager},${location},'Synthetic manager','MANAGER',true,'test',0,null,now(),now())`.execute(
      db,
    );
    await sql`INSERT INTO shift_plan_edits(id,location_id,subject,subject_id,action,edited_by,before,after,created_at) VALUES(${edit},${location},'SHIFT','s1','CREATE',${manager},'{}','{"start":"10:00"}',now())`.execute(
      db,
    );
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('refuses updates and deletes, and still takes new rows', async () => {
    await expect(
      sql`UPDATE shift_plan_edits SET after='{}' WHERE id=${edit}`.execute(db),
    ).rejects.toThrow();
    await expect(sql`DELETE FROM shift_plan_edits WHERE id=${edit}`.execute(db)).rejects.toThrow();
    await sql`INSERT INTO shift_plan_edits(id,location_id,subject,subject_id,action,edited_by,before,after,created_at) VALUES(${systemIdGen.next()},${location},'WEEK','2026-11-09','PUBLISH',${manager},'{}','{}',now())`.execute(
      db,
    );
    const rows = await sql<{ n: string }>`SELECT count(*)::text AS n FROM shift_plan_edits`.execute(
      db,
    );
    expect(rows.rows[0]?.n).toBe('2');
  });

  it('down removes only the guard', async () => {
    const raw = db as unknown as Kysely<unknown>;
    await down(raw);
    try {
      await sql`UPDATE shift_plan_edits SET after='{}' WHERE id=${edit}`.execute(db);
    } finally {
      await up(raw);
    }
    await expect(sql`DELETE FROM shift_plan_edits WHERE id=${edit}`.execute(db)).rejects.toThrow();
  });
});
