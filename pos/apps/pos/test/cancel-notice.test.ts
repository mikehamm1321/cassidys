import { describe, expect, it } from 'vitest';
import type { OrderTenders } from '@cassidys/contracts';
import { cancelNotice, returnedOnCancel } from '../src/order/cancelNotice';

/** Note 5 (owner, 2026-11-25): what the hub took back on a cancel, and the one notice. */
const p = (
  paymentId: string,
  tender: OrderTenders['payments'][number]['tender'],
  amountCents: number,
  undone: boolean,
): OrderTenders['payments'][number] => ({
  paymentId,
  tender,
  originalTender: tender,
  amountCents,
  corrections: [],
  recordedAt: '2026-11-25T19:00:00.000Z',
  recordedBy: 'Sam',
  undone,
  canUndo: !undone,
  refunds: [],
  refundedCents: 0,
  canRefund: false,
});
const list = (payments: OrderTenders['payments']): OrderTenders => ({
  payments,
  dueCents: 0,
  orderRevision: 3,
});

const A = '019a4b2c-0000-7000-8000-0000000000a1';
const B = '019a4b2c-0000-7000-8000-0000000000a2';
const C = '019a4b2c-0000-7000-8000-0000000000a3';
const D = '019a4b2c-0000-7000-8000-0000000000a4';

describe('the notice after a cancel (note 5)', () => {
  it('counts only what the cancel took back: not an earlier undo, not driver cash it left', () => {
    const before = list([
      p(A, 'CASH', 500, false),
      p(B, 'CREDIT', 432, false),
      p(C, 'CASH', 999, true), // undone earlier (wrong button)
      p(D, 'DRIVER_CASH', 700, false), // the hub does not take this back
    ]);
    const after = list([
      p(A, 'CASH', 500, true),
      p(B, 'CREDIT', 432, true),
      p(C, 'CASH', 999, true),
      p(D, 'DRIVER_CASH', 700, false),
    ]);
    expect(returnedOnCancel(before, after)).toEqual({ cashCents: 500, creditCents: 432 });
  });

  it('says what to hand back, one line per kind; nothing when nothing went back', () => {
    expect(cancelNotice('#2', { cashCents: 8204, creditCents: 0 })).toEqual({
      title: 'Order #2 cancelled.',
      lines: ['Give back $82.04 cash.'],
    });
    expect(cancelNotice('#2', { cashCents: 0, creditCents: 8204 })?.lines).toEqual([
      'Refund $82.04 on the card terminal.',
    ]);
    expect(cancelNotice('#2', { cashCents: 0, creditCents: 0 })).toBeNull();
  });
});
