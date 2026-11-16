import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { readDotEnv } from '../../scripts/read-dotenv.mjs';

// Loads the repo-root .env (git-ignored) so TEST_DATABASE_URL reaches the tests on a dev
// machine. Without it the PostgreSQL store tests here are skipped without a word.
export default defineConfig({
  test: {
    testTimeout: 20_000,
    maxWorkers: 2,
    env: readDotEnv(resolve(import.meta.dirname, '../../.env')),
  },
});
