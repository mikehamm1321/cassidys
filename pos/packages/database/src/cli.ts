import { systemClock, systemIdGen } from '@cassidys/domain';
import { assertDevDatabase, createDb } from './db';
import { newPairingCode, tokenHash } from './staff/crypto';
import { StaffStore } from './staff/store';
import { migrateToLatest, migrationStatus, resetAndMigrate } from './migrate';

/**
 * pnpm db:migrate | db:reset | db:status | hub:pair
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
      case 'pair': {
        const slug = process.env['LOCATION_ID'] ?? 'loc_main';
        const location = await db
          .selectFrom('locations')
          .select('id')
          .where('slug', '=', slug)
          .executeTakeFirst();
        if (location === undefined) {
          process.stderr.write(`No location with slug ${slug}; run db:seed or create it first.\n`);
          return 1;
        }
        const code = newPairingCode();
        const now = systemClock.now();
        await new StaffStore(db).createPairingCode({
          id: systemIdGen.next(),
          locationId: location.id,
          codeHash: tokenHash(code),
          createdByEmployeeId: null,
          now,
          expiresAt: new Date(now.getTime() + 10 * 60_000),
        });
        process.stdout.write(
          `Pairing code ${code} (valid 10 minutes). On the new terminal: POST /v1/devices/register { pairingCode, name }.\n`,
        );
        return 0;
      }
      default:
        process.stderr.write('usage: cli.ts <migrate|reset|status|pair>\n');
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
