import type { OrderSnapshot } from '@cassidys/contracts';
import { orderLabel } from '@cassidys/domain';
import { shopTimeZone } from '../shell/shopTime';

/**
 * What staff call an order on a sheet, toast or title: "#57", or before an order taken ahead
 * has its number (Q-79) "Sat 6:00 PM · Dana". "—" only when nothing names it.
 */
export function snapshotOrderLabel(snapshot: OrderSnapshot | undefined, zone?: string): string {
  const number = snapshot?.displayNumber ?? null;
  if (number !== null) return `#${String(number)}`;
  return orderLabel(
    {
      displayNumber: null,
      scheduledAt: snapshot?.fulfillment.scheduledAt,
      customerName: snapshot?.customer?.name,
    },
    { timeZone: shopTimeZone(zone) },
  );
}
