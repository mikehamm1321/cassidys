import { createDb } from '@cassidys/database';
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
  if (db !== undefined) {
    app.addHook('onClose', async () => {
      await db.destroy();
    });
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
