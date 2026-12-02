import type {
  MenuDocument,
  OnlineOrderRequest,
  OnlineOrderResult,
  OnlineOrderStatus,
} from '@cassidys/contracts';

/** The menu the hub last published, with what the storefront needs to show and price it. */
export interface StoredMenu {
  versionId: string;
  /** The hub's own counter: a higher number is a newer menu. */
  version: number;
  publishedAt: string;
  storeName: string;
  phone: string | null;
  /** IANA zone of the shop: store hours and price rules are in its local time. */
  timeZone: string;
  document: MenuDocument;
}

/** The last word from the hub: is the shop taking online orders, and when it said so. */
export interface StoredHeartbeat {
  at: Date;
  accepting: boolean;
  /** The hub can take online delivery orders (it checks the address itself). */
  delivery: boolean;
  /** The hub can text a customer about their order (M8-T07b). */
  texts: boolean;
  /** M7-T13: the hub's word on AI phone orders, when it gives one (otherwise as `accepting`). */
  phoneOrders?: boolean;
}

/** One online order as the service keeps it. The customer data is the least one order needs. */
export interface StoredOrder {
  id: string;
  /** sha256 of the customer's idempotency key, and of the request it came with. */
  keyHash: string;
  bodyHash: string;
  receivedAt: Date;
  /**
   * When the hub claimed it. Kept after it closes: an EXPIRED order with a claim is one the
   * hub took and never answered (closed after `claimedStaleMs`), not one it never took.
   */
  claimedAt: Date | null;
  /** When it stopped being open (answered or expired): what retention counts from. */
  closedAt: Date | null;
  /**
   * Keyed hash (HMAC) of the customer's phone number, so "one waiting order per number" is
   * checked without searching or indexing the number itself. Null on orders from before it.
   */
  phoneHash: string | null;
  status: OnlineOrderStatus;
  menuVersionId: string;
  quotedTotalCents: number;
  request: OnlineOrderRequest;
  result: OnlineOrderResult | null;
}

/** At most `max` orders waiting per phone hash; "waiting" as in `waitingForPhone`. */
export interface PhoneLimit {
  max: number;
  cutoff: Date;
}

/** `createOrder` refused: the phone already has as many orders waiting as it may. */
export class PhoneLimitReached extends Error {
  constructor() {
    super('This phone already has an order waiting');
  }
}

/**
 * What the ordering service keeps (ADR-0015). Small on purpose: everything here can be
 * rebuilt from the hub, or is short-lived. A PostgreSQL store replaces the in-memory one
 * when the service is hosted (M8-T01b, Q-58); each method below is one statement there,
 * which is why expiry and claiming are single calls with their cutoff.
 */
export interface OrderingStore {
  menu(): Promise<StoredMenu | undefined>;
  /** Answers false, and keeps what it has, when a newer menu is already stored. */
  saveMenu(menu: StoredMenu): Promise<boolean>;
  heartbeat(): Promise<StoredHeartbeat | undefined>;
  saveHeartbeat(beat: StoredHeartbeat): Promise<void>;

  /**
   * Stores a new order, or answers the one already stored under this key (`created` false).
   * With `phoneLimit`, the count of orders waiting under the order's phone hash and the
   * insert are one step (two presses at once cannot both get in): at the limit it throws
   * `PhoneLimitReached` and stores nothing. A repeat of a stored key is answered first.
   */
  createOrder(
    order: StoredOrder,
    phoneLimit?: PhoneLimit,
  ): Promise<{ order: StoredOrder; created: boolean }>;
  /** The order as it is at `now`: a RECEIVED order past `cutoff` is EXPIRED first. */
  order(id: string, cutoff: Date, now: Date): Promise<StoredOrder | undefined>;
  orderByKey(keyHash: string): Promise<StoredOrder | undefined>;
  /**
   * How many orders wait for the shop's answer (the shop-wide cap): RECEIVED and not past
   * `cutoff`, or CLAIMED by the hub and not answered yet. The hub claims every order within
   * seconds, so counting only RECEIVED would let the cap never apply (review finding S-2).
   * An answered (ACCEPTED, REFUSED) or EXPIRED order never counts, so the cap cannot stay
   * shut; a claimed order past its stale time is closed first, by `closeOverdue`.
   */
  waiting(cutoff: Date): Promise<number>;
  /**
   * How many orders under this phone hash the shop has not answered yet: RECEIVED and not
   * past `cutoff`, or CLAIMED. (A claimed order past its stale time is closed first, by
   * `closeOverdue`.)
   */
  waitingForPhone(phoneHash: string, cutoff: Date): Promise<number>;
  /**
   * Closes what can no longer be answered, in one step, so the purge can forget it on its
   * usual schedule: RECEIVED at or past `cutoff` becomes EXPIRED (never taken), and CLAIMED
   * with its claim at or past `staleBefore` becomes EXPIRED too (taken, never answered: a hub
   * that crashed, was restored or switched off). `closedAt` is `now`. Returns how many.
   */
  closeOverdue(cutoff: Date, staleBefore: Date, now: Date): Promise<number>;
  /**
   * What the hub still has to do, each oldest first and capped on its own, so orders the
   * hub holds can never crowd out new ones: `received` to take, `claimed` to answer.
   */
  openOrders(
    cutoff: Date,
    now: Date,
    limit: number,
  ): Promise<{ received: StoredOrder[]; claimed: StoredOrder[] }>;
  /**
   * RECEIVED and received after `cutoff` becomes CLAIMED, in one step; a RECEIVED order at
   * or past `cutoff` becomes EXPIRED instead. Answers the order as it then is.
   */
  claimOrder(id: string, cutoff: Date, now: Date): Promise<StoredOrder | undefined>;
  /** Records the hub's answer on a CLAIMED order; answers the order as it then is. */
  settleOrder(id: string, result: OnlineOrderResult, now: Date): Promise<StoredOrder | undefined>;
  /** Forgets orders closed at or before `before` (customer data is not kept). Returns how many. */
  purgeClosedBefore(before: Date): Promise<number>;
}

