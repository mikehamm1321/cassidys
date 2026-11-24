import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TakenPayment } from '../src/outbox/types';
import {
  TAKEN_ADVICE,
  canOpen,
  mergeTaken,
  takenBadge,
  takenFor,
  takenLine,
  takenState,
  withTaken,
  withoutTaken,
  type HubView,
} from '../src/payments/takenPayments';
import { forgetShopTimeZone, rememberShopTimeZone } from '../src/shell/shopTime';

/** R-76: the reminder of a payment taken while the hub was away. Pure parts. */
const cash: TakenPayment = {
  orderId: 'o-1',
  method: 'CASH',
  amountCents: 932,
  // 6:42 PM in the shop (America/Los_Angeles), whatever zone the test machine is in.
  takenAt: '2026-11-24T02:42:00.000Z',
  takenBy: 'Dana',
  items: ['Bread Sticks'],
};
const hub = (over: Partial<HubView> = {}): HubView => ({
  displayNumber: 7,
  fulfillmentStatus: 'IN_PRODUCTION',
  paymentStatus: 'UNPAID',
  ...over,
});

beforeEach(() => {
  rememberShopTimeZone('America/Los_Angeles');
});
afterEach(() => {
  forgetShopTimeZone();
});

describe('payments taken, not recorded (R-76)', () => {
  it('keeps one reminder per order: a second note for the same order replaces the first', () => {
    const credit: TakenPayment = { ...cash, method: 'CREDIT' };
    const other: TakenPayment = { ...cash, orderId: 'o-2' };
    const list = withTaken(withTaken(withTaken([], cash), other), credit);
    expect(list.map((t) => [t.orderId, t.method])).toEqual([
      ['o-2', 'CASH'],
      ['o-1', 'CREDIT'],
    ]);
    expect(takenFor(list, 'o-1')?.method).toBe('CREDIT');
    expect(withoutTaken(list, 'o-1').map((t) => t.orderId)).toEqual(['o-2']);
    expect(takenFor(withoutTaken(list, 'o-1'), 'o-1')).toBeUndefined();
  });

  it('a note made before the store was read is not lost when the stored ones arrive', () => {
    const stored: TakenPayment = { ...cash, orderId: 'o-old' };
    const fresh: TakenPayment = { ...cash, orderId: 'o-new' };
    const newer: TakenPayment = { ...stored, method: 'CREDIT' };
    expect(mergeTaken([stored], [fresh]).map((t) => t.orderId)).toEqual(['o-old', 'o-new']);
    expect(mergeTaken([stored], [newer]).map((t) => t.method)).toEqual(['CREDIT']);
    expect(mergeTaken([stored], [])).toEqual([stored]);
  });

  it('says how it was paid, how much, when in the shop`s time, who took it and what for', () => {
    expect(takenLine(cash)).toBe('Cash, $9.32, taken at 6:42 PM by Dana: Bread Sticks');
    // Once the hub has given the order a number, the line carries it.
    expect(takenLine(cash, hub())).toBe(
      'Cash, $9.32, taken at 6:42 PM by Dana, order #7: Bread Sticks',
    );
    expect(takenBadge(cash)).toBe('Cash taken, not recorded');
    expect(takenBadge({ ...cash, method: 'CREDIT' })).toBe('Credit taken, not recorded');
  });

  it('leaves out what it does not know, and never shows more than two items', () => {
    const bare: TakenPayment = { ...cash, amountCents: null, takenBy: '', items: [], takenAt: '?' };
    expect(takenLine(bare)).toBe('Cash');
    expect(takenLine(bare, hub({ displayNumber: null }))).toBe('Cash');
    const many = { ...cash, items: ['Bread Sticks', 'Large Pepperoni', '2 Liter', 'Wings'] };
    expect(takenLine(many)).toMatch(/: Bread Sticks, Large Pepperoni and 2 more$/);
  });

  it('stands where the order stands: waiting here, refused, or as the hub shows it', () => {
    const at = (where: Partial<Parameters<typeof takenState>[0]>) =>
      takenState({ waiting: false, refused: false, hub: undefined, ...where });
    expect(at({ waiting: true, hub: hub() })).toBe('waiting');
    // Refused wins: its waiting changes will never be sent.
    expect(at({ waiting: true, refused: true })).toBe('refused');
    expect(at({})).toBe('asking');
    expect(at({ hub: hub() })).toBe('owes');
    expect(at({ hub: hub({ paymentStatus: 'PARTIALLY_PAID' }) })).toBe('partPaid');
    expect(at({ hub: hub({ paymentStatus: 'PAID' }) })).toBe('paid');
    expect(at({ hub: hub({ paymentStatus: 'COMPED' }) })).toBe('noCharge');
    expect(at({ hub: hub({ paymentStatus: 'REFUNDED' }) })).toBe('check');
    expect(at({ hub: hub({ paymentStatus: 'DISPUTED' }) })).toBe('check');
    // A cancelled order says so, whatever its payment state.
    expect(at({ hub: hub({ fulfillmentStatus: 'CANCELLED', paymentStatus: 'PAID' }) })).toBe(
      'cancelled',
    );
  });

  it('offers to open the order only when the hub has it, and always says what to do', () => {
    expect(canOpen('waiting')).toBe(false);
    expect(canOpen('refused')).toBe(false);
    expect(canOpen('asking')).toBe(false);
    for (const state of ['owes', 'partPaid', 'paid', 'noCharge', 'cancelled', 'check'] as const)
      expect(canOpen(state)).toBe(true);
    expect(TAKEN_ADVICE.waiting).toMatch(/has not reached the hub yet/);
    expect(TAKEN_ADVICE.owes).toMatch(/Open it and record the payment/);
    expect(TAKEN_ADVICE.refused).toMatch(/Keep the money aside and tell a manager/);
    // Paid may be this payment, or a second one taken elsewhere: a person decides.
    expect(TAKEN_ADVICE.paid).toMatch(/If the customer has paid twice, give one payment back/);
    expect(TAKEN_ADVICE.noCharge).toMatch(/Give the money back/);
    expect(TAKEN_ADVICE.cancelled).toMatch(/Give the money back/);
  });
});
