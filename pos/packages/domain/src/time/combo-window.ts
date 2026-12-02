import { businessDate } from './business-date';

/**
 * The moment a combo's days and hours (a lunch special: Monday to Friday, 11:00 until
 * 16:00) are judged at, for every repricing of an order (wave 21). Pure: the instants are
 * passed in.
 *
 * (a) An order for later is judged at its scheduled time: Monday noon for Saturday dinner is
 *     refused; Monday 18:00 for Tuesday noon is accepted.
 * (b) Otherwise the time the order was started, but only while it is still the same shop
 *     business date (the location's cut-off, 04:00): a ticket begun at 3:58 and sent at 4:01
 *     keeps its special; the same order opened again the next evening does not.
 * (c) Otherwise now.
 */
export function comboWindowAt(input: {
  now: Date;
  /** When the order was started (its `createdAt`); absent for one the hub has not seen. */
  startedAt?: string | undefined;
  scheduledAt?: string | undefined;
  timeZone: string;
  cutoff?: string | undefined;
}): string {
  const { now, startedAt, scheduledAt, timeZone } = input;
  if (scheduledAt !== undefined) return scheduledAt;
  const cutoff = input.cutoff ?? '04:00';
  if (
    startedAt !== undefined &&
    businessDate(new Date(startedAt), timeZone, cutoff) === businessDate(now, timeZone, cutoff)
  )
    return startedAt;
  return now.toISOString();
}
