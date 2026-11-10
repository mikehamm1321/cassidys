import { createDb, pendingMigrations } from '@cassidys/database';
import { buildApp } from './app';
import { ConfigError, loadConfig } from './config';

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

  const db =
    config.DATABASE_URL === undefined
      ? undefined
      : createDb({ connectionString: config.DATABASE_URL });
  const app = buildApp(db === undefined ? { config } : { config, db });
  // M10-T03 (threat T-06): a shop hub without its certificate sends PINs in the clear.
  if (config.NODE_ENV === 'production' && config.HTTPS_PFX_FILE === undefined)
    app.log.warn(
      'HTTPS is off: PINs and sessions cross the network unencrypted. Install the hub certificate (hub-install runbook).',
    );
  if (db !== undefined) {
    app.addHook('onClose', async () => {
      await db.destroy();
    });
    // A schema behind the code fails per request (a missing table is a 500), so say so at boot.
    // Applying is deliberate (`pnpm db:migrate`; see the dev-setup runbook), never automatic.
    try {
      const pending = await pendingMigrations(db);
      if (pending.length > 0) {
        app.log.warn(
          { pending },
          `${String(pending.length)} database migration(s) pending — run pnpm db:migrate`,
        );
      }
    } catch (err) {
      app.log.warn({ err }, 'could not check for pending migrations');
    }
  }

  const shutdown = (signal: string): void => {
    app.log.info({ signal }, 'shutting down');
    app
      .close()
      .then(() => {
        process.exitCode = 0;
      })
      .catch((err: unknown) => {
        app.log.error({ err }, 'error during shutdown');
        process.exitCode = 1;
      });
  };
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err: unknown) => {
  process.stderr.write(
    `fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exitCode = 1;
});
