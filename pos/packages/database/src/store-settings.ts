import { createHash } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import {
  AutoDispatchSettingsSchema,
  CUSTOMER_MESSAGES_SETTINGS_KEY,
  CustomerMessageSettingsSchema,
  DEFAULT_CUSTOMER_MESSAGE_SETTINGS,
  DEFAULT_REPORT_DAYPARTS,
  DEFAULT_REPORT_TARGETS,
  LateDeliveryMinutesSchema,
  REPORT_DAYPARTS_SETTING,
  REPORT_TARGETS_SETTING,
  ReportDaypartsSettingsSchema,
  ReportTargetsSettingsSchema,
  DEFAULT_STAFFING_SETTINGS,
  RouteSuggestionSettingsSchema,
  STAFFING_SETTINGS_KEY,
  StaffingSettingsSchema,
  type AutoDispatchSetting,
  type AutoDispatchSettings,
  type CustomerMessageSettings,
  type OrderTextsSetting,
  type ReportDaypartsSettings,
  type ReportTargetsSetting,
  type RouteSuggestionSettings,
  type RouteSuggestionsSetting,
  type StaffingSetting,
  type StaffingSettings,
} from '@cassidys/contracts';
import type { Db } from './db';
import { daypartStarts } from './reports/summary';
import { laborTargetBps } from './reports/labor-detail';

/** The key in `locations.settings` that holds the route suggestion setting (M5-T13). */
export const ROUTE_SUGGESTIONS_KEY = 'routeSuggestions';

/** The key in `locations.settings` that holds the automatic assignment setting. */
export const AUTO_DISPATCH_KEY = 'autoDispatch';

/** Who changed a setting, for the audit log. */
export interface StoreSettingsActor {
  auditId: string;
  employeeId: string;
  deviceId: string | null;
  requestId: string | null;
}

/**
 * A section's revision: a fingerprint of what is stored under its key, as stored (nothing
 * stored and null are the same "never saved"). Worked out from the stored value rather than
 * kept as a counter beside it, so it needs no new key, no migration and no writer's help:
 * any change to the key, by any route or by hand, changes it. Two saves that happen to put
 * back exactly what was loaded leave it as it was, and then nothing unseen would be lost.
 */
export function settingRevision(settings: Record<string, unknown>, key: string): string {
  return createHash('sha256')
    .update(canonical(settings[key] ?? null))
    .digest('hex')
    .slice(0, 20);
}

/** The keys inside `locations.settings` of each admin section, for its revision. */
export const STORE_SETTING_KEYS = {
  routeSuggestions: ROUTE_SUGGESTIONS_KEY,
  autoDispatch: AUTO_DISPATCH_KEY,
  staffing: STAFFING_SETTINGS_KEY,
  orderTexts: CUSTOMER_MESSAGES_SETTINGS_KEY,
  // RPT-O: its own route; its revision covers this key and `reportDayparts` together.
  reportTargets: REPORT_TARGETS_SETTING,
} as const;
export type StoreSettingSection = keyof typeof STORE_SETTING_KEYS;

/** The route suggestion section, read the way the dispatch board reads it. */
function routeSuggestionsFrom(settings: Record<string, unknown>): RouteSuggestionsSetting {
  const stored = settings[ROUTE_SUGGESTIONS_KEY];
  const revision = settingRevision(settings, ROUTE_SUGGESTIONS_KEY);
  if (stored === undefined)
    return { source: 'DEFAULT', revision, value: RouteSuggestionSettingsSchema.parse({}) };
  const parsed = RouteSuggestionSettingsSchema.safeParse(stored);
  // The dispatch board reads the same key the same way, so an unreadable value shows there
  // as "not configured"; the screen offers the defaults and a save repairs it.
  return parsed.success
    ? { source: 'SAVED', revision, value: parsed.data }
    : { source: 'UNREADABLE', revision, value: RouteSuggestionSettingsSchema.parse({}) };
}

/**
 * The automatic assignment section, read the way the planner reads it: nothing stored is the
 * defaults (on), an unreadable value stops the planner until it is saved again.
 */
function autoDispatchFrom(settings: Record<string, unknown>): AutoDispatchSetting {
  const stored = settings[AUTO_DISPATCH_KEY];
  const revision = settingRevision(settings, AUTO_DISPATCH_KEY);
  if (stored === undefined || stored === null)
    return { source: 'DEFAULT', revision, value: AutoDispatchSettingsSchema.parse({}) };
  const parsed = AutoDispatchSettingsSchema.safeParse(stored);
  return parsed.success
    ? { source: 'SAVED', revision, value: parsed.data }
    : { source: 'UNREADABLE', revision, value: AutoDispatchSettingsSchema.parse({}) };
}

