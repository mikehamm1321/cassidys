import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sql } from 'kysely';
import {
  Migrator,
  type Migration,
  type MigrationProvider,
  type MigrationResultSet,
} from 'kysely/migration';
import type { Db } from './db';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * Loads `migrations/*.ts|*.js` sorted by file name. Kysely's own
 * FileMigrationProvider imports bare absolute paths, which Node's ESM loader
 * rejects on Windows ("Received protocol 'c:'"); this one imports file:// URLs.
 */
class FolderMigrationProvider implements MigrationProvider {
  constructor(private readonly folder: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const entries = await fs.readdir(this.folder);
    const files = entries
      .filter((f) => /\.(ts|js|mts|mjs)$/.test(f) && !f.endsWith('.d.ts'))
      .sort();
    const migrations: Record<string, Migration> = {};
    for (const file of files) {
      const url = pathToFileURL(path.join(this.folder, file)).href;
      const mod = (await import(url)) as Partial<Migration>;
      if (typeof mod.up !== 'function') {
        throw new Error(`Migration ${file} does not export an up() function`);
      }
      const name = file.replace(/\.(ts|js|mts|mjs)$/, '');
      migrations[name] = mod.down === undefined ? { up: mod.up } : { up: mod.up, down: mod.down };
    }
    return migrations;
  }
}

export function createMigrator(db: Db): Migrator {
  return new Migrator({
    db,
    provider: new FolderMigrationProvider(MIGRATIONS_DIR),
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

/** Names of migration files not yet applied to this database (empty when up to date). */
export async function pendingMigrations(db: Db): Promise<string[]> {
  const status = await migrationStatus(db);
  return status.filter((m) => m.executedAt === undefined).map((m) => m.name);
}

/**
 * DEV ONLY: drop and recreate the public schema, then migrate. Callers must run
 * `assertDevDatabase` first. Used by `pnpm db:reset` and the test harness.
 */
export async function resetAndMigrate(db: Db): Promise<MigrationReport> {
  // Table by table first. One DROP SCHEMA ... CASCADE locks every table, index and sequence
  // in a single transaction, and the full check resets several databases at once: together
  // they ran a standard PostgreSQL (64 locks a transaction) out of lock space ("out of
  // shared memory", 2026-11-23, R-84). A table at a time holds a handful of locks.
  const tables = await sql<{ tablename: string }>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  `.execute(db);
  for (const { tablename } of tables.rows)
    await sql`DROP TABLE IF EXISTS ${sql.id('public', tablename)} CASCADE`.execute(db);
  // Then what is left (functions, types, sequences): few objects, few locks.
  // IF EXISTS: a run stopped between the two statements must not break every later run.
  await sql`DROP SCHEMA IF EXISTS public CASCADE`.execute(db);
  await sql`CREATE SCHEMA public`.execute(db);
  // A migration at a time, each in its own transaction. `migrateToLatest` runs them all in
  // one (right for a shop's upgrade: all or nothing), which holds a lock on everything the
  // whole schema creates, over 1,600 here, until the end.
  const migrator = createMigrator(db);
  const applied: string[] = [];
  for (;;) {
    const step = report(await migrator.migrateUp());
    if (step.error !== undefined) {
      const reason = step.error instanceof Error ? step.error.message : JSON.stringify(step.error);
      throw new Error(`Migration ${step.failed ?? '?'} failed: ${reason}`, { cause: step.error });
    }
    if (step.applied.length === 0) return { applied, failed: undefined, error: undefined };
    applied.push(...step.applied);
  }
}
