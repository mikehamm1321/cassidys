import { describe, expect, it } from 'vitest';
import {
  CARD_ATTENTION_WAIT_MS,
  CARD_READER_HELD_GRACE_MS,
  type CardAttentionItem,
  type CheckoutStatus,
} from '@cassidys/contracts';
import { attentionReason, mapLimited, sortAttention } from '../src/payments/attention';

const base: CheckoutStatus = {
  attemptId: '019a4b2c-0000-7000-8000-0000000000bb',
  orderId: '019a4b2c-0000-7000-8000-0000000000aa',
  state: 'RESERVED',
  phase: 'WAITING',
  presentations: 1,
  generation: 1,
  baseCents: 2189,
  tipCents: 0,
  cancelRequested: false,
  readerHeld: true,
  canRetry: false,
  canCancel: true,
  exception: null,
  lastObservedAt: null,
};
const opened = new Date('2026-11-11T19:00:00.000Z');
const at = (ms: number) => new Date(opened.getTime() + ms);

describe('card attention reasons (M6-T10a)', () => {
  it('lists exceptions first, then held readers, then long waits, then open payments', () => {
    expect(
      attentionReason({ ...base, exception: 'RECONCILE_REQUIRED' }, opened, at(0), opened),
    ).toBe('EXCEPTION');
    // An exception wins even on a finished attempt.
    expect(
      attentionReason(
        { ...base, state: 'CAPTURED', exception: 'CAPTURE_NOT_APPLIED' },
        opened,
        at(0),
        opened,
      ),
    ).toBe('EXCEPTION');
    // Finished but still holding the reader: listed only after the grace period, counted
    // from when it finished. Recovery keeps observing a stuck reader, so a fresh
    // lastObservedAt must not keep it off the list. A released reader is never listed.
    const finishedAt = at(10_000);
    const stuck = (now: Date) => ({
      ...base,
      state: 'CANCELLED' as const,
      lastObservedAt: new Date(now.getTime() - 1_000).toISOString(),
    });
    const later = at(10_000 + CARD_READER_HELD_GRACE_MS);
    const early = at(10_000 + CARD_READER_HELD_GRACE_MS - 1);
    expect(attentionReason(stuck(early), opened, early, finishedAt)).toBeNull();
    expect(attentionReason(stuck(later), opened, later, finishedAt)).toBe('READER_HELD');
    expect(
      attentionReason(
        { ...stuck(later), readerHeld: false },
        opened,
        at(10 * CARD_ATTENTION_WAIT_MS),
        finishedAt,
      ),
    ).toBeNull();
    expect(attentionReason(base, opened, at(CARD_ATTENTION_WAIT_MS - 1), opened)).toBe('OPEN');
    expect(attentionReason(base, opened, at(CARD_ATTENTION_WAIT_MS), opened)).toBe('WAITING_LONG');
  });

  it('sorts by urgency, then oldest first', () => {
    const item = (reason: CardAttentionItem['reason'], openedAt: string): CardAttentionItem => ({
      reason,
      status: base,
      displayNumber: null,
      openedAt,
    });
    const sorted = sortAttention([
      item('OPEN', '2026-11-11T19:00:00.000Z'),
      item('WAITING_LONG', '2026-11-11T18:50:00.000Z'),
      item('EXCEPTION', '2026-11-11T19:05:00.000Z'),
      item('EXCEPTION', '2026-11-11T18:40:00.000Z'),
      item('READER_HELD', '2026-11-11T19:01:00.000Z'),
    ]);
    expect(sorted.map((i) => `${i.reason}@${i.openedAt.slice(11, 16)}`)).toEqual([
      'EXCEPTION@18:40',
      'EXCEPTION@19:05',
      'READER_HELD@19:01',
      'WAITING_LONG@18:50',
      'OPEN@19:00',
    ]);
  });

  it('reads with bounded concurrency and keeps the input order', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimited([5, 1, 4, 2, 3], 2, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, n));
      inFlight -= 1;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
    expect(await mapLimited([], 4, () => Promise.resolve(1))).toEqual([]);
  });
});
