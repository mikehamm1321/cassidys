import { systemClock, systemIdGen } from '@cassidys/domain';
import { assertDevDatabase, createDb } from './db';
import { newPairingCode, tokenHash } from './staff/crypto';
import { StaffStore } from './staff/store';
import { IntegrationKeyStore } from './integrations/keys';
import { IntegrationScopeSchema } from '@cassidys/contracts';
import { migrateToLatest, migrationStatus, resetAndMigrate } from './migrate';

/**
 * pnpm db:migrate | db:reset | db:status | hub:pair
 * pnpm hub:key create <ai-orders|web-orders> <name…> | hub:key list | hub:key revoke <id>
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
      case 'key': {
        // Integration API keys (M7-T03a). The key is printed once and never stored.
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
        const keys = new IntegrationKeyStore(db);
        const [action, ...rest] = process.argv.slice(3);
        if (action === 'create') {
          const scope = IntegrationScopeSchema.safeParse(rest[0]);
          const name = rest.slice(1).join(' ').trim();
          if (!scope.success || name === '' || name.length > 60) {
            process.stderr.write(
              'usage: hub:key create <ai-orders|web-orders> <name, 1-60 characters>\n',
            );
            return 2;
          }
          const { key, row } = await keys.create({
            id: systemIdGen.next(),
            locationId: location.id,
            name,
            scope: scope.data,
            now: systemClock.now(),
          });
          process.stdout.write(
            `Created key ${row.keyPrefix}… for "${row.name}" (${row.scope}), id ${row.id}.\n` +
              `Key (shown once; store it in the integration's secret settings, never in code or chat):\n${key}\n`,
          );
          return 0;
        }
        if (action === 'list') {
          for (const k of await keys.list(location.id)) {
            process.stdout.write(
              `${k.id}  ${k.keyPrefix}…  ${k.scope}  ${k.name}  ${k.revokedAt === null ? 'active' : `revoked ${k.revokedAt.toISOString()}`}  last used ${k.lastUsedAt?.toISOString() ?? 'never'}\n`,
            );
          }
          return 0;
        }
        if (action === 'revoke' && rest[0] !== undefined) {
          // Never echo what was typed: a pasted key must not reach an error message.
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rest[0])) {
            process.stderr.write(
              rest[0].startsWith('cpk_')
                ? 'That looks like a key, not a key id. Run hub:key list for the id; revoke the key now if it was shared.\n'
                : 'Give the key id from hub:key list.\n',
            );
            return 2;
          }
          const done = await keys.revoke(location.id, rest[0], systemClock.now());
          process.stdout.write(done ? 'Revoked.\n' : 'No active key with that id.\n');
          return done ? 0 : 1;
        }
        process.stderr.write('usage: hub:key <create <scope> <name>|list|revoke <id>>\n');
        return 2;
      }
      default:
        process.stderr.write('usage: cli.ts <migrate|reset|status|pair|key>\n');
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
