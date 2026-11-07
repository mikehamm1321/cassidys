import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { readDotEnv } from '../../scripts/read-dotenv.mjs';
export default defineConfig({
  test: { env: readDotEnv(resolve(import.meta.dirname, '../../.env')) },
});
