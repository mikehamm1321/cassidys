import { OrderSnapshotSchema } from '@cassidys/contracts';
import { localFromSnapshot } from '../sync/localOrder';
import { hasInitialDelivery } from './initialDelivery';
import type {
  DrainHooks,
  DrainReport,
  OutboxEntry,
  OutboxError,
  OutboxSend,
  OutboxStore,
} from './types';

/**
 * Replays the outbox in `seq` order once the hub answers again.
 *
 * Order matters: a revise must land after its create and before its submit,
 * so the moment the hub stops answering the whole drain stops and the rest of
 * the queue waits for the next drain. A real refusal (a 4xx) marks that one
 * order stuck, and the rest of that order's entries are skipped, but other
 * orders still go out; a stuck order waits for a person. A 401/403 about the
 * session stops the drain like "hub away": the next sign-in sends the queue.
 *
 * A fault of the hub's own (backlog 6): a 5xx whose answer says `retryable: false` will
 * most likely fail the same way every time, so it must not hold the queue for ever. It is
 * tried `SERVER_FAULT_TRIES` times in all, the queue waiting behind it in between (in case
 * it was an upgrade in progress), and then that one order is stuck like a refusal. A 5xx
 * that says `retryable: true`, a 5xx without the hub's answer in it, a timeout or no
 * network at all is still "hub away": the queue waits, as long as it takes.
 *
 * This module never computes money and never decides anything about an
 * order: it moves stored POSTs to the hub, with their original
 * Idempotency-Key, and records what the hub said.
 */

/** Tries of one call that the hub fails with a fault of its own, before it is stuck. */
export const SERVER_FAULT_TRIES = 3;
/** The wait after the first and the second fault: three tries over about a minute. */
export const SERVER_FAULT_WAITS_MS: readonly number[] = [15_000, 45_000];

/** What a rejected `send` means for the drain. */
type Verdict =
  | { kind: 'hubAway' }
  | { kind: 'alreadyApplied' }
  /** The staff session ended or may not send this: the next sign-in tries again. */
  | { kind: 'signInNeeded' }
  | { kind: 'notAllowed'; message: string }
  | { kind: 'refused'; error: OutboxError }
  /** The hub answered 5xx and said trying again will not help. */
  | { kind: 'serverFault'; error: OutboxError };

interface ApiErrorLike {
  status: number;
  code?: unknown;
  message?: unknown;
  retryable?: unknown;
}

/** The app's `ApiError`, recognised by shape so this module stays free of React code. */
function asApiError(value: unknown): ApiErrorLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return typeof (value as { status?: unknown }).status === 'number'
    ? (value as ApiErrorLike)
    : undefined;
}

function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}

function judge(entry: OutboxEntry, rejection: unknown, at: string): Verdict {
  const api = asApiError(rejection);
  if (api === undefined) {
    return {
      kind: 'refused',
      error: { status: -1, code: 'CLIENT_ERROR', message: describe(rejection), at },
    };
  }
  const code = typeof api.code === 'string' ? api.code : 'UNKNOWN';
  if (api.status === 0 || api.retryable === true) return { kind: 'hubAway' };
  if (api.status >= 500) {
    // Only the hub's own answer can say "this will fail again". The app's request helper
    // names a 5xx without that answer (a proxy page, an empty body) `UNKNOWN`: hub away.
    if (api.retryable !== false || code === 'UNKNOWN') return { kind: 'hubAway' };
    const message = typeof api.message === 'string' ? api.message : describe(rejection);
    return { kind: 'serverFault', error: { status: api.status, code, message, at } };
  }
  // A session that ended while the hub was away is not the hub refusing the order (A7-01):
  // every entry would get the same answer, so the drain stops until someone signs in.
  // A wrong manager PIN or an approval that no longer holds is about this call: a refusal.
  if (api.status === 401 && code !== 'PIN_INVALID') return { kind: 'signInNeeded' };
  // This person may not send this change (a manager queued it). It waits for someone who
  // may, and only it: the orders behind it are other customers' food (review, 2026-11-19).
  if (api.status === 403 && code !== 'APPROVAL_NOT_VALID' && code !== 'OVERRIDE_DENIED') {
    return {
      kind: 'notAllowed',
      message: typeof api.message === 'string' ? api.message : describe(rejection),
    };
  }
  if (api.status === 409 && code === 'ORDER_EXISTS' && entry.kind === 'create') {
    // The hub already has the order from an earlier attempt whose answer was lost.
    return { kind: 'alreadyApplied' };
  }
  const message = typeof api.message === 'string' ? api.message : describe(rejection);
  return { kind: 'refused', error: { status: api.status, code, message, at } };
}

