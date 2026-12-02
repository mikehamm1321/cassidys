import { existsSync, unlinkSync } from 'node:fs';
import { createDb, pendingMigrations } from '@cassidys/database';
import { buildApp, REPORT_DB_POOL } from './app';
import { ConfigError, loadConfig } from './config';
import { closeAndExit, migrationDecision, watchStopFile, type LifecycleLog } from './lifecycle';
import { gitDescribe, resolveVersion } from './version';

/** Entry point for the hub API process (run with `pnpm --filter @cassidys/app-api dev`). */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 78; // EX_CONFIG
      return;
    }
    throw error;
  }

  // The build this hub is, for /v1/health and every screen's footer.
  config = {
    ...config,
    APP_VERSION: resolveVersion(process.env['APP_VERSION'], () => gitDescribe(process.cwd())),
  };

  const db =
    config.DATABASE_URL === undefined
      ? undefined
      : createDb({ connectionString: config.DATABASE_URL });
  // C4: reports get their own two connections (REPORT_DB_POOL), never the till's.
  const reportDb =
    config.DATABASE_URL === undefined
      ? undefined
      : createDb({ connectionString: config.DATABASE_URL, ...REPORT_DB_POOL });
  // A schema behind the code fails per request (a missing table is a 500), so check at boot.
  // Applying is deliberate (`pnpm db:migrate`; see the dev-setup runbook), never automatic.
  // A database that cannot be asked yet (still starting) is not a reason to stay down.
  let pending: string[] = [];
  let pendingUnknown: unknown;
  if (db !== undefined) {
    try {
      pending = await pendingMigrations(db);
    } catch (err) {
      pendingUnknown = err;
    }
  }
  const decision = migrationDecision(config.NODE_ENV, pending);
  if (decision.action === 'refuse') {
    process.stderr.write(`${decision.message}\n`);
    await db?.destroy().catch(() => undefined);
    await reportDb?.destroy().catch(() => undefined);
    process.exit(1);
  }

  const app = buildApp(
    db === undefined || reportDb === undefined ? { config } : { config, db, reportDb },
  );
  // M10-T03 (threat T-06): a shop hub without its certificate sends PINs in the clear.
  if (config.NODE_ENV === 'production' && config.HTTPS_PFX_FILE === undefined)
    app.log.warn(
      'HTTPS is off: PINs and sessions cross the network unencrypted. Install the hub certificate (hub-install runbook).',
    );
  if (pendingUnknown !== undefined)
    app.log.warn({ err: pendingUnknown }, 'could not check for pending migrations');
  if (decision.action === 'warn') app.log.warn({ pending }, decision.message);
  if (db !== undefined) {
    app.addHook('onClose', async () => {
      await db.destroy();
    });
  }
  if (reportDb !== undefined) {
    app.addHook('onClose', async () => {
      await reportDb.destroy();
    });
  }

  const lifecycleLog: LifecycleLog = {
    info: (msg) => {
      app.log.info(msg);
    },
    error: (obj, msg) => {
      app.log.error(obj, msg);
    },
  };
  let stopping = false;
  let unwatch: (() => void) | undefined;
  // SIGINT, SIGTERM and the stop file all take this path, with the 20 s hard limit.
  const shutdown = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    unwatch?.();
    app.log.info({ reason }, 'shutting down');
    void closeAndExit({
      close: () => app.close(),
      exit: (code) => process.exit(code),
      log: lifecycleLog,
    });
  };
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  // Upgrades on Windows cannot send SIGTERM: the upgrade script creates this file instead.
  const stopFile = config.HUB_STOP_FILE;
  if (stopFile !== undefined)
    unwatch = watchStopFile({
      path: stopFile,
      exists: existsSync,
      remove: unlinkSync,
      onStop: () => {
        shutdown('stop file');
      },
      log: lifecycleLog,
    });

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err: unknown) => {
  process.stderr.write(
    `fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exitCode = 1;
});
