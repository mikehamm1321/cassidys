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
 * orders still go out; a stuck order waits for a person.
 *
 * This module never computes money and never decides anything about an
 * order: it moves stored POSTs to the hub, with their original
 * Idempotency-Key, and records what the hub said.
 */

/** What a rejected `send` means for the drain. */
type Verdict =
  { kind: 'hubAway' } | { kind: 'alreadyApplied' } | { kind: 'refused'; error: OutboxError };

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
  if (api.status === 0 || api.status >= 500 || api.retryable === true) {
    return { kind: 'hubAway' };
  }
  const code = typeof api.code === 'string' ? api.code : 'UNKNOWN';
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

    const verdict = judge(entry, outcome.rejection, new Date().toISOString());
    switch (verdict.kind) {
      case 'hubAway':
        await store.recordAttempt(entry.id);
        report.hubAway = true;
        return report;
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
): (hooks?: DrainHooks) => Promise<DrainReport> {
  let running: Promise<DrainReport> | undefined;
  return (hooks = {}) => {
    if (running !== undefined) return running;
    const drain = runDrain(store, send, hooks).finally(() => {
      running = undefined;
    });
    running = drain;
    return drain;
  };
}
