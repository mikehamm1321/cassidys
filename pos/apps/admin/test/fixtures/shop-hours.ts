import type { MenuDocument } from '@cassidys/contracts';
import { smallMenu } from './menu';

/**
 * The small test menu with the owner's hours of 2026-11-23 ("11 am-10 pm Sunday-Thurs, then
 * 11-11 Fri-Sat") and his last-order times of 2026-11-14, as the shop's menu has them.
 */
export function shopHoursMenu(): MenuDocument {
  const early = () => [{ open: '11:00', close: '22:00' }];
  const late = () => [{ open: '11:00', close: '23:00' }];
  const weekday = () => ({ allOrders: '21:50', delivery: '21:00' });
  const weekend = () => ({ allOrders: '22:50', delivery: '22:00' });
  return {
    ...smallMenu(),
    hours: {
      SUN: early(),
      MON: early(),
      TUE: early(),
      WED: early(),
      THU: early(),
      FRI: late(),
      SAT: late(),
    },
    lastOrder: {
      SUN: weekday(),
      MON: weekday(),
      TUE: weekday(),
      WED: weekday(),
      THU: weekday(),
      FRI: weekend(),
      SAT: weekend(),
    },
  };
}