/**
 * The staffing section, read the way the Schedule tab reads it (`staffingSettingsFrom`):
 * nothing (or null) stored is the defaults, a partly filled object is completed with the
 * defaults, anything else the Schedule tab cannot read falls back to the defaults there.
 */
function staffingFrom(settings: Record<string, unknown>): StaffingSetting {
  const stored = settings[STAFFING_SETTINGS_KEY];
  const revision = settingRevision(settings, STAFFING_SETTINGS_KEY);
  if (stored === undefined || stored === null)
    return { source: 'DEFAULT', revision, value: { ...DEFAULT_STAFFING_SETTINGS } };
  const parsed = StaffingSettingsSchema.safeParse(stored);
  return parsed.success
    ? { source: 'SAVED', revision, value: parsed.data }
    : { source: 'UNREADABLE', revision, value: { ...DEFAULT_STAFFING_SETTINGS } };
}

/**
 * The order texts switch, read the way the online intake reads it
 * (`readCustomerMessageSettings`): nothing (or null) stored is off, and anything that does
 * not pass the check is off too.
 */
function orderTextsFrom(settings: Record<string, unknown>): StoredStoreSettings['orderTexts'] {
  const stored = settings[CUSTOMER_MESSAGES_SETTINGS_KEY];
  const revision = settingRevision(settings, CUSTOMER_MESSAGES_SETTINGS_KEY);
  if (stored === undefined || stored === null)
    return { source: 'DEFAULT', revision, value: { ...DEFAULT_CUSTOMER_MESSAGE_SETTINGS } };
  const parsed = CustomerMessageSettingsSchema.safeParse(stored);
  return parsed.success
    ? { source: 'SAVED', revision, value: parsed.data }
    : { source: 'UNREADABLE', revision, value: { ...DEFAULT_CUSTOMER_MESSAGE_SETTINGS } };
}

/**
 * Every section as stored. The order texts section leaves out what only the hub process
 * knows (its provider) and what depends on who asks (`canSwitchOn`); the route adds them.
 */
export interface StoredStoreSettings {
  routeSuggestions: RouteSuggestionsSetting;
  autoDispatch: AutoDispatchSetting;
  staffing: StaffingSetting;
  orderTexts: Pick<OrderTextsSetting, 'source' | 'revision' | 'value'>;
}

/**
 * Every section as the admin shows it, read from a location's `settings` object. The hub
 * leaves out the sections the person asking has no right to.
 */
export function storeSettingsFrom(settings: Record<string, unknown>): StoredStoreSettings {
  return {
    routeSuggestions: routeSuggestionsFrom(settings),
    autoDispatch: autoDispatchFrom(settings),
    staffing: staffingFrom(settings),
    orderTexts: orderTextsFrom(settings),
  };
}

/**
 * Refused: someone without the owner's right tried to switch order texts on. Thrown under
 * the row lock, so the check and the write see the same stored value.
 */
export class OrderTextsOwnerOnlyError extends Error {
  override readonly name = 'OrderTextsOwnerOnlyError';
  constructor() {
    super('Only the owner can switch order texts on');
  }
}

/**
 * Refused: the save was made from a section loaded at another revision (someone else saved
 * it since). Thrown under the row lock, before anything is written.
 */
export class SettingsChangedError extends Error {
  override readonly name = 'SettingsChangedError';
  constructor(
    readonly section: StoreSettingSection,
    readonly actualRevision: string,
  ) {
    super('These settings were changed by someone else after they were loaded');
  }
}

/** What a save may also carry: the revision of the section the screen loaded. */
export interface StoreSettingsSaveOptions {
  /** Left out: an older screen; saved without the check (the route logs it). */
  expectedRevision?: string | undefined;
}

/**
 * Shop settings managers change from the admin. Each save rewrites one key inside
 * `locations.settings` with a jsonb merge (`settings || {key: value}`), under a row lock
 * taken in the same transaction as the audit entry: two saves of different keys, at the
 * same moment, both survive, and no other key is ever rewritten.
 */
export class StoreSettingsStore {
  constructor(private readonly db: Db) {}

  async read(locationId: string): Promise<StoredStoreSettings> {
    const row = await this.db
      .selectFrom('locations')
      .select('settings')
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    return storeSettingsFrom(row.settings);
  }

