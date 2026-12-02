import type { z } from 'zod';
import type {
  AiCart,
  AiFulfillmentSchema,
  AiRelayResult,
  AiRelayStatus,
} from '@cassidys/contracts';

export type AiFulfillment = z.infer<typeof AiFulfillmentSchema>;

/**
 * One AI phone order as the ordering service keeps it while it travels to the hub (M7-T13,
 * ADR-0018). The caller's name and phone are kept only while the order is open and for the
 * service's closed-order keeping time after it is PLACED, REFUSED or WITHDRAWN; then the
 * whole row goes (`purgeAiOrdersClosedBefore`).
 */
export interface StoredAiOrder {
  /** The order's id on both sides: the hub creates its order with this id. */
  id: string;
  /** Which agent key sent it (a short hash of the key, never the key). */
  keyId: string;
  externalOrderId: string;
  /** 0 for the first try under this (key, externalOrderId); a new try after a refusal is 1… */
  attempt: number;
  /** sha256 of the request body as the agent sent it (canonical JSON). */
  requestHash: string;
  status: AiRelayStatus;
  receivedAt: Date;
  claimedAt: Date | null;
  /**
   * When it stopped being open: PLACED, REFUSED or WITHDRAWN, or a claim the hub never
   * answered within the stale time (it stays CLAIMED: nobody knows whether the hub made it).
   * What retention counts from.
   */
  closedAt: Date | null;
  callerName: string | null;
  callerPhone: string | null;
  fulfillment: AiFulfillment;
  cart: AiCart;
  menuVersionId: string;
  quotedTotalCents: number;
  result: AiRelayResult | null;
}

/**
 * What the AI relay keeps (M7-T13). Every transition is one atomic step in the store (one
 * statement in PostgreSQL), so two requests arriving together (a claim racing the agent's
 * timeout, two copies of one create) always end as exactly one outcome:
 *   RECEIVED -> CLAIMED | WITHDRAWN,   CLAIMED -> PLACED | REFUSED.
 * At most one order per (key, externalOrderId) is open or PLACED at a time.
 */
export interface AiRelayStore {
  /** The order under (key, externalOrderId) that is RECEIVED, CLAIMED or PLACED, if any. */
  activeAiOrder(keyId: string, externalOrderId: string): Promise<StoredAiOrder | undefined>;
  /** The number for a new try under (key, externalOrderId): one past the highest kept, else 0. */
  nextAiAttempt(keyId: string, externalOrderId: string): Promise<number>;
  /**
   * Stores a new RECEIVED order, unless one under the same (key, externalOrderId) is already
   * open or placed, or the id is taken: then nothing is stored and `created` is false (the
   * order that won is answered when there is an active one).
   */
  createAiOrder(
    order: StoredAiOrder,
  ): Promise<{ order: StoredAiOrder | undefined; created: boolean }>;
  aiOrder(id: string): Promise<StoredAiOrder | undefined>;
  /** RECEIVED orders received after `after`, oldest first. */
  receivedAiOrders(after: Date, limit: number): Promise<StoredAiOrder[]>;
  /**
   * RECEIVED and received after `after` becomes CLAIMED; RECEIVED at or before `after`
   * becomes WITHDRAWN (an order left by a wait that never ended, e.g. a restart). Anything
   * else is left alone. Answers the order as it then is.
   */
  claimAiOrder(id: string, after: Date, now: Date): Promise<StoredAiOrder | undefined>;
  /** RECEIVED becomes WITHDRAWN; anything else is left alone. Answers the order as it then is. */
  withdrawAiOrder(id: string, now: Date): Promise<StoredAiOrder | undefined>;
  /** CLAIMED takes the hub's result (PLACED or REFUSED); anything else is left alone. */
  settleAiOrder(id: string, result: AiRelayResult, now: Date): Promise<StoredAiOrder | undefined>;
  /**
   * Orders the agent may still be waiting on: RECEIVED after `receivedAfter`, and CLAIMED,
   * not closed, claimed after `claimedAfter`.
   */
  waitingAiOrders(receivedAfter: Date, claimedAfter: Date): Promise<number>;
  /**
   * Closes what can no longer be answered: RECEIVED at or before `receivedBefore` becomes
   * WITHDRAWN; CLAIMED with its claim at or before `claimedBefore` gets `closedAt` (it stays
   * CLAIMED). Returns how many.
   */
  closeOverdueAiOrders(receivedBefore: Date, claimedBefore: Date, now: Date): Promise<number>;
  /** Forgets orders closed at or before `before`: caller, cart and all. Returns how many. */
  purgeAiOrdersClosedBefore(before: Date): Promise<number>;
}