export function memoryOrderingStore(): OrderingStore {
  let menu: StoredMenu | undefined;
  let beat: StoredHeartbeat | undefined;
  const orders = new Map<string, StoredOrder>();
  const byKey = new Map<string, string>();
  const expire = (cutoff: Date, now: Date): void => {
    for (const [id, o] of orders)
      if (o.status === 'RECEIVED' && o.receivedAt.getTime() <= cutoff.getTime())
        orders.set(id, { ...o, status: 'EXPIRED', closedAt: now });
  };
  const countForPhone = (phoneHash: string, cutoff: Date): number =>
    [...orders.values()].filter(
      (o) =>
        o.phoneHash === phoneHash &&
        (o.status === 'CLAIMED' ||
          (o.status === 'RECEIVED' && o.receivedAt.getTime() > cutoff.getTime())),
    ).length;
  const oldestFirst = (a: StoredOrder, b: StoredOrder) =>
    a.receivedAt.getTime() - b.receivedAt.getTime();
  return {
    menu: () => Promise.resolve(menu),
    saveMenu: (next) => {
      if (menu !== undefined && next.version < menu.version) return Promise.resolve(false);
      menu = next;
      return Promise.resolve(true);
    },
    heartbeat: () => Promise.resolve(beat),
    saveHeartbeat: (next) => {
      // A late, older heartbeat never overwrites a newer one.
      if (beat === undefined || next.at.getTime() >= beat.at.getTime()) beat = next;
      return Promise.resolve();
    },
    createOrder: (order, phoneLimit) => {
      const existing = orders.get(byKey.get(order.keyHash) ?? '');
      if (existing !== undefined) return Promise.resolve({ order: existing, created: false });
      // Counted and stored without a pause in between: one step, as the method promises.
      if (
        phoneLimit !== undefined &&
        order.phoneHash !== null &&
        countForPhone(order.phoneHash, phoneLimit.cutoff) >= phoneLimit.max
      )
        return Promise.reject(new PhoneLimitReached());
      orders.set(order.id, order);
      byKey.set(order.keyHash, order.id);
      return Promise.resolve({ order, created: true });
    },
    order: (id, cutoff, now) => {
      expire(cutoff, now);
      return Promise.resolve(orders.get(id));
    },
    orderByKey: (keyHash) => Promise.resolve(orders.get(byKey.get(keyHash) ?? '')),
    waiting: (cutoff) =>
      Promise.resolve(
        [...orders.values()].filter(
          (o) =>
            (o.status === 'CLAIMED' && o.result === null) ||
            (o.status === 'RECEIVED' && o.receivedAt.getTime() > cutoff.getTime()),
        ).length,
      ),
    waitingForPhone: (phoneHash, cutoff) => Promise.resolve(countForPhone(phoneHash, cutoff)),
    closeOverdue: (cutoff, staleBefore, now) => {
      let closed = 0;
      for (const [id, o] of orders) {
        const claimed = o.claimedAt ?? o.receivedAt;
        if (o.status === 'RECEIVED' && o.receivedAt.getTime() <= cutoff.getTime()) {
          orders.set(id, { ...o, status: 'EXPIRED', closedAt: now });
          closed += 1;
        } else if (o.status === 'CLAIMED' && claimed.getTime() <= staleBefore.getTime()) {
          orders.set(id, { ...o, status: 'EXPIRED', closedAt: now, claimedAt: claimed });
          closed += 1;
        }
      }
      return Promise.resolve(closed);
    },
    openOrders: (cutoff, now, limit) => {
      expire(cutoff, now);
      const of = (status: StoredOrder['status']) =>
        [...orders.values()]
          .filter((o) => o.status === status)
          .sort(oldestFirst)
          .slice(0, limit);
      return Promise.resolve({ received: of('RECEIVED'), claimed: of('CLAIMED') });
    },
    claimOrder: (id, cutoff, now) => {
      expire(cutoff, now);
      const o = orders.get(id);
      if (o?.status === 'RECEIVED') orders.set(id, { ...o, status: 'CLAIMED', claimedAt: now });
      return Promise.resolve(orders.get(id));
    },
    settleOrder: (id, result, now) => {
      const o = orders.get(id);
      if (o?.status === 'CLAIMED')
        orders.set(id, { ...o, status: result.outcome, result, closedAt: now });
      return Promise.resolve(orders.get(id));
    },
    purgeClosedBefore: (before) => {
      let gone = 0;
      for (const [id, o] of orders)
        if (o.closedAt !== null && o.closedAt.getTime() <= before.getTime()) {
          orders.delete(id);
          byKey.delete(o.keyHash);
          gone += 1;
        }
      return Promise.resolve(gone);
    },
  };
}
