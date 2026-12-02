import {
  CARD_ATTENTION_WAIT_MS,
  CARD_READER_HELD_GRACE_MS,
  type CardAttentionItem,
  type CheckoutStatus,
} from '@cassidys/contracts';

/** Most urgent first: a manager acts on exceptions and held readers before slow payments. */
const RANK: Readonly<Record<CardAttentionItem['reason'], number>> = {
  EXCEPTION: 0,
  READER_HELD: 1,
  WAITING_LONG: 2,
  OPEN: 3,
};

/**
 * Why a card payment is on the manager's list (M6-T10a), or null when it does not
 * belong there (finished and the reader released, or released moments ago). Pure.
 */
export function attentionReason(
  status: CheckoutStatus,
  openedAt: Date,
  now: Date,
  /** When the attempt last changed state; for a finished attempt, when it finished. */
  changedAt: Date,
): CardAttentionItem['reason'] | null {
  if (status.exception !== null) return 'EXCEPTION';
  if (status.state !== 'RESERVED') {
    if (!status.readerHeld) return null;
    // Counted from when it finished, never from the last observation: recovery keeps
    // observing a stuck reader, which would push the grace forward forever.
    return now.getTime() - changedAt.getTime() >= CARD_READER_HELD_GRACE_MS ? 'READER_HELD' : null;
  }
  return now.getTime() - openedAt.getTime() >= CARD_ATTENTION_WAIT_MS ? 'WAITING_LONG' : 'OPEN';
}

/** Runs work over items with at most limit in flight, keeping input order. */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index] as T);
    }
  });
  await Promise.all(lanes);
  return out;
}

/** Most urgent first, then oldest first. */
export function sortAttention(items: CardAttentionItem[]): CardAttentionItem[] {
  return [...items].sort(
    (a, b) => RANK[a.reason] - RANK[b.reason] || a.openedAt.localeCompare(b.openedAt),
  );
}
