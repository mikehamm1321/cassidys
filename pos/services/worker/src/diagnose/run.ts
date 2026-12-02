import { join } from 'node:path';
import { ping, sql, SupportIncidentStore, type Db } from '@cassidys/database';
import {
  buildEvidenceBundle,
  EvidenceBundleRefused,
  hasPersonalData as realHasPersonalData,
  redactTechnicalText,
  summarizeBundle,
  systemIdGen,
  type EvidenceIncident,
  type EvidenceLogInput,
} from '@cassidys/domain';
import { hubLocation, type HubLocation } from '../monitor/incidents';
import { DIAGNOSE_EXIT, evidenceWindow, outputPath, type DiagnoseArgs } from './plan';
import {
  DIAGNOSE_BUDGETS,
  readAlerts,
  readLogWindow,
  readMonitorState,
  readReleases,
  type DiagnoseFs,
  type LogReading,
} from './read';

/**
 * Support S0 `pnpm hub:diagnose <incident id>` (SUPPORT_AGENTS.md §4.2 "Evidence bundle"):
 * one incident and the evidence around it, cleaned, in one file for a developer. Read-only:
 * the database is read in a READ ONLY transaction, the hub's logs are only read, and the one
 * thing written is the bundle (`<logs folder>/support/incident-<id>.txt`, atomically). When
 * the bundle's own guard finds personal data or a secret left in it, NOTHING is written and
 * the command says which sections and why, never the text.
 */
export interface DiagnosePaths {
  /** Where hub.log and printing.log (and their rotated files) are. */
  logsDir: string;
  /** releases.log (release.ps1 writes it in the hub's data folder). */
  releasesLog: string;
  /** The monitor's files (MONITOR_STATE_FILE, MONITOR_ALERT_LOG). */
  monitorState: string;
  alertsLog: string;
}

export interface DiagnoseDeps {
  args: DiagnoseArgs;
  /** Undefined when DATABASE_URL is not set. */
  db: Db | undefined;
  locationSlug: string;
  paths: DiagnosePaths;
  fs: DiagnoseFs;
  /** GET /v1/health from the local hub: the parsed answer, or undefined. */
  health: () => Promise<unknown>;
  /** The hub's version when the health answer does not say (the repository's package.json). */
  fallbackVersion: () => string | undefined;
  now: Date;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Injected for tests; the real detector by default. */
  hasPersonalData?: (text: string) => boolean;
  budgets?: Partial<typeof DIAGNOSE_BUDGETS>;
}

/** Runs `fn` in a READ ONLY transaction: any write in it fails in PostgreSQL itself. */
export async function readOnly<T>(db: Db, fn: (db: Db) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`SET TRANSACTION READ ONLY`.execute(trx);
    return fn(trx);
  });
}

/** What a refusal means, in plain words: never the text that was flagged. */
export function refusalWords(refused: EvidenceBundleRefused): string[] {
  const why: string[] = [];
  if (refused.personalData)
    why.push(
      'something in it still looks like personal data (a phone number, an email address, a card number or a street address)',
    );
  const kinds: Record<string, string> = {
    'integration-key': 'an integration key',
    'stripe-key': 'a Stripe key',
    'bearer-token': 'a bearer token',
    'auth-header': 'an authorization or device-token header with its value',
  };
  for (const kind of refused.secretKinds)
    why.push(`it contains what looks like ${kinds[kind] ?? 'a secret'}`);
  if (refused.checkFailed) why.push('the cleaner or the personal-data check itself failed');
  if (why.length === 0) why.push('the final check flagged it');
  const where =
    refused.sections.length === 0
      ? 'the whole text'
      : `${refused.sections.join(', ')} (${String(refused.flaggedLines)} flagged line${refused.flaggedLines === 1 ? '' : 's'})`;
  return [
    'The evidence bundle was NOT written: it did not pass the last privacy check.',
    `Why: ${why.join('; ')}.`,
    `Where: ${where}.`,
    'Nothing was saved. Tell the developer: the cleaner missed something in these sections, and the text was not shown here on purpose.',
  ];
}