  /** Replace the route suggestion setting; the change and who made it go on the audit log. */
  async saveRouteSuggestions(
    locationId: string,
    next: RouteSuggestionSettings,
    actor: StoreSettingsActor,
    now: Date,
    options: StoreSettingsSaveOptions = {},
  ): Promise<StoredStoreSettings> {
    const value = RouteSuggestionSettingsSchema.parse(next);
    return this.replaceKey(
      locationId,
      ROUTE_SUGGESTIONS_KEY,
      value,
      'ROUTE_SUGGESTION_SETTINGS_CHANGED',
      actor,
      now,
      {
        settings: sql`settings || ${JSON.stringify({ [ROUTE_SUGGESTIONS_KEY]: value })}::jsonb`,
      },
      undefined,
      { section: 'routeSuggestions', expectedRevision: options.expectedRevision },
    );
  }

  /** Replace the automatic assignment setting; audited like route suggestions. */
  async saveAutoDispatch(
    locationId: string,
    next: AutoDispatchSettings,
    actor: StoreSettingsActor,
    now: Date,
    options: StoreSettingsSaveOptions = {},
  ): Promise<StoredStoreSettings> {
    const value = AutoDispatchSettingsSchema.parse(next);
    return this.replaceKey(
      locationId,
      AUTO_DISPATCH_KEY,
      value,
      'AUTO_DISPATCH_SETTINGS_CHANGED',
      actor,
      now,
      {
        settings: sql`settings || ${JSON.stringify({ [AUTO_DISPATCH_KEY]: value })}::jsonb`,
      },
      undefined,
      { section: 'autoDispatch', expectedRevision: options.expectedRevision },
    );
  }

  /** Replace the staffing suggestion setting (M9-T11); audited like route suggestions. */
  async saveStaffing(
    locationId: string,
    next: StaffingSettings,
    actor: StoreSettingsActor,
    now: Date,
    options: StoreSettingsSaveOptions = {},
  ): Promise<StoredStoreSettings> {
    const value = StaffingSettingsSchema.parse(next);
    return this.replaceKey(
      locationId,
      STAFFING_SETTINGS_KEY,
      value,
      'STAFFING_SETTINGS_CHANGED',
      actor,
      now,
      {
        settings: sql`settings || ${JSON.stringify({ [STAFFING_SETTINGS_KEY]: value })}::jsonb`,
      },
      undefined,
      { section: 'staffing', expectedRevision: options.expectedRevision },
    );
  }

  /**
   * Switch order texts on or off (`customerMessages`, read by the online intake on its next
   * pass); audited like the others. `mayEnable`: the person holds the owner's right. Without
   * it, switching on is refused (`OrderTextsOwnerOnlyError`) unless texts are already on,
   * which changes nothing; switching off is always allowed.
   */
  async saveOrderTexts(
    locationId: string,
    next: CustomerMessageSettings,
    actor: StoreSettingsActor,
    now: Date,
    options: { mayEnable: boolean } & StoreSettingsSaveOptions,
  ): Promise<StoredStoreSettings> {
    const value = CustomerMessageSettingsSchema.parse(next);
    return this.replaceKey(
      locationId,
      CUSTOMER_MESSAGES_SETTINGS_KEY,
      value,
      'ORDER_TEXTS_SETTINGS_CHANGED',
      actor,
      now,
      {
        settings: sql`settings || ${JSON.stringify({ [CUSTOMER_MESSAGES_SETTINGS_KEY]: value })}::jsonb`,
      },
      (stored) => {
        if (!value.enabled || options.mayEnable) return;
        const current = CustomerMessageSettingsSchema.safeParse(
          stored[CUSTOMER_MESSAGES_SETTINGS_KEY],
        );
        if (!(current.success && current.data.enabled)) throw new OrderTextsOwnerOnlyError();
      },
      { section: 'orderTexts', expectedRevision: options.expectedRevision },
    );
  }

