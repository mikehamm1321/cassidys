import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { readDotEnv } from '../../scripts/read-dotenv.mjs';

// Loads the repo-root .env (git-ignored) so TEST_DATABASE_URL reaches the tests on a dev machine.
export default defineConfig({
  test: {
    // As in the other packages with PostgreSQL tests (apps/api, packages/database): under the
    // full check a test or a setup step that takes a second alone passes the default limits,
    // and the limit is not what either proves.
    testTimeout: 20_000,
    hookTimeout: 60_000,
    // Each PostgreSQL suite here migrates its own database. Four at once, beside the other
    // packages' two each, ran a standard Postgres out of lock space ("out of shared memory",
    // 2026-11-23, once the schema had two more migrations): bound them as the others are.
    maxWorkers: 2,
    env: readDotEnv(resolve(import.meta.dirname, '../../.env')),
  },
});
