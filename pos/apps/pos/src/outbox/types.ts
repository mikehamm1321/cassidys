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
  /**
   * The hub failed on this call with a fault of its own (5xx, `retryable: false`): how many
   * times, and when to try again. Kept with the entry so a reload does not reset it; after
   * the last try the entry is stuck (`lastError`) like a refusal. Absent: no such fault yet.
   */
  serverFault?: ServerFault;
}

/** A hub fault on one queued call, tried again a few times in case it was a deploy. */
export interface ServerFault {
  /** Faults so far (1 after the first). */
  count: number;
  /** ISO time on the device clock before which it is not tried again. */
  retryAt: string;
}

export type NewOutboxEntry = Omit<OutboxEntry, 'seq' | 'attempts' | 'lastError' | 'serverFault'>;

/**
 * The order on this terminal's screen, confirmed by the hub or not. The cart
 * is what the cashier sees; the snapshot is the hub's latest word (with the
 * prices); they agree exactly when `queued` is 0.
 */
export interface LocalOrder {
  /** A queued selection is not yet a confirmed customer/address snapshot. */
  customerSelectionPending?: boolean;
  /**
   * Q-94: who the cashier typed while the hub was away, as typed. Shown on the ticket while
   * the change waits; the hub finds or makes the customer's file when it has the order.
   */
  typedCustomer?: { name: string; phone: string };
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

/**
 * R-76: a payment the cashier took at Finish & pay while the order could not reach the hub
 * (so nothing could be recorded). A reminder kept on this terminal until the payment is
 * recorded or a person says it was not taken; never money. The note itself is never sent to
 * the hub; its removal by a person is (Q-93, `RemovedReminder`).
 */
export interface TakenPayment {
  orderId: string;
  method: 'CASH' | 'CREDIT';
  /**
   * What was taken, as entered on the sheet against the hub's total: the total for Cash (the
   * change went back), the amount charged for Credit. Null when no amount was on the sheet.
   */
  amountCents: number | null;
  /** ISO time on the device clock when it was taken. */
  takenAt: string;
  /** Who was signed in ('' when not known). */
  takenBy: string;
  /** The ticket's items as the ticket names them: an order waiting has no number yet. */
  items: string[];
}

/**
 * Q-93 (owner, 2026-11-23): a reminder a person removed, with who and when. Kept on the
 * terminal until the hub has written the removal in its activity log, then forgotten.
 */
export interface RemovedReminder extends TakenPayment {
  /** UUID made at the removal: the key the hub is told with, so it is written once. */
  id: string;
  /** ISO time on the device clock. */
  removedAt: string;
  /** Who was signed in at this terminal ('' when not known). */
  removedBy: string;
  removedByEmployeeId: string | null;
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
  /**
   * Counts one more attempt; with `error`, also records the hub's final answer; with
   * `fault`, records the hub fault count and the time of the next try (it replaces the
   * previous one).
   */
  recordAttempt(id: string, error?: OutboxError, fault?: ServerFault): Promise<void>;
  /** Drops every entry of one order (a person gave up on it); returns how many went. */
  removeOrder(orderId: string): Promise<number>;
  /** The order open on this terminal, so a reload or a crash loses nothing. */
  saveOpenOrder(order: LocalOrder | undefined): Promise<void>;
  loadOpenOrder(): Promise<LocalOrder | undefined>;
  /** The last published menu, so a reload while the hub is away still has one. */
  saveMenu(menu: MenuDocument): Promise<void>;
  loadMenu(): Promise<MenuDocument | undefined>;
  /**
   * Q-93: a person removed an order's reminder. In one step the note leaves the reminders
   * and is kept as a removal the hub has still to be told of, so neither a reload nor a hub
   * that is away loses who removed it. With no note for the order, only the removal is kept.
   */
  removeTakenPayment(removed: RemovedReminder): Promise<void>;
  /** Removals the hub has not confirmed yet, oldest first. */
  listRemovedReminders(): Promise<RemovedReminder[]>;
  /** The hub wrote this removal down: forget it. A no-op when there is none. */
  clearRemovedReminder(id: string): Promise<void>;
  /**
   * R-76: notes a payment taken and not recorded (one per order: a second one for the same
   * order replaces the first). Kept apart from the queue, so removing an order's waiting
   * changes does not forget that money was taken for it.
   */
  noteTakenPayment(taken: TakenPayment): Promise<void>;
  /** Every note, in the order they were last noted. */
  listTakenPayments(): Promise<TakenPayment[]>;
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
  /**
   * True when the drain stopped because the hub did not answer, asked to retry later, or
   * failed on the first waiting call with a fault that is tried again later (`retryAt`).
   */
  hubAway: boolean;
  /** Set when the drain stopped at a call waiting to be tried again after a hub fault. */
  retryAt?: string;
  /**
   * Set when the drain stopped because the hub would not take the call from this session
   * (401, or a 403 about permissions): nothing is marked stuck, the next sign-in sends it.
   */
  signInNeeded?: true;
  /** Orders whose next change the person signed in may not send, with the hub's reason. */
  waiting?: { orderId: string; message: string }[];
}