const ACTIVE = new Set<AiRelayStatus>(['RECEIVED', 'CLAIMED', 'PLACED']);

/**
 * The in-memory AI relay store: one process, every method synchronous inside, so each
 * transition is atomic by construction.
 */
export function memoryAiRelayStore(): AiRelayStore {
  const orders = new Map<string, StoredAiOrder>();
  const under = (keyId: string, externalOrderId: string) =>
    [...orders.values()].filter((o) => o.keyId === keyId && o.externalOrderId === externalOrderId);
  const active = (keyId: string, externalOrderId: string) =>
    under(keyId, externalOrderId).find((o) => ACTIVE.has(o.status));
  const set = (o: StoredAiOrder) => {
    orders.set(o.id, o);
    return o;
  };
  return {
    activeAiOrder: (keyId, externalOrderId) => Promise.resolve(active(keyId, externalOrderId)),
    nextAiAttempt: (keyId, externalOrderId) =>
      Promise.resolve(
        under(keyId, externalOrderId).reduce((next, o) => Math.max(next, o.attempt + 1), 0),
      ),
    createAiOrder: (order) => {
      const winner = active(order.keyId, order.externalOrderId);
      if (winner !== undefined || orders.has(order.id))
        return Promise.resolve({ order: winner, created: false });
      return Promise.resolve({ order: set({ ...order }), created: true });
    },
    aiOrder: (id) => Promise.resolve(orders.get(id)),
    receivedAiOrders: (after, limit) =>
      Promise.resolve(
        [...orders.values()]
          .filter((o) => o.status === 'RECEIVED' && o.receivedAt.getTime() > after.getTime())
          .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || (a.id < b.id ? -1 : 1))
          .slice(0, limit),
      ),
    claimAiOrder: (id, after, now) => {
      const o = orders.get(id);
      if (o?.status === 'RECEIVED')
        return Promise.resolve(
          o.receivedAt.getTime() > after.getTime()
            ? set({ ...o, status: 'CLAIMED', claimedAt: now })
            : set({ ...o, status: 'WITHDRAWN', closedAt: now }),
        );
      return Promise.resolve(o);
    },
    withdrawAiOrder: (id, now) => {
      const o = orders.get(id);
      if (o?.status === 'RECEIVED')
        return Promise.resolve(set({ ...o, status: 'WITHDRAWN', closedAt: now }));
      return Promise.resolve(o);
    },
    settleAiOrder: (id, result, now) => {
      const o = orders.get(id);
      if (o?.status === 'CLAIMED')
        return Promise.resolve(
          set({ ...o, status: result.outcome, result, closedAt: o.closedAt ?? now }),
        );
      return Promise.resolve(o);
    },
    waitingAiOrders: (receivedAfter, claimedAfter) =>
      Promise.resolve(
        [...orders.values()].filter(
          (o) =>
            (o.status === 'RECEIVED' && o.receivedAt.getTime() > receivedAfter.getTime()) ||
            (o.status === 'CLAIMED' &&
              o.closedAt === null &&
              (o.claimedAt ?? o.receivedAt).getTime() > claimedAfter.getTime()),
        ).length,
      ),
    closeOverdueAiOrders: (receivedBefore, claimedBefore, now) => {
      let closed = 0;
      for (const o of orders.values()) {
        if (o.status === 'RECEIVED' && o.receivedAt.getTime() <= receivedBefore.getTime()) {
          set({ ...o, status: 'WITHDRAWN', closedAt: now });
          closed += 1;
        } else if (
          o.status === 'CLAIMED' &&
          o.closedAt === null &&
          (o.claimedAt ?? o.receivedAt).getTime() <= claimedBefore.getTime()
        ) {
          set({ ...o, closedAt: now });
          closed += 1;
        }
      }
      return Promise.resolve(closed);
    },
    purgeAiOrdersClosedBefore: (before) => {
      let gone = 0;
      for (const [id, o] of orders)
        if (o.closedAt !== null && o.closedAt.getTime() <= before.getTime()) {
          orders.delete(id);
          gone += 1;
        }
      return Promise.resolve(gone);
    },
  };
}
