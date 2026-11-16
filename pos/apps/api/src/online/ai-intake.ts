import { performance } from 'node:perf_hooks';
import {
  AI_RELAY_HOLD_MAX_SECONDS,
  AiOrderForHubSchema,
  type AiOrderForHub,
  type AiRelayRefusalCode,
  type AiRelayResult,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { AiOrderRequestStore, type Db } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import { z } from 'zod';
import { ApiError } from '../errors';
import {
  AI_RELAY_ACTOR,
  aiAnswer,
  createAiOrder,
  type AiCreated,
  type AiOrderHub,
} from '../orders/ai-create';
import type { OrderService } from '../orders/service';

/**
 * M7-T13 (ADR-0018, docs/specifications/AI_ORDERS.md "The hub's side (M7-T13)"): the hub
 * takes AI phone orders from the hosted ordering service. The phone agent cannot reach the
 * hub, so the ordering service holds each phone order until the hub asks for it. The hub
 * keeps one request open (`GET /v1/hub/ai-orders?hold=20`) and, for each order, claims it,
 * makes it exactly as the hub's own AI route would (`createAiOrder`: an AI_PHONE draft that
 * waits for a person, Q-41) and reports PLACED or REFUSED while the caller is still on the
 * line (`AI_RELAY_CREATE_WAIT_MS`).
 *
 * Exactly once: the order's id is the ordering service's, so a second create is the same
 * order. A result whose reply was lost is sent again. The pull lists only RECEIVED orders,
 * so the durable note of "made here, answer maybe not received" is the order itself (made by
 * `AI_RELAY_ACTOR`) with its request row (the caller's id and the total they were read):
 * whenever this process starts taking phone orders it answers again every relayed order of
 * the last 12 hours, from what the database holds. The service takes the same result again
 * and never lets a different one replace it, so answering twice is harmless.
 */

/** The ordering service's phone-order routes, as the hub uses them. */
export interface AiRelayClient {
  /** Rows as the service sent them: each is checked on its own before it is used. */
  pull(holdSeconds: number, signal: AbortSignal): Promise<unknown[]>;
  /**
   * `WITHDRAWN`: the agent's wait ran out first. `SETTLED`: a result is already stored.
   * `GONE`: unknown to it. Anything but `CLAIMED`: create nothing.
   */
  claim(id: string, signal: AbortSignal): Promise<AiClaim>;
  /**
   * `SETTLED`: the service holds another result, or no longer takes one for this order.
   * `REJECTED`: it refuses this body (AI_RESULT_MISMATCH). Either way: stop sending it.
   */
  result(id: string, result: AiRelayResult, signal: AbortSignal): Promise<AiResultTaken>;
}

export type AiClaim = 'CLAIMED' | 'WITHDRAWN' | 'SETTLED' | 'GONE';
export type AiResultTaken = 'OK' | 'SETTLED' | 'REJECTED';

/** What the intake needs of the hub. */
export interface AiRelayHub {
  /** `createAiOrder` for a relayed order; `onWrite` just before the order is written. */
  create(order: AiOrderForHub, onWrite: () => void): Promise<AiCreated>;
  get(id: string): Promise<OrderSnapshot | undefined>;
  /** The relayed request kept beside the order (no integration key), if any. */
  request(
    id: string,
  ): Promise<{ externalOrderId: string; quotedTotalCents: number | null } | undefined>;
  /** Cancels the intake's own untouched draft at that revision (a person's change wins). */
  takeBack(id: string, revision: number, reason: string): Promise<OrderSnapshot>;
  /** Whether the intake itself cancelled it (its take-back), not a person. */
  cancelledByRelay(id: string): Promise<boolean>;
  /** Orders the intake made since then, oldest first. */
  relayedSince(since: Date): Promise<string[]>;
}

/** One hub process takes phone orders at a time (`HubLease`). */
export interface RelayLease {
  takeOver(): Promise<void>;
  holds(): Promise<boolean>;
}

export interface AiRelayLog {
  info(msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface AiRelayIntakeOptions {
  client: AiRelayClient;
  hub: AiRelayHub;
  /** The hub's clock: only for which orders count as recent (they are stamped with it). */
  clock: Clock;
  lease?: RelayLease;
  log: AiRelayLog;
  /** Seconds the service may hold the pull. Default 20 (at most 25). */
  holdSeconds?: number;
  /** Waits that end at once when `signal` aborts. Tests pass a fake one. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Milliseconds now, for waits and back-off (monotonic; never the hub's business clock). */
  now?: () => number;
  /** After each failure in a row. Default 1 s, 2 s, 5 s, then every 10 s. */
  backoffMs?: readonly number[];
  /** How often a process that does not hold the lease looks again. Default 5 s. */
  standbyMs?: number;
  /** An empty answer faster than this waits out the rest (a service ignoring `hold`). */
  minPullMs?: number;
  /** Relayed orders this recent are answered again when the process starts. Default 12 h. */
  resendWindowMs?: number;
  /** A claim whose reply was lost is asked again for this long. Default 10 min. */
  claimForMs?: number;
}

export const AI_RELAY_LEASE = 'ai-relay';
/** Why the intake took its draft back (on the OrderCancelled event; staff read it). */
export const AI_RELAY_CANCEL_PREFIX = 'AI phone order taken back: ';

const DEFAULT_BACKOFF = [1_000, 2_000, 5_000, 10_000] as const;
/** Reaches the agent as 503 AI_STORE_OFFLINE: words it can pass on to the caller. */
const CANNOT_TAKE =
  "Sorry, the shop can't take this order by phone right now, so nothing was placed. Please hold for a person at the shop, or call back in a few minutes.";
const DAY_CLOSED =
  'Sorry, the shop has closed for the day, so nothing was placed. Please call again when the shop is open.';
const UNAVAILABLE_CODES = new Set(['ITEM_UNAVAILABLE', 'MODIFIER_UNAVAILABLE']);
/** A take-back that lost to a person: they sent it, cancelled it, changed it or are in it. */
const LOST_TO_STAFF = new Set([
  'ORDER_REVISION_CONFLICT',
  'AI_ORDER_SENT',
  'AI_ORDER_CANCELLED',
  'AI_ORDER_IN_REVIEW',
]);

const dollars = (cents: number): string =>
  `$${String(Math.trunc(cents / 100))}.${String(cents % 100).padStart(2, '0')}`;
const codeOf = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
/** The database's refusal of any write on a closed business day. */
const dayClosed = (error: unknown): boolean =>
  codeOf(error) === 'PBD01' || codeOf(error) === 'BUSINESS_DAY_CLOSED';
const plain = (text: string): string => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

const refused = (code: AiRelayRefusalCode, message: string, details?: unknown): AiRelayResult => ({
  outcome: 'REFUSED',
  code,
  message: plain(message),
  ...(details === undefined ? {} : { details }),
});

/** What the caller is told when the hub's total is not the one they were read. */
export function priceChangedMessage(hubCents: number, quotedCents: number): string {
  return `The shop's total is ${dollars(hubCents)}, not the ${dollars(quotedCents)} the caller was read. Nothing was placed: quote the order again and read the caller the new total.`;
}
/** Staff read this on the cancelled draft's history. */
export function priceChangedReason(hubCents: number, quotedCents: number): string {
  return `${AI_RELAY_CANCEL_PREFIX}the shop's total ${dollars(hubCents)} is not the ${dollars(quotedCents)} the caller was read`;
}
const NOT_CONFIRMED_REASON = `${AI_RELAY_CANCEL_PREFIX}the hub could not confirm it with the phone agent`;

const ExplainedSchema = z.object({
  errors: z.array(z.object({ code: z.string(), message: z.string() }).loose()),
  clarifications: z.array(z.object({ ask: z.string() }).loose()),
});

/**
 * The definite refusal for an error `createAiOrder` threw, or undefined when the error says
 * nothing about whether an order was made (the database went away, a bug).
 */
/**
 * How long a relayed draft with no record of its call is left alone. The order and that
 * record are two writes, so for a moment after the first a draft looks abandoned to another
 * hub process (one that just started and took over). Far longer than the gap ever is; after
 * it, a draft with no record really was left behind by a process that died, and is taken back.
 */
export const AI_RELAY_UNRECORDED_GRACE_MS = 60_000;

export function refusalFor(error: unknown): AiRelayResult | undefined {
  if (dayClosed(error)) return refused('HUB_CANNOT_TAKE_IT', DAY_CLOSED);
  if (!(error instanceof ApiError) || error.statusCode >= 500) return undefined;
  switch (error.code) {
    case 'AI_FULFILLMENT_NOT_SUPPORTED':
    case 'AI_NOTE_TOO_LONG':
    case 'AI_ORDER_TOO_LARGE':
      return refused(error.code, error.message, error.details);
    case 'ORDER_NOT_PRICEABLE': {
      // `{ errors, clarifications }` exactly as the hub's route answers its 422.
      const explained = ExplainedSchema.safeParse(error.details);
      if (!explained.success) return refused('ORDER_NOT_PRICEABLE', error.message, error.details);
      const { errors, clarifications } = explained.data;
      const codes = errors.map((e) => e.code);
      if (codes.length > 0 && codes.every((c) => c === 'STORE_CLOSED'))
        return refused(
          'STORE_CLOSED',
          clarifications[0]?.ask ?? errors[0]?.message ?? 'The shop is closed right now.',
          error.details,
        );
      if (codes.length > 0 && codes.every((c) => UNAVAILABLE_CODES.has(c)))
        return refused(
          'ITEM_UNAVAILABLE',
          `Not available right now: ${errors.map((e) => e.message).join('; ')}`,
          error.details,
        );
      return refused('ORDER_NOT_PRICEABLE', error.message, error.details);
    }
    // The id names an order the relay did not make, or a different one: never answered as ours.
    case 'ORDER_EXISTS':
    case 'AI_ORDER_CHANGED':
    case 'FORBIDDEN':
      return refused('HUB_CANNOT_TAKE_IT', CANNOT_TAKE);
    default:
      // Anything else the hub's AI route would refuse (a time already past, say).
      return refused('AI_FULFILLMENT_NOT_SUPPORTED', error.message);
  }
}

type Pending =
  | { kind: 'claim'; order: AiOrderForHub }
  | { kind: 'result'; result: AiRelayResult }
  /** Work out the answer from what the database holds (a restart, or an unknown outcome). */
  | { kind: 'settle' };
type Entry = Pending & { attempts: number; firstAt: number; nextAt: number };

type LoopState = 'ok' | 'failing' | 'standby' | 'lease-unreadable';

const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

export interface AiRelayPass {
  pulled: number;
  placed: number;
  refused: number;
}

export class AiRelayIntake {
  private readonly pending = new Map<string, Entry>();
  private readonly inFlight = new Set<string>();
  /** Answers the service took from this process (bounded; a restart starts empty). */
  private readonly acknowledged = new Set<string>();
  private needScan = true;
  private holding = false;
  private failures = 0;
  private state: LoopState | undefined;
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly backoff: readonly number[];
  private readonly holdSeconds: number;
  /** Counts for tests and the log. */
  readonly totals: AiRelayPass = { pulled: 0, placed: 0, refused: 0 };

  constructor(private readonly options: AiRelayIntakeOptions) {
    this.now = options.now ?? (() => performance.now());
    this.sleep = options.sleep ?? abortableSleep;
    this.backoff = options.backoffMs ?? DEFAULT_BACKOFF;
    this.holdSeconds = Math.min(options.holdSeconds ?? 20, AI_RELAY_HOLD_MAX_SECONDS);
  }

  /** Starts the loop (once). A starting process takes the lease over, as the pump does. */
  start(): void {
    if (this.loop !== undefined) return;
    const controller = new AbortController();
    this.controller = controller;
    this.loop = this.run(controller.signal);
  }

  /** Aborts the held request and any wait at once, then waits for the loop to end. */
  async stop(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.loop = undefined;
  }

  private async run(signal: AbortSignal): Promise<void> {
    if (this.options.lease !== undefined)
      await this.options.lease.takeOver().catch((error: unknown) => {
        this.options.log.warn({ err: error }, 'AI phone orders: could not take the lease');
      });
    while (!signal.aborted) {
      let wait: number;
      try {
        wait = await this.step(signal);
      } catch (error) {
        // Never expected (every step catches its own); still never a spin.
        this.failed(error);
        wait = this.backoffDelay();
      }
      // The wait ends at once if the hub is stopping.
      if (wait > 0) await this.sleep(wait, signal);
    }
  }

  /**
   * One turn: answers what is due, then one pull and every order in it. Returns how long to
   * wait before the next turn (0: at once, as the service holds the pull itself).
   */
  async step(signal: AbortSignal): Promise<number> {
    const o = this.options;
    if (!(await this.leaseHeld())) return o.standbyMs ?? 5_000;
    if (this.needScan) await this.scan();
    await this.runDue(signal);
    const hold = this.holdFor();
    const started = this.now();
    let rows: unknown[];
    try {
      rows = await o.client.pull(hold, signal);
    } catch (error) {
      if (signal.aborted) return 0;
      this.failed(error);
      return this.backoffDelay();
    }
    this.setState('ok');
    this.failures = 0;
    this.totals.pulled += rows.length;
    await Promise.all(rows.map((row) => this.take(row, signal)));
    const took = this.now() - started;
    const least = o.minPullMs ?? 1_000;
    if (rows.length === 0 && hold > 0 && took < least) return least - took;
    return 0;
  }

  private backoffDelay(): number {
    const i = Math.min(Math.max(this.failures, 1), this.backoff.length) - 1;
    return this.backoff[i] ?? 10_000;
  }

  private failed(error: unknown): void {
    this.failures += 1;
    this.setState('failing', error);
  }

  /** One log line per change of state, never one per attempt. */
  private setState(next: LoopState, error?: unknown): void {
    if (this.state === next) return;
    const before = this.state;
    this.state = next;
    const log = this.options.log;
    if (next === 'failing')
      log.warn(
        { err: error },
        'AI phone orders: the ordering service cannot be reached; trying again quietly',
      );
    else if (next === 'standby') log.info('AI phone orders: another hub process takes them');
    else if (next === 'lease-unreadable')
      log.warn({ err: error }, 'AI phone orders: the lease cannot be read; waiting');
    else if (before !== undefined) log.info('AI phone orders: in touch with the ordering service');
  }

  private async leaseHeld(): Promise<boolean> {
    const lease = this.options.lease;
    if (lease === undefined) return true;
    let holds: boolean;
    try {
      holds = await lease.holds();
    } catch (error) {
      // Unreadable means the database is away: no order could be made anyway. Wait.
      this.setState('lease-unreadable', error);
      this.holding = false;
      return false;
    }
    if (!holds) {
      this.setState('standby');
      this.holding = false;
      return false;
    }
    // Newly the one taking phone orders: answer again what the database says was made.
    if (!this.holding) this.needScan = true;
    this.holding = true;
    return true;
  }

  /** Every recent order the relay made gets its answer again (see the file comment). */
  private async scan(): Promise<void> {
    const o = this.options;
    const window = o.resendWindowMs ?? 12 * 3_600_000;
    let ids: string[];
    try {
      ids = await o.hub.relayedSince(new Date(o.clock.nowMs() - window));
    } catch (error) {
      o.log.warn({ err: error }, 'AI phone orders: could not look for unanswered orders');
      return;
    }
    this.needScan = false;
    const t = this.now();
    for (const id of ids)
      if (!this.pending.has(id) && !this.inFlight.has(id) && !this.acknowledged.has(id))
        this.pending.set(id, { kind: 'settle', attempts: 0, firstAt: t, nextAt: t });
  }

  /** Hold the pull only until the next retry is due. */
  private holdFor(): number {
    if (this.pending.size === 0) return this.holdSeconds;
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.pending.values()) next = Math.min(next, entry.nextAt);
    const seconds = Math.ceil((next - this.now()) / 1_000);
    return Math.max(0, Math.min(this.holdSeconds, seconds));
  }

  private later(id: string, work: Pending): void {
    const t = this.now();
    const before = this.pending.get(id);
    const attempts = (before?.attempts ?? 0) + 1;
    const delay = this.backoff[Math.min(attempts, this.backoff.length) - 1] ?? 10_000;
    this.pending.set(id, {
      ...work,
      attempts,
      firstAt: before?.firstAt ?? t,
      nextAt: t + delay,
    });
  }

  private async runDue(signal: AbortSignal): Promise<void> {
    const t = this.now();
    const due = [...this.pending.entries()].filter(
      ([id, e]) => e.nextAt <= t && !this.inFlight.has(id),
    );
    await Promise.all(
      due.map(async ([id, entry]) => {
        this.inFlight.add(id);
        try {
          if (entry.kind === 'claim') {
            if (t - entry.firstAt > (this.options.claimForMs ?? 10 * 60_000)) {
              this.pending.delete(id);
              this.options.log.warn(
                { orderId: id },
                'AI phone orders: a claim was never confirmed; the order was left to the service',
              );
              return;
            }
            await this.claimAndPlace(entry.order, signal);
          } else if (entry.kind === 'result') await this.send(id, entry.result, signal);
          else await this.settle(id, signal);
        } finally {
          this.inFlight.delete(id);
        }
      }),
    );
  }

  /** One row of the pull: claim, make, answer. */
  private async take(row: unknown, signal: AbortSignal): Promise<void> {
    const parsed = AiOrderForHubSchema.safeParse(row);
    if (!parsed.success) {
      // Unreadable: answer "no" at once when at least its id can be read, so the caller is
      // not left waiting; nothing is made.
      const id = z.object({ id: z.uuid() }).loose().safeParse(row).data?.id;
      this.options.log.warn({ orderId: id ?? null }, 'AI phone orders: an order was unreadable');
      if (id === undefined || this.inFlight.has(id) || this.pending.has(id)) return;
      this.inFlight.add(id);
      try {
        if ((await this.options.client.claim(id, signal)) === 'CLAIMED')
          await this.send(id, refused('HUB_CANNOT_TAKE_IT', CANNOT_TAKE), signal);
      } catch (error) {
        this.options.log.warn({ err: error, orderId: id }, 'AI phone orders: claim failed');
      } finally {
        this.inFlight.delete(id);
      }
      return;
    }
    const order = parsed.data;
    if (this.inFlight.has(order.id) || this.pending.has(order.id)) return;
    this.inFlight.add(order.id);
    try {
      await this.claimAndPlace(order, signal);
    } finally {
      this.inFlight.delete(order.id);
    }
  }

  private async claimAndPlace(order: AiOrderForHub, signal: AbortSignal): Promise<void> {
    let said: AiClaim;
    try {
      // Claim first: an order whose wait already ran out is never made here.
      said = await this.options.client.claim(order.id, signal);
    } catch (error) {
      // The claim may have reached the service: ask again soon (claiming twice is fine).
      if (!this.pending.has(order.id))
        this.options.log.warn(
          { err: error, orderId: order.id },
          'AI phone orders: claim unanswered; asking again',
        );
      this.later(order.id, { kind: 'claim', order });
      return;
    }
    this.pending.delete(order.id);
    if (said !== 'CLAIMED') return;
    let result: AiRelayResult | undefined;
    try {
      result = await this.place(order);
    } catch (error) {
      // Whether an order was made is not known (the database went away while writing).
      // Never answered blind: worked out again from the database when it is back.
      this.options.log.warn(
        { err: error, orderId: order.id },
        'AI phone orders: outcome unknown; will check',
      );
      this.later(order.id, { kind: 'settle' });
      return;
    }
    await this.send(order.id, result, signal);
  }

  /** Makes the order and decides the answer. Throws only when the outcome is unknown. */
  private async place(order: AiOrderForHub): Promise<AiRelayResult> {
    const hub = this.options.hub;
    const write = { started: false };
    let made: AiCreated;
    try {
      made = await hub.create(order, () => {
        write.started = true;
      });
    } catch (error) {
      const definite = refusalFor(error);
      if (definite !== undefined) return definite;
      this.options.log.warn(
        { err: error, orderId: order.id },
        'AI phone orders: the hub could not make an order',
      );
      // Failed before anything was written: certainly nothing on the POS.
      if (!write.started) return refused('HUB_CANNOT_TAKE_IT', CANNOT_TAKE);
      const existing = await hub.get(order.id);
      if (existing === undefined) return refused('HUB_CANNOT_TAKE_IT', CANNOT_TAKE);
      const answer = await this.fromDatabase(order.id);
      if (answer === undefined)
        throw new Error('made, but nothing can be answered for it', { cause: error });
      return answer;
    }
    // Judged on the order as it is now, not as it was made: another hub process may have
    // taken it back in between, and the caller must never hear "placed" about that.
    const now = (await hub.get(order.id)) ?? made.snapshot;
    const answer = await this.judge(now, order.externalOrderId, order.quotedTotalCents);
    if (answer === undefined) throw new Error('made, but nothing can be answered for it');
    return answer;
  }

  /**
   * The answer for an order the relay made, from its state:
   * - an untouched draft at the price the caller was read: PLACED;
   * - an untouched draft at another price (or with nothing to compare): taken back first,
   *   then REFUSED;
   * - taken back by the intake earlier: REFUSED again, with the same words;
   * - anything a person did (sent, cancelled, changed it): PLACED as it stands, since the
   *   shop has it.
   * Undefined: nothing can be answered (no record of the agent's id).
   */
  private async judge(
    snapshot: OrderSnapshot,
    externalOrderId: string | undefined,
    quoted: number | null,
  ): Promise<AiRelayResult | undefined> {
    const hub = this.options.hub;
    const total = snapshot.quote.ok ? snapshot.quote.totalCents : undefined;
    const why = (): AiRelayResult =>
      quoted !== null && total !== undefined && total !== quoted
        ? refused('PRICE_CHANGED', priceChangedMessage(total, quoted))
        : refused('HUB_CANNOT_TAKE_IT', CANNOT_TAKE);
    if (snapshot.fulfillmentStatus === 'DRAFT' && snapshot.revision === 1) {
      if (externalOrderId !== undefined && quoted !== null && total === quoted)
        return { outcome: 'PLACED', order: aiAnswer(snapshot, externalOrderId) };
      const reason =
        quoted !== null && total !== undefined && total !== quoted
          ? priceChangedReason(total, quoted)
          : NOT_CONFIRMED_REASON;
      try {
        await hub.takeBack(snapshot.id, snapshot.revision, reason);
        return why();
      } catch (error) {
        // The day closed under it: nobody can send it any more.
        if (dayClosed(error)) return why();
        if (!LOST_TO_STAFF.has(codeOf(error) ?? '')) throw error;
        const now = await hub.get(snapshot.id);
        if (now === undefined) throw error;
        snapshot = now;
      }
    }
    if (snapshot.fulfillmentStatus === 'CANCELLED' && (await hub.cancelledByRelay(snapshot.id)))
      return why();
    // A person has it (sent, cancelled or changed it): the shop has the order.
    if (externalOrderId === undefined) return undefined;
    return { outcome: 'PLACED', order: aiAnswer(snapshot, externalOrderId) };
  }

  /** The answer for a relayed order from the database alone (after a restart). */
  private async fromDatabase(id: string): Promise<AiRelayResult | undefined> {
    const hub = this.options.hub;
    const snapshot = await hub.get(id);
    if (snapshot?.createdBy.deviceId !== AI_RELAY_ACTOR.deviceId) return undefined;
    const saved = await hub.request(id);
    if (
      saved === undefined &&
      snapshot.fulfillmentStatus === 'DRAFT' &&
      snapshot.revision === 1 &&
      this.options.clock.nowMs() - Date.parse(snapshot.createdAt) < AI_RELAY_UNRECORDED_GRACE_MS
    )
      // Made moments ago by another process, perhaps: its record may still be on its way.
      throw new Error('a draft too new to judge without the record of its call');
    return this.judge(snapshot, saved?.externalOrderId, saved?.quotedTotalCents ?? null);
  }

  private async settle(id: string, signal: AbortSignal): Promise<void> {
    let answer: AiRelayResult | undefined;
    try {
      answer = await this.fromDatabase(id);
    } catch (error) {
      if (this.pending.get(id)?.attempts === 0)
        this.options.log.warn({ err: error, orderId: id }, 'AI phone orders: cannot check yet');
      this.later(id, { kind: 'settle' });
      return;
    }
    this.pending.delete(id);
    if (answer === undefined) {
      // A claimed order whose outcome was unknown and that the database does not hold: nothing
      // was made. Anything else here (a draft a person has, with no record of the call) stays
      // unanswered: the agent already said it could not be confirmed.
      if ((await this.options.hub.get(id).catch(() => null)) === undefined)
        await this.send(id, refused('HUB_CANNOT_TAKE_IT', CANNOT_TAKE), signal);
      return;
    }
    await this.send(id, answer, signal);
  }

  private async send(id: string, result: AiRelayResult, signal: AbortSignal): Promise<void> {
    let said: AiResultTaken;
    try {
      said = await this.options.client.result(id, result, signal);
    } catch (error) {
      // Lost reply or service away: the same result goes again (the service takes it twice).
      if (!this.pending.has(id))
        this.options.log.warn(
          { err: error, orderId: id },
          'AI phone orders: answer not confirmed; sending again',
        );
      this.later(id, { kind: 'result', result });
      return;
    }
    this.pending.delete(id);
    if (result.outcome === 'PLACED') this.totals.placed += 1;
    else this.totals.refused += 1;
    if (this.acknowledged.size >= 5_000) this.acknowledged.clear();
    this.acknowledged.add(id);
    // Logged once: the order leaves the retry list here.
    if (said === 'SETTLED')
      this.options.log.warn(
        { orderId: id },
        'AI phone orders: the ordering service already has another answer; not sent again',
      );
    if (said === 'REJECTED')
      this.options.log.warn(
        { orderId: id },
        'AI phone orders: the ordering service refused the answer; not sent again',
      );
  }
}

/** The hub's side of the intake, on the real order service and database. */
export function aiRelayHub(app: AiOrderHub, orders: OrderService, db: Db): AiRelayHub {
  const requests = new AiOrderRequestStore(db);
  return {
    create: (order, onWrite) =>
      createAiOrder(
        app,
        { by: 'relay', orderId: order.id, quotedTotalCents: order.quotedTotalCents },
        {
          externalOrderId: order.externalOrderId,
          caller: order.caller,
          fulfillment: order.fulfillment,
          cart: order.cart,
        },
        { onWrite },
      ),
    get: (id) => orders.get(id),
    request: async (id) => {
      const row = await requests.byOrderId(app.locationId, id);
      // A row with a key is an agent's own order on the hub's route, never a relayed one.
      return row?.keyId !== null
        ? undefined
        : { externalOrderId: row.externalOrderId, quotedTotalCents: row.quotedTotalCents ?? null };
    },
    takeBack: (id, revision, reason) =>
      orders.integrationChange(
        id,
        revision,
        AI_RELAY_ACTOR,
        () => [{ type: 'OrderCancelled', reason }],
        {},
        { evenIfTouched: false },
      ),
    cancelledByRelay: async (id) =>
      (await orders.events(id)).findLast((e) => e.event.type === 'OrderCancelled')?.deviceId ===
      AI_RELAY_ACTOR.deviceId,
    relayedSince: async (since) =>
      (
        await db
          .selectFrom('orders')
          .select('id')
          .where('location_id', '=', app.locationId)
          .where('created_device_id', '=', AI_RELAY_ACTOR.deviceId)
          .where('created_at', '>=', since)
          .orderBy('created_at')
          .limit(1_000)
          .execute()
      ).map((r) => r.id),
  };
}
