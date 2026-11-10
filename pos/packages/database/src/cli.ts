import { systemClock, systemIdGen } from '@cassidys/domain';
import { assertDevDatabase, createDb } from './db';
import { newPairingCode, tokenHash } from './staff/crypto';
import { StaffStore } from './staff/store';
import { IntegrationKeyStore } from './integrations/keys';
import { IntegrationScopeSchema } from '@cassidys/contracts';
import { migrateToLatest, migrationStatus, resetAndMigrate } from './migrate';
import { afterRestore } from './restore/after-restore';
import {
  parsePrivacyRegister,
  PrivacyStore,
  privacySweep,
  type RegisterEntry,
} from './customers/privacy';
import { readFile } from 'node:fs/promises';

/**
 * pnpm db:migrate | db:reset | db:status | hub:pair | privacy:sweep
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
      case 'after-restore': {
        // M10-T05e: run once right after a restore, before the shop takes orders again.
        const flag = (name: string) => {
          const i = process.argv.indexOf(`--${name}`);
          return i === -1 ? undefined : process.argv[i + 1];
        };
        const taken = flag('backup-time');
        // An ISO time with Z or an offset: a bare local time would depend on this PC's zone.
        if (
          taken === undefined ||
          !/(Z|[+-]\d{2}:\d{2})$/.test(taken) ||
          Number.isNaN(Date.parse(taken))
        ) {
          process.stderr.write(
            'after-restore: pass --backup-time <ISO time the backup started, ending in Z or an offset>\n',
          );
          return 2;
        }
        const gap = flag('gap');
        const result = await afterRestore(db, {
          now: systemClock.now(),
          backupTakenAt: new Date(taken),
          idGen: systemIdGen,
          ...(gap === undefined ? {} : { gap: Number(gap) }),
        });
        // M10-T08 (ADR-0013): erasures made after the backup come back with it: apply every
        // recorded one again, from the database and from the register file outside it.
        const registerFile = process.env['PRIVACY_REGISTER_FILE'];
        const register = registerFile
          ? parsePrivacyRegister(
              await readFile(registerFile, 'utf8').catch((error: unknown) => {
                if ((error as { code?: string }).code === 'ENOENT') return '';
                throw error;
              }),
            )
          : { byLocation: new Map<string, RegisterEntry[]>(), skipped: 0 };
        const privacy = new PrivacyStore(db, systemClock, systemIdGen);
        let erasures = 0;
        for (const location of result.locations)
          erasures += await privacy.reapply(
            location.locationId,
            register.byLocation.get(location.locationId) ?? [],
          );
        const lines = [
          `after-restore (backup from ${new Date(taken).toISOString()}):`,
          `- ${String(erasures)} recorded erasure(s) applied again${registerFile ? '' : ' (no PRIVACY_REGISTER_FILE: database register only)'}${register.skipped > 0 ? `; ${String(register.skipped)} unreadable register line(s)` : ''}`,
          `- order numbers moved on by ${String(result.gap)} at ${String(result.locations.length)} location(s)`,
          `- ${String(result.sessionsEnded)} sign-in(s) ended; unused approvals and pairing codes lapsed`,
          `- ${String(result.printJobsToCheck)} print job(s) marked to check before reprinting`,
          `- ${String(result.scheduledSendsHeld)} scheduled kitchen send(s) held: send them from the order board if the kitchen has no ticket`,
          'A backup cannot tell, so check by hand (DR runbook):',
          '- card payments taken since the backup are only at the card provider;',
          '- integration keys, devices and staff removed since the backup are active again: remove them again;',
          '- orders taken since the backup: re-enter them from their printed tickets.',
        ];
        process.stdout.write(`${lines.join('\n')}\n`);
        return 0;
      }
      case 'privacy-sweep': {
        // M10-T08: the hub runs this daily; by hand after changing the retention period.
        const days = Number(process.env['PRIVACY_CALLER_RETENTION_DAYS'] ?? '90');
        const result = await privacySweep(db, {
          now: systemClock.now(),
          callerRetentionDays: days,
        });
        process.stdout.write(
          `privacy sweep (caller records older than ${String(days)} days): ` +
            `${String(result.callerIdDeleted)} caller-ID entries deleted, ` +
            `${String(result.aiCallersCleared)} AI callers cleared, ` +
            `${String(result.geocodesDeleted)} stale map lookups and ` +
            `${String(result.retryAnswersDeleted)} expired retry answers deleted\n`,
        );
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
