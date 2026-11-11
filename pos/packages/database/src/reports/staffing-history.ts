import { sql } from 'kysely';
import {
  DEFAULT_STAFFING_SETTINGS,
  STAFFING_SETTINGS_KEY,
  StaffingSettingsSchema,
  type StaffingSettings,
} from '@cassidys/contracts';
import {
  addDays,
  businessDate,
  type StaffingHistoryDay,
  type StaffingShift,
} from '@cassidys/domain';
import type { Db } from '../db';

/**
 * M9-T11: the past orders and planned shifts the staffing suggestions are made from. Read
 * only: nothing here writes, and no new table is used.
 *
 * Counted, as in the sales report: orders sent to the kitchen (their first OrderSubmitted
 * event, in the shop's time zone), by business date, not drafts and not voided or cancelled
 * (CANCELLED). A past business day is one before today's; today counts too once it is
 * closed. A day of the window with no counted order at all is taken as a day the shop was
 * closed (or not yet on this POS) and is left out, so it cannot pull the typical load down.
 */

/** The staffing settings in `locations.settings`; anything unreadable is the defaults. */
export function staffingSettingsFrom(settings: Record<string, unknown>): StaffingSettings {
  const raw: unknown = settings[STAFFING_SETTINGS_KEY];
  const parsed = StaffingSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : { ...DEFAULT_STAFFING_SETTINGS };
}

export interface WeekdayHistory {
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  /** The same weekdays looked at, newest first (`weeksOfHistory` of them). */
  looked: string[];
  /** Those of them that had counted orders, newest first. */
  days: StaffingHistoryDay[];
}

export interface StaffingHistory {
  timeZone: string;
  /** "HH:MM". */
  cutoff: string;
  /** Today's business date. */
  today: string;
  settings: StaffingSettings;
  /** Index 0 = Sunday … 6 = Saturday. */
  weekdays: WeekdayHistory[];
}

const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

export class StaffingHistoryStore {
  constructor(private readonly db: Db) {}

  /** For every weekday, orders per local hour on its last N past days (N from the settings). */
  async history(locationId: string, now: Date): Promise<StaffingHistory> {
    const location = await this.db
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff', 'settings'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const timeZone = location.timezone;
    const cutoff = location.business_day_cutoff.slice(0, 5);
    const settings = staffingSettingsFrom(location.settings);
    const today = businessDate(now, timeZone, cutoff);
    const todayClosed =
      (await this.db
        .selectFrom('business_days')
        .select('id')
        .where('location_id', '=', locationId)
        .where('business_date', '=', today)
        .executeTakeFirst()) !== undefined;
    const newest = todayClosed ? today : addDays(today, -1);

    const looked = Array.from({ length: 7 }, (_, weekday) => {
      const latest = addDays(newest, -((weekdayOf(newest) - weekday + 7) % 7));
      return Array.from({ length: settings.weeksOfHistory }, (_, k) => addDays(latest, -7 * k));
    });
    const from = addDays(newest, -7 * settings.weeksOfHistory + 1);

    const rows = (
      await sql<{ date: string; hour: number; orders: string }>`
        WITH counted AS (
          SELECT o.id, o.business_date
          FROM orders o
          WHERE o.location_id = ${locationId}
            AND o.business_date BETWEEN ${from}::date AND ${newest}::date
            AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
        ),
        sent AS (
          SELECT e.order_id, min(e.occurred_at) AS at
          FROM order_events e JOIN counted c ON c.id = e.order_id
          WHERE e.type = 'OrderSubmitted'
          GROUP BY e.order_id
        )
        SELECT to_char(c.business_date, 'YYYY-MM-DD') AS date,
               extract(hour FROM sent.at AT TIME ZONE ${timeZone})::int AS hour,
               count(*) AS orders
        FROM counted c JOIN sent ON sent.order_id = c.id
        GROUP BY 1, 2`.execute(this.db)
    ).rows;
    const byDate = new Map<string, number[]>();
    for (const r of rows) {
      const hours = byDate.get(r.date) ?? Array.from({ length: 24 }, () => 0);
      hours[r.hour] = Number(r.orders);
      byDate.set(r.date, hours);
    }

    return {
      timeZone,
      cutoff,
      today,
      settings,
      weekdays: looked.map((dates, weekday) => ({
        weekday,
        looked: dates,
        days: dates.flatMap((date) => {
          const ordersByHour = byDate.get(date);
          return ordersByHour === undefined ? [] : [{ date, ordersByHour }];
        }),
      })),
    };
  }

  /**
   * Planned shifts (draft and published, not deleted) starting from the day before `from`
   * to `to`: a closing shift the evening before reaches into the first morning. Only who and
   * when, to count people per hour.
   */
  async plannedShifts(locationId: string, from: string, to: string): Promise<StaffingShift[]> {
    const rows = await this.db
      .selectFrom('planned_shifts')
      .select(['employee_id', 'work_date', 'start_time', 'end_time'])
      .where('location_id', '=', locationId)
      .where('deleted_at', 'is', null)
      .where('work_date', '>=', addDays(from, -1))
      .where('work_date', '<=', to)
      .orderBy('work_date')
      .orderBy('start_time')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      employeeId: r.employee_id,
      date: r.work_date,
      start: r.start_time,
      end: r.end_time,
    }));
  }
}
