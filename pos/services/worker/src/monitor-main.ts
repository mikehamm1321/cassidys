/**
 * M10-T07 hub monitor: one run, started every minute by Task Scheduler on the hub
 * (scripts/backup/install-schedule.ps1), outside the hub process so it can say when the hub
 * stops. `--test-alert` sends a test through every channel.
 *   pnpm hub:monitor [-- --test-alert]
 * Settings (environment, the hub's .env):
 *   DATABASE_URL           the hub database (required)
 *   HUB_URL                default http://127.0.0.1:4000
 *   MONITOR_NTFY_URL       the owner's phone (ntfy topic URL; Q-48); unset = log only.
 *                          `--new-topic` prints a fresh private one.
 *   MONITOR_HEARTBEAT_URL  pinged every run (e.g. a healthchecks.io check, Q-48); it alerts
 *                          the owner when the pings stop (hub PC off); unset = no heartbeat
 *   MONITOR_BACKUP_DIR     check backups are fresh, and the restore drill in its drill-log.jsonl
 *                          passed; default backups/ on the hub (NODE_ENV=production),
 *                          skipped elsewhere unless set
 *   MONITOR_DISK_PATHS     comma-separated folders on the drives to watch; default this folder
 *   MONITOR_STATE_FILE     default ../../logs/monitor-state.json
 *   MONITOR_ALERT_LOG      default ../../logs/alerts.jsonl
 *   LOCATION_ID            the location's slug (default loc_main), for the Support list
 * Every alert also goes to the back office's Support list (Support S0, monitor/incidents.ts)
 * when the database answers; when it does not, that channel fails and the others still go.
 * Each run then reconciles the list with the monitor state, when the database answered.
 */
import { join, resolve } from 'node:path';
import { createDb, databaseChecks, ping, SupportIncidentStore } from '@cassidys/database';
import { systemClock, systemIdGen, type CheckResult } from '@cassidys/domain';
import { backupCheck, diskCheck, drillCheck, hubChecks } from './monitor/checks';
import {
  DEFAULT_LOCATION_SLUG,
  IncidentNotifier,
  locationIdOnce,
  reconcileMonitorIncidents,
} from './monitor/incidents';
import { LogNotifier, newNtfyTopicUrl, NtfyNotifier, type Notifier } from './monitor/notify';
import { runMonitor, sendTestAlert } from './monitor/run';

const env = process.env;
if (process.argv.includes('--new-topic')) {
  // At the hub install: the private topic the owner subscribes to in the ntfy app.
  const url = newNtfyTopicUrl();
  console.log(
    `monitor: put this line in the hub's .env, then subscribe to the topic in the ntfy app:\nMONITOR_NTFY_URL=${url}\n(topic name: ${url.slice(url.lastIndexOf('/') + 1)}; keep it private)`,
  );
  process.exit(0);
}
const heartbeatUrl = env['MONITOR_HEARTBEAT_URL'];
const databaseUrl = env['DATABASE_URL'];
if (databaseUrl === undefined || databaseUrl === '') {
  console.error('monitor: DATABASE_URL is required');
  process.exit(78);
}
const root = resolve(import.meta.dirname, '../../..');
const notifiers: Notifier[] = [
  new LogNotifier(env['MONITOR_ALERT_LOG'] ?? resolve(root, 'logs/alerts.jsonl')),
];
if (env['MONITOR_NTFY_URL']) notifiers.push(new NtfyNotifier(env['MONITOR_NTFY_URL']));

if (process.argv.includes('--test-alert')) {
  const failures = await sendTestAlert(notifiers, systemClock.now());
  for (const f of failures)
    console.error(`monitor: test alert via ${f.notifier} failed: ${f.error}`);
  console.log(
    `monitor: test alert sent via ${notifiers.map((n) => n.name).join(', ')}${env['MONITOR_NTFY_URL'] ? '' : ' (no phone channel set: MONITOR_NTFY_URL)'}`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}

const db = createDb({ connectionString: databaseUrl, max: 2, applicationName: 'cassidys-monitor' });
const database = new URL(databaseUrl).pathname.replace(/^\//, '');
// Set by this run's database check; the Support list channel does not wait on a dead database.
let databaseUp = false;
// Not part of `--test-alert` above: a test is never an incident.
const store = new SupportIncidentStore(db, systemIdGen);
const locationId = locationIdOnce(db, env['LOCATION_ID'] ?? DEFAULT_LOCATION_SLUG);
const runNotifiers: Notifier[] = [
  ...notifiers,
  new IncidentNotifier({ store, locationId, databaseUp: () => databaseUp }),
];
try {
  const run = await runMonitor({
    now: systemClock.now(),
    stateFile: env['MONITOR_STATE_FILE'] ?? resolve(root, 'logs/monitor-state.json'),
    notifiers: runNotifiers,
    // The Support list made to agree with the state, when the database answered this run.
    reconcile: async (state, results) =>
      databaseUp
        ? reconcileMonitorIncidents({ store, locationId, state, results, now: systemClock.now() })
        : { errors: [] },
    ...(heartbeatUrl
      ? {
          heartbeat: async () => {
            const res = await fetch(heartbeatUrl, { signal: AbortSignal.timeout(10_000) });
            if (!res.ok) throw new Error(`heartbeat answered ${String(res.status)}`);
          },
        }
      : {}),
    collect: async () => {
      // `hub` and `hub-loop` (how late the hub runs) from one health answer.
      const results: CheckResult[] = await hubChecks(env['HUB_URL'] ?? 'http://127.0.0.1:4000');
      try {
        await ping(db);
        databaseUp = true;
        results.push({ id: 'database', severity: 'ok', summary: 'The database is answering' });
        // Includes `database-queries` (long-running and blocked requests, Support S0).
        results.push(
          ...(await databaseChecks(db, systemClock, systemIdGen, {
            requireKitchenStation: env['NODE_ENV'] === 'production',
            scheduleLeadMinutes: Number(env['SCHEDULE_PREP_LEAD_MINUTES'] ?? 15),
          })),
        );
      } catch {
        // The database checks did not run: their alerts stay as they were.
        databaseUp = false;
        results.push({
          id: 'database',
          severity: 'critical',
          summary:
            'The hub database does not answer: the shop cannot take orders. Restart the hub PC.',
        });
      }
      results.push(
        diskCheck((env['MONITOR_DISK_PATHS'] ?? process.cwd()).split(',').map((p) => p.trim())),
      );
      const backups =
        env['MONITOR_BACKUP_DIR'] ??
        (env['NODE_ENV'] === 'production' ? resolve(root, 'backups') : undefined);
      if (backups) {
        results.push(backupCheck(backups, database, systemClock.now()));
        // The nightly restore drill writes its result next to the backups.
        results.push(drillCheck(join(backups, 'drill-log.jsonl'), systemClock.now()));
      }
      return results;
    },
  });
  for (const f of run.failures) console.error(`monitor: ${f.notifier} failed: ${f.error}`);
  const bad = run.checks.filter((c) => c.severity !== 'ok');
  console.log(
    `monitor: ${String(run.checks.length)} checks, ${String(bad.length)} not ok${bad.length ? ` (${bad.map((c) => c.id).join(', ')})` : ''}; ${String(run.sent.length)} alert(s) sent`,
  );
} finally {
  await db.destroy();
}
