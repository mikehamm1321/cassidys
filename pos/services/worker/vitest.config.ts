import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { readDotEnv } from '../../scripts/read-dotenv.mjs';

// Loads the repo-root .env (git-ignored) so TEST_DATABASE_URL reaches the tests on a dev
// machine. Without it the PostgreSQL tests here (hub:diagnose end to end) are skipped
// without a word, which is how a broken one would go unnoticed.
export default defineConfig({
  test: {
    testTimeout: 20_000,
    maxWorkers: 2,
    env: readDotEnv(resolve(import.meta.dirname, '../../.env')),
  },
});
