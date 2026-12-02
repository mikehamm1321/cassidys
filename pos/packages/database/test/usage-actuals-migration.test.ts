import { describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb } from '../src/db';
import { createMigrator, migrateToLatest, resetAndMigrate } from '../src/migrate';

const base = testDatabaseBaseUrl();

const table = (db: ReturnType<typeof createDb>) =>
  sql<{ n: string }>`SELECT count(*)::text AS n FROM pg_tables WHERE tablename = 'usage_actuals'`
    .execute(db)
    .then((r) => r.rows[0]?.n);

describe.skipIf(!base)('the usage actuals migration (2026112901, ADR-0020)', () => {
  it('rolls back only while no usage was brought in', async () => {
    const db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_usage_migration'),
    });
    try {
      await resetAndMigrate(db);
      expect(await table(db)).toBe('1');
      // The migrations after this one first (empty, so they roll back), so this is the last.
      const later = ['2026120101_business_day_tills'];
      const toThis = async () => {
        expect(
          (await createMigrator(db).migrateTo('2026112901_usage_actuals')).error,
        ).toBeUndefined();
      };
      await toThis();

      // Empty: the rollback removes the table, and it comes back on the next migration.
      const down = await createMigrator(db).migrateDown();
      expect(down.error).toBeUndefined();
      expect(down.results?.map((r) => r.migrationName)).toEqual(['2026112901_usage_actuals']);
      expect(await table(db)).toBe('0');
      expect((await migrateToLatest(db)).applied).toEqual(['2026112901_usage_actuals', ...later]);
      await toThis();

      // Holding a manager's import: the rollback refuses and the row stays.
      const location = await sql<{ id: string }>`SELECT id FROM locations LIMIT 1`.execute(db);
      let locationId = location.rows[0]?.id;
      if (locationId === undefined) {
        locationId = '00000000-0000-4000-8000-0000000000a1';
        await sql`INSERT INTO locations (id, slug, name, timezone, business_day_cutoff, currency,
            settings)
          VALUES (${locationId}, 'usage-migration', 'usage-migration', 'America/Los_Angeles',
            '04:00', 'USD', '{}')`.execute(db);
      }
      await sql`INSERT INTO usage_actuals (location_id, period_from, period_to, ingredient_key,
          ingredient_name, actual_milli_ounces, source, imported_at, batch_id)
        VALUES (${locationId}, '2026-11-23', '2026-11-29', 'pepperoni', 'Pepperoni', 12000, 'TYPED',
          now(), '00000000-0000-4000-8000-0000000000b1')`.execute(db);
      const refused = await createMigrator(db).migrateDown();
      expect(String(refused.error)).toMatch(/Usage actuals rollback needs an explicit/);
      expect(await table(db)).toBe('1');
      const kept = await sql<{ n: string }>`SELECT count(*)::text AS n FROM usage_actuals`.execute(
        db,
      );
      expect(kept.rows[0]?.n).toBe('1');
    } finally {
      await db.destroy();
    }
  });
});
