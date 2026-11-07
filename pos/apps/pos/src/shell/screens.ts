import type { OrderSnapshot } from '../api';

/**
 * The POS shell is a small state machine, not a router (BLUEPRINT §13.1 #2:
 * one screen for the order; nothing here needs a URL). Screens move forward
 * pairing → login → orderType → order; every 401, the idle timer and Sign out
 * drop back to login; Discard drops back to orderType.
 */
export type Screen =
  /** A staff token survived a reload; asking the hub whether it is still alive. */
  | { kind: 'checking' }
  | { kind: 'pairing' }
  | { kind: 'login'; notice?: string }
  | { kind: 'orderType' }
  | { kind: 'order'; order: OrderSnapshot };

/** Centre slot of the status header. */
export function screenTitle(screen: Screen): string {
  switch (screen.kind) {
    case 'checking':
      return 'Checking session…';
    case 'pairing':
      return 'Pair this terminal';
    case 'login':
      return 'Sign in';
    case 'orderType':
      return 'New order';
    case 'order':
      return `Order #${screen.order.displayNumber ?? '—'} · ${screen.order.fulfillmentStatus.toLowerCase().replaceAll('_', ' ')}`;
  }
}
