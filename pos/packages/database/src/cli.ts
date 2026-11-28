import { systemClock, systemIdGen } from '@cassidys/domain';
import { assertDevDatabase, createDb } from './db';
import { newPairingCode, tokenHash } from './staff/crypto';
import { StaffStore } from './staff/store';
import { IntegrationKeyStore } from './integrations/keys';
import { IntegrationScopeSchema } from '@cassidys/contracts';
import { migrateToLatest, migrationStatus, resetAndMigrate } from './migrate';
import { afterRestore } from './restore/after-restore';
import { createFirstOwner, ensureLocation, SetupError } from './staff/setup';
import {
  applyHardwareConfig,
  HardwareConfigError,
  parseHardwareConfig,
} from './production/hardware-config';
import { readSecret, secretLines } from './staff/prompt';
import { parsePrivacyRegister, PrivacyStore, type RegisterEntry } from './customers/privacy';
import { privacySweepCommand } from './customers/sweep-command';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { FirstMenuRefused, loadFirstMenu } from './menu/first-menu';
import { MenuStore, MenuValidationError } from './menu/store';
import { loadRecipePortions } from './production/recipe-portions';
import { applyIngredientList } from './production/ingredient-list';

/**
 * pnpm db:migrate | db:reset | db:status | hub:pair | privacy:sweep | hub:setup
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
  // Operator commands (migrations build indexes on whole tables): no per-statement limit.
  const db = createDb({
    connectionString: url,
    max: 2,
    applicationName: 'cassidys-db-cli',
    statementTimeoutMillis: 0,
  });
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
      case 'setup': {
        // M10-T03b: first-time setup of a shop hub (also in production): the location, then the
        // first owner with the PIN they choose. Never overwrites; refuses a second owner.
        const sub = process.argv[3];
        const flag = (name: string) => {
          const i = process.argv.indexOf(`--${name}`);
          return i === -1 ? undefined : process.argv[i + 1];
        };
        const slug = process.env['LOCATION_ID'] ?? 'loc_main';
        try {
          if (sub === 'location') {
            const result = await ensureLocation(db, {
              slug,
              name: flag('name') ?? '',
              timeZone: flag('timezone') ?? 'America/Los_Angeles',
              cutoff: flag('cutoff') ?? '04:00',
              ids: systemIdGen,
            });
            process.stdout.write(
              result.created
                ? `Created location ${slug}.\n`
                : `Location ${slug} already exists; left as it is.\n`,
            );
            return 0;
          }
          if (sub === 'owner') {
            const location = await db
              .selectFrom('locations')
              .select(['id', 'name'])
              .where('slug', '=', slug)
              .executeTakeFirst();
            if (!location) {
              process.stderr.write(`No location ${slug}: run hub:setup location first.\n`);
              return 1;
            }
            // A PIN typed into a window that is not a console (Git Bash) would show on screen:
            // only a real console, or a pipe the installer says it is using.
            if (!process.stdin.isTTY && !process.argv.includes('--pin-stdin')) {
              process.stderr.write(
                'Run this in PowerShell or Command Prompt so the PIN is not shown (or pipe it with --pin-stdin).\n',
              );
              return 2;
            }
            process.stdout.write(`Creating the owner of ${location.name} (${slug}).\n`);
            const { lines, close } = secretLines();
            try {
              const pin = await readSecret('Owner PIN (4 to 6 digits, not shown): ', lines);
              const again = await readSecret('Same PIN again: ', lines);
              if (pin !== again) {
                process.stderr.write('The two PINs differ; nothing was created.\n');
                return 1;
              }
              await createFirstOwner(db, {
                locationId: location.id,
                displayName: flag('name') ?? '',
                pin,
                now: systemClock.now(),
                ids: systemIdGen,
              });
            } finally {
              close();
            }
            process.stdout.write('Owner created. Sign in on a terminal with that PIN.\n');
            return 0;
          }
          if (sub === 'printers') {
            // The printers and kitchen stations file (printer-failure.md; no settings screen).
            const file = flag('file');
            if (file === undefined) {
              process.stderr.write('hub:setup printers --file <printers.json>\n');
              return 2;
            }
            const location = await db
              .selectFrom('locations')
              .select('id')
              .where('slug', '=', slug)
              .executeTakeFirst();
            if (!location) {
              process.stderr.write(`No location ${slug}: run hub:setup location first.\n`);
              return 1;
            }
            let raw: unknown;
            try {
              raw = JSON.parse(await readFile(file, 'utf8'));
            } catch {
              process.stderr.write(`Cannot read ${file} as JSON.\n`);
              return 1;
            }
            const result = await applyHardwareConfig(db, {
              locationId: location.id,
              config: parseHardwareConfig(raw),
              ids: systemIdGen,
              now: systemClock.now(),
            });
            const list = (label: string, names: string[]) =>
              names.length === 0 ? '' : `${label}: ${names.join(', ')}\n`;
            process.stdout.write(
              list('Printers added', result.printersAdded) +
                list('Printers updated', result.printersUpdated) +
                list('Stations added', result.stationsAdded) +
                list('Stations updated', result.stationsUpdated) +
                list('Left as they are (not in the file)', result.untouched),
            );
            return 0;
          }
          if (sub === 'recipes') {
            // Recipe ounces for the kitchen ticket (Q-67). Only the ounce columns are read.
            const file = flag('file');
            if (file === undefined) {
              process.stderr.write('hub:setup recipes --file <recipe-database.csv>\n');
              return 2;
            }
            const location = await db
              .selectFrom('locations')
              .select('id')
              .where('slug', '=', slug)
              .executeTakeFirst();
            if (!location) {
              process.stderr.write(`No location ${slug}: run hub:setup location first.
`);
              return 1;
            }
            let csv: string;
            try {
              csv = await readFile(file, 'utf8');
            } catch {
              process.stderr.write(`Cannot read ${file}.
`);
              return 1;
            }
            const published = await new MenuStore(db, systemClock, systemIdGen).getLatestPublished(
              location.id,
            );
            if (!published) {
              process.stderr.write('Publish the menu first: names are matched to it.\n');
              return 1;
            }
            const result = await loadRecipePortions(db, {
              locationId: location.id,
              csv,
              menu: published.document,
            });
            process.stdout.write(
              `Recipes loaded: ${String(result.rowsLoaded)} rows (${String(result.amountsStored)} amounts). Replaced this location's earlier recipes.
`,
            );
            for (const r of result.renamed)
              process.stdout.write(`Matched ${r.pizza} to the menu's ${r.menuName}
`);
            if (result.unmatched.length > 0) {
              process.stdout.write(
                `Not loaded (${String(result.unmatched.length)}), nothing was guessed:
`,
              );
              for (const u of result.unmatched)
                process.stdout.write(
                  u.pizza === ''
                    ? `  ${u.reason}
`
                    : `  line ${String(u.line)}: ${u.pizza} / ${u.ingredient}: ${u.reason}
`,
                );
            }
            return 0;
          }
          if (sub === 'ingredients') {
            // Q-115 (owner, 2026-11-28): build-your-own weights, regular and pan, from SP-1's
            // ingredient list. Shows the changes; writes them only with --apply.
            const file = flag('file');
            if (file === undefined) {
              process.stderr.write(
                'hub:setup ingredients --file <ingredient-list.csv> [--apply]\n' +
                  '  (the shop: docs/discovery/ingredient-list-2026-11-28.csv)\n',
              );
              return 2;
            }
            const location = await db
              .selectFrom('locations')
              .select('id')
              .where('slug', '=', slug)
              .executeTakeFirst();
            if (!location) {
              process.stderr.write(`No location ${slug}: run hub:setup location first.\n`);
              return 1;
            }
            let csv: string;
            try {
              // pnpm runs this in packages/database: a relative path is read from where it was typed.
              csv = await readFile(resolve(process.env['INIT_CWD'] ?? process.cwd(), file), 'utf8');
            } catch {
              process.stderr.write(`Cannot read ${file}.\n`);
              return 1;
            }
            const apply = process.argv.includes('--apply');
            const result = await applyIngredientList(
              db,
              location.id,
              { csv, apply, actorId: null },
              { clock: systemClock, idGen: systemIdGen },
            );
            const oz = (milli: number | null) =>
              milli === null ? 'none' : `${String(milli / 1000)} oz`;
            for (const c of result.changes)
              process.stdout.write(
                `  ${c.recipeKey === 'byo_pan' ? 'Pan     ' : 'Regular '} ${c.name}, ${c.sizeKey}: ${oz(c.beforeMilli)} -> ${oz(c.afterMilli)}\n`,
              );
            process.stdout.write(
              `${String(result.changes.length)} weights to change, ${String(result.unchanged)} already right, ${String(result.skipped.length)} rows skipped (heart-shaped, inactive or no weight).\n`,
            );
            for (const b of result.bad)
              process.stdout.write(`  line ${String(b.line)}: ${b.reason}\n`);
            for (const u of result.unmatched)
              process.stdout.write(`  line ${String(u.line)}: ${u.ingredient}: ${u.reason}\n`);
            if (result.bad.length + result.unmatched.length > 0) {
              process.stdout.write('Nothing was written: fix the lines above first.\n');
              return 1;
            }
            process.stdout.write(
              result.applied
                ? 'Saved. The kitchen ticket prints these weights from the next order.\n'
                : result.changes.length === 0
                  ? 'Nothing to change.\n'
                  : 'Nothing written yet. Run again with --apply to save these weights.\n',
            );
            return 0;
          }
          if (sub === 'menu') {
            // R-100: the hub's first menu, from a file. Never over a menu that is there.
            const file = flag('file');
            if (file === undefined) {
              process.stderr.write(
                'hub:setup menu --file <menu.json> (the shop: packages/database/seed/cassidys-menu.json)\n',
              );
              return 2;
            }
            const location = await db
              .selectFrom('locations')
              .select('id')
              .where('slug', '=', slug)
              .executeTakeFirst();
            if (!location) {
              process.stderr.write(`No location ${slug}: run hub:setup location first.\n`);
              return 1;
            }
            let raw: unknown;
            try {
              raw = JSON.parse(await readFile(file, 'utf8'));
            } catch {
              process.stderr.write(`Cannot read ${file} as JSON.\n`);
              return 1;
            }
            const result = await loadFirstMenu(db, {
              locationId: location.id,
              document: raw,
              source: basename(file),
              clock: systemClock,
              ids: systemIdGen,
            });
            process.stdout.write(
              result.status === 'LOADED'
                ? `Menu loaded and published as version ${String(result.version)}.\n`
                : `This menu is already the hub's menu (version ${String(result.version)}); nothing was changed.\n`,
            );
            for (const line of result.lines) process.stdout.write(`  ${line}\n`);
            process.stdout.write(
              'Check it in the back office (Editor); change it there from now on.\n',
            );
            return 0;
          }
        } catch (error) {
          if (error instanceof FirstMenuRefused || error instanceof MenuValidationError) {
            process.stderr.write(`${error.message}\n`);
            return 1;
          }
          if (error instanceof HardwareConfigError) {
            process.stderr.write(`${error.message}\n`);
            return 1;
          }
          if (error instanceof SetupError) {
            process.stderr.write(`${error.message}\n`);
            return 1;
          }
          throw error;
        }
        process.stderr.write(
          'hub:setup location --name "<shop name>" [--timezone <zone>] [--cutoff HH:MM]\n' +
            'hub:setup owner --name "<owner name>"  (asks for the PIN)\n' +
            'hub:setup printers --file <printers.json>\n' +
            'hub:setup ingredients --file <ingredient-list.csv> [--apply]\n',
        );
        return 2;
      }
      case 'privacy-sweep': {
        // M10-T08: the hub runs this daily; by hand after changing a retention period. The
        // queue retention with it, as on the hub.
        process.stdout.write(await privacySweepCommand(db, process.env, systemClock));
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
