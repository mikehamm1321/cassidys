import type { DriverNeed } from '@cassidys/contracts';
import { ApiError } from '../api';

/**
 * Q-82 (owner, 2026-11-22): a driver leaves on a run only when clocked in and given a cash
 * bank. The words the dispatch screens use for what is missing, and how to tell the hub's
 * refusal apart. No manager override: each fix is one tap (Issue bank, Time clock).
 */
export const NEED_WORDS: Record<DriverNeed, string> = {
  CLOCK_IN: 'Not clocked in on the time clock',
  CASH_BANK: 'Needs cash bank',
};
export const needsText = (needs: readonly DriverNeed[]) =>
  needs.map((need) => NEED_WORDS[need]).join(' · ');
/** Where a driver clocks in: the Time clock button on the sign-in screen. */
export const CLOCK_IN_HINT = 'Clock in on the Time clock (sign-in screen), then try again.';

/** What the hub refused for, when it was a missing clock-in or bank. */
export function readinessRefusal(error: unknown): DriverNeed | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code === 'DRIVER_BANK_NOT_ISSUED') return 'CASH_BANK';
  if (error.code === 'DRIVER_NOT_CLOCKED_IN') return 'CLOCK_IN';
  return undefined;
}

/** The roster's facts as needs; an older hub that does not say counts as ready. */
export function rosterNeeds(driver: {
  clockedIn?: boolean | undefined;
  shift?: { bankIssued?: boolean | undefined } | null | undefined;
}): DriverNeed[] {
  const needs: DriverNeed[] = [];
  if (driver.clockedIn === false) needs.push('CLOCK_IN');
  if (driver.shift?.bankIssued === false) needs.push('CASH_BANK');
  return needs;
}
