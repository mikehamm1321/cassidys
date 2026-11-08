import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { readDotEnv } from '../../scripts/read-dotenv.mjs';

// Loads the repo-root .env (git-ignored) so TEST_DATABASE_URL reaches the tests on a dev machine.
export default defineConfig({
  test: {
    // Each PostgreSQL suite migrates a separate database. Bound concurrent DDL so
    // a standard local Postgres lock table survives the growing schema.
    maxWorkers: 2,
    env: readDotEnv(resolve(import.meta.dirname, '../../.env')),
  },
});