function logNotes(reading: LogReading): string[] {
  const notes: string[] = [];
  const read = reading.files.map((f) => f.name);
  notes.push(
    `${reading.source}.log: ${read.length === 0 ? 'no file overlaps the window' : `read ${read.join(', ')}`}` +
      (reading.skippedFiles > 0
        ? ` (${String(reading.skippedFiles)} older file${reading.skippedFiles === 1 ? '' : 's'} outside the window not opened)`
        : '') +
      `; ${String(reading.lines.length)} line${reading.lines.length === 1 ? '' : 's'} near the window kept`,
  );
  const long = reading.files.reduce((n, f) => n + f.report.longLines, 0);
  if (long > 0)
    notes.push(
      `${reading.source}.log: ${String(long)} line${long === 1 ? '' : 's'} over 64 KB skipped`,
    );
  if (reading.stoppedFor === 'reading')
    notes.push(
      `${reading.source}.log: stopped reading at the byte budget; later lines were not read`,
    );
  if (reading.stoppedFor === 'keeping')
    notes.push(
      `${reading.source}.log: stopped at the budget for kept lines; later lines in the window were not read`,
    );
  return notes;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export async function runDiagnose(deps: DiagnoseDeps): Promise<number> {
  const { args, out, err } = deps;
  const budgets = { ...DIAGNOSE_BUDGETS, ...deps.budgets };
  if (deps.db === undefined) {
    err(
      'The hub database is not set up here (DATABASE_URL is missing in the .env), so the incident cannot be read.',
    );
    return DIAGNOSE_EXIT.noDatabase;
  }
  const db = deps.db;
  try {
    await ping(db);
  } catch {
    err(
      'The hub database does not answer, so the incident cannot be read. Check that the hub PC and its database are running, then try again.',
    );
    return DIAGNOSE_EXIT.noDatabase;
  }

  let location: HubLocation | undefined;
  let incident: EvidenceIncident | undefined;
  try {
    ({ location, incident } = await readOnly(db, async (trx) => {
      const found = await hubLocation(trx, deps.locationSlug);
      if (found === undefined) return { location: undefined, incident: undefined };
      const detail = await new SupportIncidentStore(trx, systemIdGen).detail(
        found.id,
        args.incidentId,
      );
      return {
        location: found,
        incident:
          detail === undefined
            ? undefined
            : { ...detail, deviceNames: detail.devices.map((d) => d.name) },
      };
    }));
  } catch {
    err('The hub database stopped answering while the incident was read. Try again.');
    return DIAGNOSE_EXIT.noDatabase;
  }
  if (location === undefined) {
    err(`There is no location "${deps.locationSlug}" (LOCATION_ID) in the hub database.`);
    return DIAGNOSE_EXIT.noLocation;
  }
  if (incident === undefined) {
    err('There is no incident with that id at this shop. Copy the id from the Support tab.');
    return DIAGNOSE_EXIT.unknownIncident;
  }

  const window = evidenceWindow(
    Date.parse(incident.firstAt),
    Date.parse(incident.lastAt),
    args.minutes,
  );
  const notes: string[] = [];
  let health: unknown;
  try {
    health = await deps.health();
  } catch {
    health = undefined;
  }
  if (health === undefined) notes.push('hub health: no answer (the hub may be stopped); left out');
  const state = await readMonitorState(deps.fs, deps.paths.monitorState, budgets.stateMaxBytes);
  if (state.note !== undefined) notes.push(state.note);
  const alerts = await readAlerts(deps.fs, deps.paths.alertsLog, budgets.alertsReadBytes);
  if (alerts.missing) notes.push('alerts.jsonl: not found');
  if (alerts.tailOnly) notes.push('alerts.jsonl: only its last part was read (byte budget)');
  if (alerts.unreadable > 0)
    notes.push(`alerts.jsonl: ${String(alerts.unreadable)} unreadable line(s) left out`);
  const releases = await readReleases(deps.fs, deps.paths.releasesLog, budgets.releasesReadBytes);
  if (releases.missing) notes.push('releases.log: not found');
  if (releases.tailOnly) notes.push('releases.log: only its last part was read (byte budget)');
  const budget = { readBytes: budgets.logReadBytes, keepBytes: budgets.logKeepBytes };
  const logs: EvidenceLogInput[] = [];
  for (const source of ['hub', 'printing'] as const) {
    const reading = await readLogWindow(deps.fs, deps.paths.logsDir, source, window, budget);
    notes.push(...logNotes(reading));
    logs.push({ source, lines: reading.lines });
  }

  const healthVersion = isRecord(health) ? health['version'] : undefined;
  const hubVersion =
    typeof healthVersion === 'string' && healthVersion.trim() !== ''
      ? healthVersion
      : (deps.fallbackVersion() ?? 'unknown');

  let bundle: ReturnType<typeof buildEvidenceBundle>;
  try {
    bundle = buildEvidenceBundle(
      {
        incident,
        now: deps.now.toISOString(),
        hubVersion,
        ...(health === undefined ? {} : { health }),
        ...(state.state === undefined ? {} : { monitorState: state.state }),
        ...(alerts.missing ? {} : { alerts: alerts.items }),
        ...(releases.missing ? {} : { releases: releases.items }),
        logs,
      },
      {
        clean: redactTechnicalText,
        hasPersonalData: deps.hasPersonalData ?? realHasPersonalData,
        windowMinutes: args.minutes,
        localTimeZone: location.timeZone,
      },
    );
  } catch (error) {
    if (error instanceof EvidenceBundleRefused) {
      for (const line of refusalWords(error)) err(line);
      return DIAGNOSE_EXIT.refused;
    }
    throw error;
  }

  // Only a bundle that passed the guard reaches this point.
  const folder = args.out ?? join(deps.paths.logsDir, 'support');
  const path = outputPath(folder, incident.id);
  try {
    deps.fs.writeAtomic(path, `${bundle.text}\n`);
  } catch (error) {
    const code = isRecord(error) && typeof error['code'] === 'string' ? ` (${error['code']})` : '';
    err(`The evidence bundle could not be written to ${folder}${code}.`);
    return DIAGNOSE_EXIT.writeFailed;
  }
  if (args.print) out(bundle.text);
  for (const note of notes) out(`note: ${note}`);
  out(summarizeBundle(bundle));
  out(`written: ${path}`);
  return DIAGNOSE_EXIT.ok;
}
