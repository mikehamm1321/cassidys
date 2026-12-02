import type { LocalOrder } from '../outbox/types';
import type { StatusFilter } from '../board/OrdersBoard';
import { snapshotOrderLabel } from '../board/orderName';

/**
 * The POS shell is a small state machine, not a router (BLUEPRINT §13.1 #2:
 * one screen for the order; nothing here needs a URL). Screens move forward
 * pairing → login → home (the main menu, Q-67) → order; every 401, the idle timer and
 * Sign out drop back to login; Discard drops back to home.
 */
export type Screen =
  /** A staff token survived a reload; asking the hub whether it is still alive. */
  | { kind: 'checking' }
  | { kind: 'pairing'; linkCode?: string | undefined }
  | { kind: 'login'; notice?: string }
  | { kind: 'home' }
  | { kind: 'board'; filter?: StatusFilter }
  | { kind: 'printing' }
  | { kind: 'cards' }
  | { kind: 'drivers' }
  | { kind: 'dispatch' }
  /** The signed-in person's own published shifts; Back returns to where it was opened. */
  | { kind: 'myShifts' }
  /** `pay`: opened from the board's Pay button, so the pay sheet opens with it (D-6). */
  | { kind: 'order'; order: LocalOrder; pay?: true };

/** Where leaving an order goes back to. */
export type ReturnScreen = Extract<Screen, { kind: 'home' } | { kind: 'board' }>;

/** Centre slot of the status header. */
export function screenTitle(screen: Screen): string {
  switch (screen.kind) {
    case 'checking':
      return 'Checking session…';
    case 'pairing':
      return 'Pair this terminal';
    case 'login':
      return 'Sign in';
    case 'home':
      return 'Main menu';
    case 'board':
      // The page's own heading says "Open orders"; the header has little room beside the lights.
      return 'Orders';
    case 'printing':
      return 'Print manager';
    case 'cards':
      return 'Card payments';
    case 'drivers':
      return 'Driver shifts';
    case 'dispatch':
      return 'Dispatch';
    case 'myShifts':
      return 'My shifts';
    case 'order': {
      const { snapshot, queued } = screen.order;
      const waiting = queued > 0 ? ' · waiting for hub' : '';
      // A draft the hub has not numbered: no filler, just "New order". A sent order for a
      // later day has no number until its day (Q-79): its day, time and customer instead.
      if (snapshot === undefined || (snapshot.displayNumber === null && !snapshot.submittedAt))
        return `New order${waiting}`;
      const status = snapshot.fulfillmentStatus.toLowerCase().replaceAll('_', ' ');
      return `Order ${snapshotOrderLabel(snapshot)} · ${status}${waiting}`;
    }
  }
}