  /**
   * RPT-O: the report targets section (`reportTargets` and `reportDayparts`), as the reports
   * read it. The person's right to change the labor target is the route's to add.
   */
  async readReportTargets(locationId: string): Promise<StoredReportTargets> {
    const row = await this.db
      .selectFrom('locations')
      .select(['settings', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    return reportTargetsFrom(row.settings, row.business_day_cutoff);
  }

  /**
   * RPT-O: save the report targets and the daypart starts together, under the row lock and
   * with one audit entry (before and after of both keys). Refused, before anything is written:
   * a stale revision (`SettingsChangedError`), a labor target changed without the owner's
   * right (`LaborTargetOwnerOnlyError`), daypart starts that do not follow one another from
   * the cutoff (`ReportDaypartsOrderError`, the rule the summary reads them with). Saving
   * what is already saved changes nothing and is not logged again.
   */
  async saveReportTargets(
    locationId: string,
    next: StoredReportTargets['value'],
    actor: StoreSettingsActor,
    now: Date,
    options: { mayChangeLaborTarget: boolean } & StoreSettingsSaveOptions,
  ): Promise<StoredReportTargets> {
    const targets = ReportTargetsSettingsSchema.parse({
      laborTargetBps: next.laborTargetBps,
      lateDeliveryMinutes: next.lateDeliveryMinutes,
    });
    const dayparts = ReportDaypartsSettingsSchema.parse(next.dayparts);
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('locations')
        .select(['settings', 'business_day_cutoff'])
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const current = reportTargetsFrom(row.settings, row.business_day_cutoff);
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision)
        throw new SettingsChangedError('reportTargets', current.revision);
      if (!options.mayChangeLaborTarget && targets.laborTargetBps !== current.value.laborTargetBps)
        throw new LaborTargetOwnerOnlyError();
      if (!daypartsFollow(dayparts, row.business_day_cutoff)) throw new ReportDaypartsOrderError();
      const before = {
        [REPORT_TARGETS_SETTING]: row.settings[REPORT_TARGETS_SETTING] ?? null,
        [REPORT_DAYPARTS_SETTING]: row.settings[REPORT_DAYPARTS_SETTING] ?? null,
      };
      const after = { [REPORT_TARGETS_SETTING]: targets, [REPORT_DAYPARTS_SETTING]: dayparts };
      if (canonical(before) === canonical(after)) return current;
      const updated = await trx
        .updateTable('locations')
        // Only these two keys: every other key stays exactly as it was.
        .set({ settings: sql`settings || ${JSON.stringify(after)}::jsonb`, updated_at: now })
        .where('id', '=', locationId)
        .returning(['settings', 'business_day_cutoff'])
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('audit_logs')
        .values({
          id: actor.auditId,
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'REPORT_TARGETS_SETTINGS_CHANGED',
          target_type: 'location',
          target_id: locationId,
          reason: null,
          details: JSON.stringify({ before, after }),
          request_id: actor.requestId,
        })
        .execute();
      return reportTargetsFrom(updated.settings, updated.business_day_cutoff);
    });
  }

  /**
   * Write one key (the merge in `set`, which touches only `key`) under the row lock, and
   * put the change on the audit log with before and after. Saving what is already saved
   * changes nothing and is not logged again.
   */
  private async replaceKey(
    locationId: string,
    key: string,
    value: unknown,
    action: string,
    actor: StoreSettingsActor,
    now: Date,
    // A string too, so a plain JSON value type-checks (the G2 mutation in wave2.json swaps
    // the merge for one and must still compile, so its test can catch it).
    set: { settings: RawBuilder<string> | string },
    // Checks that must see the locked row (who may make this change); throws to refuse.
    check: ((stored: Record<string, unknown>) => void) | undefined,
    // The section's revision the screen loaded; compared with the locked row, so a save
    // made in between (which waits on the same lock) is always seen.
    revision: { section: StoreSettingSection; expectedRevision: string | undefined },
  ): Promise<StoredStoreSettings> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      if (revision.expectedRevision !== undefined) {
        const actual = settingRevision(row.settings, key);
        if (actual !== revision.expectedRevision)
          throw new SettingsChangedError(revision.section, actual);
      }
      check?.(row.settings);
      const before: unknown = row.settings[key] ?? null;
      if (before !== null && canonical(before) === canonical(value))
        return storeSettingsFrom(row.settings);
      const updated = await trx
        .updateTable('locations')
        .set({ settings: set.settings, updated_at: now })
        .where('id', '=', locationId)
        .returning('settings')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('audit_logs')
        .values({
          id: actor.auditId,
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action,
          target_type: 'location',
          target_id: locationId,
          reason: null,
          // Before is what was stored, as stored (null: never saved), so an unreadable value
          // that a save replaced can still be looked at.
          details: JSON.stringify({ before, after: value }),
          request_id: actor.requestId,
        })
        .execute();
      return storeSettingsFrom(updated.settings);
    });
  }
}

