import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  emptyAlertState,
  evaluateAlerts,
  type AlertNotification,
  type AlertState,
  type CheckResult,
} from '@cassidys/domain';
import { INCIDENTS_NOTIFIER } from './incidents';

/** How a reconcile failure is named among the run's failures. */
export const RECONCILE_NOTIFIER = 'incidents-reconcile';
import type { Notifier } from './notify';

/**
 * M10-T07: one monitor run (Task Scheduler starts it every minute on the hub). Run the
 * checks, apply the alert rules to the state kept from the last run, send what is due to
 * every channel, keep the new state. A channel that fails (no internet) does not stop the
 * others; the failure is reported in the result and the alert is still in the log.
 */
export interface MonitorRun {
  checks: CheckResult[];
  sent: AlertNotification[];
  failures: { notifier: string; error: string }[];
}

export function loadState(file: string): AlertState {
  if (!existsSync(file)) return emptyAlertState();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const alerts: unknown =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { alerts?: unknown }).alerts
        : undefined;
    return typeof alerts === 'object' && alerts !== null
      ? { alerts: alerts as AlertState['alerts'] }
      : emptyAlertState();
  } catch {
    // A damaged state file only means alerts may repeat once.
    return emptyAlertState();
  }
}

function saveState(file: string, state: AlertState): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.writing`;
  writeFileSync(temporary, JSON.stringify(state, null, 2));
  renameSync(temporary, file);
}

async function deliver(
  alerts: readonly AlertNotification[],
  notifiers: readonly Notifier[],
): Promise<(MonitorRun['failures'][number] & { alert: AlertNotification })[]> {
  const failures: (MonitorRun['failures'][number] & { alert: AlertNotification })[] = [];
  for (const alert of alerts)
    for (const notifier of notifiers)
      try {
        await notifier.send(alert);
      } catch (error) {
        failures.push({
          alert,
          notifier: notifier.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
  return failures;
}

/** Channels on the hub itself: an alert only they took has not reached anyone's phone. */
const LOCAL_CHANNELS: ReadonlySet<string> = new Set(['log', INCIDENTS_NOTIFIER]);

export async function runMonitor(deps: {
  collect: () => Promise<CheckResult[]>;
  notifiers: readonly Notifier[];
  stateFile: string;
  now: Date;
  /**
   * Q-48: tell an outside service the monitor ran. It alerts the owner when the pings stop
   * (the hub PC lost power, or the monitor stopped), which nothing on the hub can do.
   */
  heartbeat?: () => Promise<void>;
  /**
   * Support S0i: after the channels, make the Support list agree with the state just kept
   * (monitor/incidents.ts `reconcileMonitorIncidents`; the caller skips it when the database
   * is down). Its errors, or a throw, are reported like a failing channel; never past the run.
   */
  reconcile?: (state: AlertState, checks: readonly CheckResult[]) => Promise<{ errors: string[] }>;
}): Promise<MonitorRun> {
  const checks = await deps.collect();
  const previous = loadState(deps.stateFile);
  const { state, notifications } = evaluateAlerts(previous, checks, deps.now.toISOString());
  const failures = await deliver(notifications, deps.notifiers);
  // An alert that reached no phone (only the log, or the hub's own Support list) is sent
  // again on the next run.
  const phone = (name: string) => !LOCAL_CHANNELS.has(name);
  const phones = deps.notifiers.filter((n) => phone(n.name)).length;
  for (const alert of notifications) {
    const missed = failures.filter((f) => f.alert === alert && phone(f.notifier)).length;
    const record = state.alerts[alert.checkId];
    if (phones > 0 && missed === phones && record !== undefined) {
      const before = previous.alerts[alert.checkId]?.notifiedAt;
      if (before === undefined) delete record.notifiedAt;
      else record.notifiedAt = before;
    }
  }
  saveState(deps.stateFile, state);
  const reported = failures.map(({ notifier, error }) => ({ notifier, error }));
  if (deps.reconcile !== undefined)
    try {
      const { errors } = await deps.reconcile(state, checks);
      for (const error of errors) reported.push({ notifier: RECONCILE_NOTIFIER, error });
    } catch (error) {
      reported.push({
        notifier: RECONCILE_NOTIFIER,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  if (deps.heartbeat !== undefined)
    try {
      await deps.heartbeat();
    } catch (error) {
      reported.push({
        notifier: 'heartbeat',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  return { checks, sent: notifications, failures: reported };
}

/** `--test-alert`: proves every channel reaches the owner (BLUEPRINT M10-T07 "alert test fires"). */
export async function sendTestAlert(
  notifiers: readonly Notifier[],
  now: Date,
): Promise<MonitorRun['failures']> {
  const at = now.toISOString();
  const failures = await deliver(
    [
      {
        kind: 'TEST',
        checkId: 'test',
        severity: 'ok',
        summary: 'This is a test from the shop hub. If you see it, hub alerts reach this phone.',
        since: at,
        at,
      },
    ],
    notifiers,
  );
  return failures.map(({ notifier, error }) => ({ notifier, error }));
}
