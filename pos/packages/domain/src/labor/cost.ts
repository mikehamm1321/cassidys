import { divideRounded } from '../money/rounding';
import type { DayLabor } from './rules';

/**
 * M9-T09: what labor cost, for the labor % report. Rates are history: each has the business
 * date it takes effect from, and the newest entry wins for the same date (a correction).
 * Pay for a workday is regular hours at the rate, overtime at 1.5× and double time at 2×
 * (California, Q-25), rounded half up to the cent per person per day. Not included: meal
 * or rest premiums, tips, payroll taxes and benefits; the report says so.
 */

export interface PayRate {
  effectiveFrom: string;
  hourlyCents: number;
  /** When it was entered (ISO), to order corrections for the same date. */
  createdAt: string;
}

/** The rate in effect on a workday, or undefined when none had started yet. */
export function rateOn(rates: readonly PayRate[], workday: string): number | undefined {
  let best: PayRate | undefined;
  for (const r of rates) {
    if (r.effectiveFrom > workday) continue;
    if (
      best === undefined ||
      r.effectiveFrom > best.effectiveFrom ||
      (r.effectiveFrom === best.effectiveFrom && r.createdAt > best.createdAt)
    )
      best = r;
  }
  return best?.hourlyCents;
}

/** One workday's pay: (regular + 1.5 × overtime + 2 × double time) minutes × rate / 60. */
export function dayPayCents(
  day: Pick<DayLabor, 'regularMinutes' | 'overtimeMinutes' | 'doubleTimeMinutes'>,
  hourlyCents: number,
): number {
  // In half-minutes at the regular rate, so 1.5× stays an integer: rate × units / 120.
  const units = 2 * day.regularMinutes + 3 * day.overtimeMinutes + 4 * day.doubleTimeMinutes;
  return Number(divideRounded(BigInt(hourlyCents) * BigInt(units), 120n, 'HALF_UP'));
}

export interface LaborPerson {
  name: string;
  days: readonly DayLabor[];
  rates: readonly PayRate[];
}

export interface LaborDayCost {
  workday: string;
  workedMinutes: number;
  payCents: number;
  /** Worked minutes with no pay rate in effect: not in payCents. */
  unpricedMinutes: number;
  /** Who worked that day without a pay rate. */
  missingRates: string[];
}

/** Labor cost on each of `dates` (worked or not); other workdays are left out. */
export function laborByDay(
  people: readonly LaborPerson[],
  dates: readonly string[],
): LaborDayCost[] {
  const out = new Map<string, LaborDayCost>(
    dates.map((d) => [
      d,
      { workday: d, workedMinutes: 0, payCents: 0, unpricedMinutes: 0, missingRates: [] },
    ]),
  );
  for (const person of people) {
    for (const day of person.days) {
      const row = out.get(day.workday);
      if (row === undefined || day.workedMinutes === 0) continue;
      row.workedMinutes += day.workedMinutes;
      const rate = rateOn(person.rates, day.workday);
      if (rate === undefined) {
        row.unpricedMinutes += day.workedMinutes;
        row.missingRates.push(person.name);
      } else {
        row.payCents += dayPayCents(day, rate);
      }
    }
  }
  for (const row of out.values()) row.missingRates.sort((a, b) => a.localeCompare(b));
  return [...out.values()];
}
