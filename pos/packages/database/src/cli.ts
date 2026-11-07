import { assertDevDatabase, createDb } from './db';
import { migrateToLatest, migrationStatus, resetAndMigrate } from './migrate';

/**
 * pnpm db:migrate | db:reset | db:status
 * Reads DATABASE_URL (see .env.example). `reset` refuses non-local hosts and production.
 */
async function main(): Promise<number> {
  const command = process.argv[2];
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    process.stderr.write('DATABASE_URL is not set. See docs/runbooks/dev-setup.md.\n');
    return 78;
  }
  const db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-db-cli' });
  try {
    switch (command) {
      case 'migrate': {
        const r = await migrateToLatest(db);
        process.stdout.write(
          r.applied.length === 0
            ? 'Database is up to date.\n'
            : `Applied ${r.applied.length} migration(s): ${r.applied.join(', ')}\n`,
        );
        return 0;
      }
      case 'reset': {
        assertDevDatabase(url, process.env['NODE_ENV']);
        const r = await resetAndMigrate(db);
        process.stdout.write(`Schema reset. Applied ${r.applied.length} migration(s).\n`);
        return 0;
      }
      case 'status': {
        const rows = await migrationStatus(db);
        for (const row of rows) {
          process.stdout.write(
            `${row.executedAt === undefined ? 'pending ' : 'applied '} ${row.name}\n`,
          );
        }
        return 0;
      }
      default:
        process.stderr.write('usage: cli.ts <migrate|reset|status>\n');
        return 2;
    }
  } finally {
    await db.destroy();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
