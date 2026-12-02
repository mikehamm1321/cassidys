// Minimal `.env` reader used by vitest configs (plain JS: config files are
// loaded by Node, which cannot resolve the workspace packages' TS sources).
// KEY=VALUE lines, `#` comments, optional quotes, no interpolation.
// Keys already present in process.env win (CI sets them explicitly). Missing file → {}.
import { readFileSync } from 'node:fs';

/**
 * @param {string} file absolute path of the .env file
 * @returns {Record<string, string>}
 */
export function readDotEnv(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  /** @type {Record<string, string>} */
  const out = {};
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
