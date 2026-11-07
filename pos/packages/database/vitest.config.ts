import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Loads the repo-root `.env` (git-ignored) into the test environment so the
 * database integration tests find TEST_DATABASE_URL on a dev machine. Values
 * already present in the real environment win (CI sets them explicitly).
 * Minimal KEY=VALUE parser on purpose: no dependency, no interpolation.
 */
function readDotEnv(file: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) out[key] = value;
  }
  return out;
}

export default defineConfig({
  test: {
    env: readDotEnv(resolve(import.meta.dirname, '../../.env')),
  },
});