/** JSON with object keys sorted, to compare two values whatever order their keys are in. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

// ---- RPT-O (2026-11-29): report targets ---------------------------------------------------

/** The report targets section as stored; the route adds who may change the labor target. */
export type StoredReportTargets = Omit<ReportTargetsSetting, 'canChangeLaborTarget'>;

/** Refused: the labor target changed by someone without the owner's pay right (Q-45). */
export class LaborTargetOwnerOnlyError extends Error {
  override readonly name = 'LaborTargetOwnerOnlyError';
  constructor() {
    super('Only the owner can change the labor target');
  }
}

/** Refused: daypart starts that do not follow one another from the business-day cutoff. */
export class ReportDaypartsOrderError extends Error {
  override readonly name = 'ReportDaypartsOrderError';
  constructor() {
    super('The parts of the day must start one after another from the start of the business day');
  }
}

/**
 * `settings.reportTargets.lateDeliveryMinutes` when it is a whole 10–180, else 45 (Q-130).
 * Read field by field, as `laborTargetBps` reads the labor target.
 */
export function lateDeliveryMinutes(settings: unknown): number {
  const targets =
    typeof settings === 'object' && settings !== null
      ? (settings as Record<string, unknown>)[REPORT_TARGETS_SETTING]
      : undefined;
  const value =
    typeof targets === 'object' && targets !== null
      ? (targets as Record<string, unknown>)['lateDeliveryMinutes']
      : undefined;
  const parsed = LateDeliveryMinutesSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_REPORT_TARGETS.lateDeliveryMinutes;
}

/** "HH:MM" (or "HH:MM:SS") as minutes of the day. */
function minutesOf(time: string): number {
  const [h, m] = time.slice(0, 5).split(':');
  return Number(h) * 60 + Number(m);
}

/** Whether the summary would use these starts (its rule), rather than fall back to the defaults. */
function daypartsFollow(dayparts: ReportDaypartsSettings, cutoff: string): boolean {
  const parts = daypartStarts(dayparts, minutesOf(cutoff));
  const wanted = [dayparts.lunch, dayparts.afternoon, dayparts.dinner, dayparts.late];
  return wanted.every((t, i) => parts[i + 1]?.start === minutesOf(t));
}

/** Minutes of the day as "HH:MM". */
function clockOf(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * The report targets section from a location's settings, as the reports read it: each target
 * field on its own (`laborTargetBps`, `lateDeliveryMinutes`: a missing or bad field is its
 * default), and the dayparts as the summary reads them (`daypartStarts`: starts that do not
 * follow one another from the cutoff are the defaults). SAVED when something is stored and
 * all of it passed; UNREADABLE when anything stored under either key did not; DEFAULT when
 * neither key is stored. The revision covers both keys.
 */
export function reportTargetsFrom(
  settings: Record<string, unknown>,
  cutoff: string,
): StoredReportTargets {
  const storedTargets = settings[REPORT_TARGETS_SETTING];
  const storedDayparts = settings[REPORT_DAYPARTS_SETTING];
  const revision = settingRevision(
    {
      section: {
        [REPORT_TARGETS_SETTING]: storedTargets ?? null,
        [REPORT_DAYPARTS_SETTING]: storedDayparts ?? null,
      },
    },
    'section',
  );
  const has = (v: unknown) => v !== undefined && v !== null;
  const targetsOk =
    !has(storedTargets) || ReportTargetsSettingsSchema.partial().safeParse(storedTargets).success;
  const parsedDayparts = ReportDaypartsSettingsSchema.safeParse(storedDayparts);
  const daypartsOk =
    !has(storedDayparts) || (parsedDayparts.success && daypartsFollow(parsedDayparts.data, cutoff));
  const parts = daypartStarts(storedDayparts, minutesOf(cutoff));
  const start = (i: number) => clockOf(parts[i]?.start ?? 0);
  const dayparts: ReportDaypartsSettings = has(storedDayparts)
    ? { lunch: start(1), afternoon: start(2), dinner: start(3), late: start(4) }
    : { ...DEFAULT_REPORT_DAYPARTS };
  return {
    source:
      !has(storedTargets) && !has(storedDayparts)
        ? 'DEFAULT'
        : targetsOk && daypartsOk
          ? 'SAVED'
          : 'UNREADABLE',
    revision,
    value: {
      laborTargetBps: laborTargetBps(settings),
      lateDeliveryMinutes: lateDeliveryMinutes(settings),
      dayparts,
    },
  };
}
