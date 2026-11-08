import type { Cart, Fulfillment, MenuDocument, OrderSnapshot } from '@cassidys/contracts';

/**
 * Terminal outbox (M3-T13; BLUEPRINT §5.2 "Hub down", local-first skill).
 *
 * The hub is authoritative and prices every cart (ADR-0004), so a terminal
 * never invents totals. What it can do while the hub is away is keep taking
 * the order: every hub call it could not deliver is queued here, verbatim,
 * with the Idempotency-Key it was first sent with, and replayed in order once
 * the hub answers again. Because the hub stores one response per key, a call
 * whose answer was lost in a blip is not applied twice.
 */

export type OutboxKind = 'create' | 'revise' | 'submit' | 'fire' | 'cancel';

/** The hub's answer to a replay, when it was a real answer and not "try later". */
export interface OutboxError {
  status: number;
  code: string;
  message: string;
  /** ISO time on the device clock. */
  at: string;
}

export interface OutboxEntry {
  /** UUID, chosen by the caller. */
  id: string;
  /** Replay order across every order on this device: strictly increasing, never reused, assigned by the store. */
  seq: number;
  orderId: string;
  kind: OutboxKind;
  /** Always a POST to this hub path, e.g. `/v1/orders/<id>/revise`. */
  path: string;
  body: unknown;
  /** Sent as the `Idempotency-Key` header on every attempt, first and replays alike. */
  idempotencyKey: string;
  /** ISO time on the device clock when the cashier made the change. */
  createdAt: string;
  /** Delivery attempts so far (0 when nothing has been tried since it was queued). */
  attempts: number;
  /** Present when the hub refused the call for good; the order is then "stuck" until a person acts. */
  lastError?: OutboxError;
}

export type NewOutboxEntry = Omit<OutboxEntry, 'seq' | 'attempts' | 'lastError'>;

/**
 * The order on this terminal's screen, confirmed by the hub or not. The cart
 * is what the cashier sees; the snapshot is the hub's latest word (with the
 * prices); they agree exactly when `queued` is 0.
 */
export interface LocalOrder {
  /** A queued selection is not yet a confirmed customer/address snapshot. */
  customerSelectionPending?: boolean;
  id: string;
  fulfillment: Fulfillment;
  /** Cart after every change the cashier made, delivered or queued. */
  cart: Cart;
  /** The hub's latest answer; undefined while the order was started with the hub away. */
  snapshot?: OrderSnapshot;
  /** What the next hub call must send as `expectedRevision`: the snapshot's revision plus one per queued batch. */
  nextExpectedRevision: number;
  /** Queued calls for this order; 0 means the hub has everything. */
  queued: number;
  /** ISO time the order was started on the device. */
  startedAt: string;
}

/** Durable storage behind the queue: IndexedDB on a terminal, memory in tests. */
export interface OutboxStore {
  /** Appends at the end of the queue and returns the stored entry with its `seq`. */
  enqueue(entry: NewOutboxEntry, openOrder?: LocalOrder): Promise<OutboxEntry>;
  /** Every queued entry, oldest (lowest `seq`) first. */
  list(): Promise<OutboxEntry[]>;
  count(): Promise<number>;
  get(id: string): Promise<OutboxEntry | undefined>;
  /** Optional replacement is atomic and only applies to the matching saved order/revision. */
  remove(id: string, replacement?: { order: LocalOrder; expectedRevision: number }): Promise<void>;
  /** Counts one more attempt; with `error`, also records the hub's final answer. */
  recordAttempt(id: string, error?: OutboxError): Promise<void>;
  /** Drops every entry of one order (a person gave up on it); returns how many went. */
  removeOrder(orderId: string): Promise<number>;
  /** The order open on this terminal, so a reload or a crash loses nothing. */
  saveOpenOrder(order: LocalOrder | undefined): Promise<void>;
  loadOpenOrder(): Promise<LocalOrder | undefined>;
  /** The last published menu, so a reload while the hub is away still has one. */
  saveMenu(menu: MenuDocument): Promise<void>;
  loadMenu(): Promise<MenuDocument | undefined>;
  close(): void;
}

/**
 * Delivers one entry to the hub: resolves with the hub's response body, or
 * rejects with the app's `ApiError` (status 0 = hub unreachable; `retryable`
 * set by the hub's error envelope).
 */
export type OutboxSend = (entry: OutboxEntry) => Promise<unknown>;

export interface DrainHooks {
  /** The hub accepted the entry; `body` is its response (an OrderSnapshot for order calls). */
  onSent?: (entry: OutboxEntry, body: unknown) => void;
  /** The hub refused the entry for good; it stays in the queue with `lastError` set. */
  onStuck?: (entry: OutboxEntry, error: OutboxError) => void;
}

export interface DrainReport {
  sent: OutboxEntry[];
  stuck: OutboxEntry[];
  /** True when the drain stopped because the hub did not answer (or asked to retry later). */
  hubAway: boolean;
}
