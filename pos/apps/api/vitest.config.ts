import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { readDotEnv } from '../../scripts/read-dotenv.mjs';

// Loads the repo-root .env (git-ignored) so TEST_DATABASE_URL reaches the tests on a dev machine.
export default defineConfig({
  test: {
    // The full check runs every package at once; under that load a PostgreSQL or screen test
    // that takes one second alone has passed the default 5 s. The limit is not what a test proves.
    testTimeout: 20_000,
    // A hook that migrates a database and opens a shop is many tests' worth of work: the
    // default 10 s was passed on GitHub's two cores (report-trend-pg, 2026-11-23) by a hook
    // that takes three seconds alone. As above, the limit is not what a hook proves.
    hookTimeout: 60_000,
    // Each PostgreSQL suite migrates a separate database. Bound concurrent DDL so
    // a standard local Postgres lock table survives the growing schema.
    maxWorkers: 2,
    env: readDotEnv(resolve(import.meta.dirname, '../../.env')),
  },
});
