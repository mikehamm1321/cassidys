/**
 * Backlog 3: the POS opened (from the terminal's saved copy) while the hub cannot be reached.
 * Nobody can sign in without the hub, so the terminal can only say what it holds. The sign-in
 * stays under it: the moment the hub answers, the PIN works again (a Hub light that is wrong
 * for a few seconds must never lock staff out).
 */

/** "2 orders are waiting on this terminal." */
export function waitingOrdersText(orders: number): string {
  if (orders === 0) return 'No orders are waiting on this terminal.';
  return orders === 1
    ? '1 order is waiting on this terminal.'
    : `${String(orders)} orders are waiting on this terminal.`;
}

export interface HubDownStartProps {
  /** Orders with changes queued on this terminal; undefined while its storage is opening. */
  waitingOrders: number | undefined;
}

export function HubDownStart({ waitingOrders }: HubDownStartProps) {
  return (
    <div className="pos-hub-down-start" role="alert">
      <p className="pos-banner pos-banner-error">
        The hub cannot be reached. Orders already taken on this terminal are safe and will be sent
        when it is back.
      </p>
      {waitingOrders !== undefined && <p>{waitingOrdersText(waitingOrders)}</p>}
      <p>Sign in when the Hub light turns green.</p>
    </div>
  );
}
