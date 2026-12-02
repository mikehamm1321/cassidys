/**
 * Support S0: `pnpm hub:diagnose -- <incident id> [--out <folder>] [--minutes N] [--print]`.
 * Writes one evidence bundle for one incident (run.ts says what is in it and what is not).
 * Safe while the hub is running: it only reads the database and the logs.
 * Settings (environment, the hub's .env):
 *   DATABASE_URL        the hub database (read only)
 *   LOCATION_ID         the location's slug (default loc_main)
 *   HUB_URL             default http://127.0.0.1:4000 (GET /v1/health, 5 s; missing is fine)
 *   HUB_DATA_DIR        the hub's data folder: logs\hub.log, logs\printing.log, releases.log
 *                       (install.ps1 -DataDir); default C:\CassidysHub with NODE_ENV=production,
 *                       otherwise this repository
 *   MONITOR_STATE_FILE  default ../../logs/monitor-state.json (as the monitor)
 *   MONITOR_ALERT_LOG   default ../../logs/alerts.jsonl (as the monitor)
 * The file goes to <HUB_DATA_DIR>\logs\support\incident-<id>.txt unless --out says otherwise.
 * Exit codes: plan.ts DIAGNOSE_EXIT (0 written, 1 refused, 2 unknown id, 3 no database, …).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDb } from '@cassidys/database';
import { DEFAULT_LOCATION_SLUG } from '../monitor/incidents';
import { DIAGNOSE_USAGE, parseDiagnoseArgs } from './plan';
import { nodeDiagnoseFs } from './read';
import { runDiagnose } from './run';

const env = process.env;
const root = resolve(import.meta.dirname, '../../../..');
const parsed = parseDiagnoseArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.error);
  console.error(DIAGNOSE_USAGE);
  process.exit(parsed.exit);
}
const givenDataDir = env['HUB_DATA_DIR'];
const dataDir =
  givenDataDir !== undefined && givenDataDir !== ''
    ? givenDataDir
    : env['NODE_ENV'] === 'production'
      ? 'C:\\CassidysHub'
      : root;
const databaseUrl = env['DATABASE_URL'];
const db =
  databaseUrl === undefined || databaseUrl === ''
    ? undefined
    : createDb({ connectionString: databaseUrl, max: 1, applicationName: 'cassidys-diagnose' });
const hubUrl = (env['HUB_URL'] ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
let code: number;
try {
  code = await runDiagnose({
    args: parsed.args,
    db,
    locationSlug: env['LOCATION_ID'] ?? DEFAULT_LOCATION_SLUG,
    paths: {
      logsDir: join(dataDir, 'logs'),
      releasesLog: join(dataDir, 'releases.log'),
      monitorState: env['MONITOR_STATE_FILE'] ?? resolve(root, 'logs/monitor-state.json'),
      alertsLog: env['MONITOR_ALERT_LOG'] ?? resolve(root, 'logs/alerts.jsonl'),
    },
    fs: nodeDiagnoseFs,
    health: async () => {
      // 503 is the hub answering "degraded": still an answer worth keeping.
      const res = await fetch(`${hubUrl}/v1/health`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok && res.status !== 503) return undefined;
      const body: unknown = await res.json();
      return body;
    },
    fallbackVersion: () => {
      try {
        const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
          version?: unknown;
        };
        return typeof pkg.version === 'string' ? pkg.version : undefined;
      } catch {
        return undefined;
      }
    },
    now: new Date(),
    out: (line) => {
      console.log(line);
    },
    err: (line) => {
      console.error(line);
    },
  });
} finally {
  await db?.destroy();
}
process.exit(code);
