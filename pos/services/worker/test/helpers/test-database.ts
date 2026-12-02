import { createDb, resetAndMigrate, sql, type Db } from '@cassidys/database';

/**
 * A database of this suite's own on the TEST_DATABASE_URL server, as @cassidys/testing's
 * ensureTestDatabase makes one (that package is not a dependency of the worker): never
 * DATABASE_URL, the TEST_DATABASE_SUFFIX ending per worktree, reset and migrated.
 */
const given = process.env['TEST_DATABASE_URL'];
export const testBaseUrl = given === undefined || given === '' ? undefined : given;

export async function freshTestDatabase(suite: string): Promise<{ db: Db; url: string }> {
  if (testBaseUrl === undefined) throw new Error('TEST_DATABASE_URL is not set');
  const suffix = process.env['TEST_DATABASE_SUFFIX'];
  const name = suffix ? `${suite}_${suffix}` : suite;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`bad test database name ${name}`);
  const admin = createDb({ connectionString: testBaseUrl, max: 1 });
  try {
    const found = await sql<{
      n: number;
    }>`select 1 as n from pg_database where datname = ${name}`.execute(admin);
    if (found.rows.length === 0)
      try {
        await sql.raw(`create database "${name}"`).execute(admin);
      } catch (error) {
        if ((error as { code?: string }).code !== '42P04') throw error;
      }
  } finally {
    await admin.destroy();
  }
  const url = new URL(testBaseUrl);
  url.pathname = `/${name}`;
  const db = createDb({ connectionString: url.toString(), max: 5 });
  await resetAndMigrate(db);
  return { db, url: url.toString() };
}

export async function insertLocation(
  db: Db,
  o: { id: string; slug: string; name?: string; timeZone?: string },
): Promise<void> {
  await db
    .insertInto('locations')
    .values({
      id: o.id,
      slug: o.slug,
      name: o.name ?? 'Test shop',
      timezone: o.timeZone ?? 'America/Los_Angeles',
      business_day_cutoff: '04:00',
      currency: 'USD',
      settings: '{}',
    })
    .execute();
}