async function runDrain(
  store: OutboxStore,
  send: OutboxSend,
  hooks: DrainHooks,
  now: () => Date,
): Promise<DrainReport> {
  const report: DrainReport = { sent: [], stuck: [], hubAway: false };
  const stuckOrders = new Set<string>();

  for (const entry of await store.list()) {
    if (stuckOrders.has(entry.orderId)) continue;
    // The list may predate a live sender's acknowledgement/removal.
    if (!(await store.get(entry.id))) continue;
    if (hasInitialDelivery(store, entry.id)) {
      stuckOrders.add(entry.orderId);
      continue;
    }
    if (entry.lastError !== undefined) {
      // The hub refused this one for good earlier; a person has to act before
      // anything else for this order can go.
      stuckOrders.add(entry.orderId);
      continue;
    }
    if (
      entry.serverFault !== undefined &&
      Date.parse(entry.serverFault.retryAt) > now().getTime()
    ) {
      // The hub failed on this one a moment ago: wait before the next try, the queue with it.
      report.hubAway = true;
      report.retryAt = entry.serverFault.retryAt;
      return report;
    }

    let outcome: { ok: true; body: unknown } | { ok: false; rejection: unknown };
    try {
      outcome = { ok: true, body: await send(entry) };
    } catch (rejection) {
      outcome = { ok: false, rejection };
    }

    if (outcome.ok) {
      const snapshot = OrderSnapshotSchema.safeParse(outcome.body);
      const open = snapshot.success ? await store.loadOpenOrder() : undefined;
      // Save a final acknowledged order with queue removal, before a reload can lose the UI hook.
      await store.remove(
        entry.id,
        snapshot.success && snapshot.data.id === entry.orderId && open?.id === entry.orderId
          ? {
              order: localFromSnapshot(snapshot.data, open),
              expectedRevision: snapshot.data.revision,
            }
          : undefined,
      );
      report.sent.push(entry);
      hooks.onSent?.(entry, outcome.body);
      continue;
    }

    const at = now();
    const verdict = judge(entry, outcome.rejection, at.toISOString());
    switch (verdict.kind) {
      case 'serverFault': {
        const count = (entry.serverFault?.count ?? 0) + 1;
        if (count >= SERVER_FAULT_TRIES) {
          // The last try: stuck like a refusal, kept on the terminal; the queue moves on.
          await store.recordAttempt(entry.id, verdict.error, {
            count,
            retryAt: verdict.error.at,
          });
          stuckOrders.add(entry.orderId);
          report.stuck.push(entry);
          hooks.onStuck?.(entry, verdict.error);
          break;
        }
        const wait = SERVER_FAULT_WAITS_MS[count - 1] ?? SERVER_FAULT_WAITS_MS.at(-1) ?? 0;
        const retryAt = new Date(at.getTime() + wait).toISOString();
        await store.recordAttempt(entry.id, undefined, { count, retryAt });
        report.hubAway = true;
        report.retryAt = retryAt;
        return report;
      }
      case 'hubAway':
        await store.recordAttempt(entry.id);
        report.hubAway = true;
        return report;
      case 'signInNeeded':
        // Nothing recorded on the entry: the shell drains again when the session changes.
        report.signInNeeded = true;
        return report;
      case 'notAllowed':
        // Nothing recorded either, so the next person's sign-in tries it again. The rest of
        // this order waits behind it (its changes go in order); other orders go on.
        stuckOrders.add(entry.orderId);
        report.signInNeeded = true;
        (report.waiting ??= []).push({ orderId: entry.orderId, message: verdict.message });
        break;
      case 'alreadyApplied':
        await store.remove(entry.id);
        report.sent.push(entry);
        hooks.onSent?.(entry, undefined);
        break;
      case 'refused':
        await store.recordAttempt(entry.id, verdict.error);
        stuckOrders.add(entry.orderId);
        report.stuck.push(entry);
        hooks.onStuck?.(entry, verdict.error);
        break;
    }
  }
  return report;
}

/**
 * One drainer per store. Calling it while a drain is running returns the
 * running drain's promise, so two drains never interleave.
 */
export function createDrainer(
  store: OutboxStore,
  send: OutboxSend,
  now: () => Date = () => new Date(),
): (hooks?: DrainHooks) => Promise<DrainReport> {
  let running: Promise<DrainReport> | undefined;
  return (hooks = {}) => {
    if (running !== undefined) return running;
    const drain = runDrain(store, send, hooks, now).finally(() => {
      running = undefined;
    });
    running = drain;
    return drain;
  };
}
