import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { FileMigrationProvider, Migrator, type MigrationResultSet } from 'kysely/migration';
import type { Db } from './db';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export function createMigrator(db: Db): Migrator {
  return new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder: MIGRATIONS_DIR }),
    // Forward-only in production (BLUEPRINT §10.2 rule 7): never allow a migration
    // that sorts before an applied one to sneak in unnoticed.
    allowUnorderedMigrations: false,
  });
}

export interface MigrationReport {
  applied: string[];
  failed: string | undefined;
  error: unknown;
}

function report(result: MigrationResultSet): MigrationReport {
  const applied = (result.results ?? [])
    .filter((r) => r.status === 'Success')
    .map((r) => r.migrationName);
  const failed = (result.results ?? []).find((r) => r.status === 'Error')?.migrationName;
  return { applied, failed, error: result.error };
}

/** Apply every pending migration. Throws if one fails (after Kysely rolled it back). */
export async function migrateToLatest(db: Db): Promise<MigrationReport> {
  const migrator = createMigrator(db);
  const r = report(await migrator.migrateToLatest());
  if (r.error !== undefined) {
    const reason = r.error instanceof Error ? r.error.message : JSON.stringify(r.error);
    throw new Error(`Migration ${r.failed ?? '?'} failed: ${reason}`, { cause: r.error });
  }
  return r;
}

export async function migrationStatus(
  db: Db,
): Promise<{ name: string; executedAt: Date | undefined }[]> {
  const migrator = createMigrator(db);
  const list = await migrator.getMigrations();
  return list.map((m) => ({ name: m.name, executedAt: m.executedAt }));
}

/**
 * DEV ONLY: drop and recreate the public schema, then migrate. Callers must run
 * `assertDevDatabase` first. Used by `pnpm db:reset` and the test harness.
 */
export async function resetAndMigrate(db: Db): Promise<MigrationReport> {
  await sql`DROP SCHEMA public CASCADE`.execute(db);
  await sql`CREATE SCHEMA public`.execute(db);
  return migrateToLatest(db);
}
