import { sql } from 'kysely';
import {
  RouteSuggestionSettingsSchema,
  type RouteSuggestionSettings,
  type StoreSettings,
} from '@cassidys/contracts';
import type { Db } from './db';

/** The key in `locations.settings` that holds the route suggestion setting (M5-T13). */
export const ROUTE_SUGGESTIONS_KEY = 'routeSuggestions';

/** Who changed a setting, for the audit log. */
export interface StoreSettingsActor {
  auditId: string;
  employeeId: string;
  deviceId: string | null;
  requestId: string | null;
}

/** The settings as the admin shows them, read from a location's `settings` object. */
export function storeSettingsFrom(settings: Record<string, unknown>): StoreSettings {
  const stored = settings[ROUTE_SUGGESTIONS_KEY];
  if (stored === undefined)
    return {
      routeSuggestions: { source: 'DEFAULT', value: RouteSuggestionSettingsSchema.parse({}) },
    };
  const parsed = RouteSuggestionSettingsSchema.safeParse(stored);
  // The dispatch board reads the same key the same way, so an unreadable value shows there
  // as "not configured"; the screen offers the defaults and a save repairs it.
  return parsed.success
    ? { routeSuggestions: { source: 'SAVED', value: parsed.data } }
    : {
        routeSuggestions: { source: 'UNREADABLE', value: RouteSuggestionSettingsSchema.parse({}) },
      };
}

/**
 * Shop settings managers change from the admin. Each save rewrites one key inside
 * `locations.settings` with a jsonb merge (`settings || {key: value}`), under a row lock
 * taken in the same transaction as the audit entry: two saves of different keys, at the
 * same moment, both survive, and no other key is ever rewritten.
 */
export class StoreSettingsStore {
  constructor(private readonly db: Db) {}

  async read(locationId: string): Promise<StoreSettings> {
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
  ): Promise<StoreSettings> {
    const value = RouteSuggestionSettingsSchema.parse(next);
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', locationId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const before: unknown = row.settings[ROUTE_SUGGESTIONS_KEY] ?? null;
      // Saving what is already saved changes nothing and is not logged again.
      if (before !== null && canonical(before) === canonical(value))
        return storeSettingsFrom(row.settings);
      const updated = await trx
        .updateTable('locations')
        .set({
          settings: sql`settings || ${JSON.stringify({ [ROUTE_SUGGESTIONS_KEY]: value })}::jsonb`,
          updated_at: now,
        })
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
          action: 'ROUTE_SUGGESTION_SETTINGS_CHANGED',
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
