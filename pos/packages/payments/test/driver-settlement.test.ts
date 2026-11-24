import { describe, expect, it } from 'vitest';
import {
  projectDriverSettlement,
  type DriverSettlementEntry,
  type DriverSettlementScope,
} from '../src/driver-settlement';

const scope: DriverSettlementScope = { locationId: 'shop', shiftId: 'shift', driverId: 'driver' };
let next = 0;
function entry(body: DriverSettlementEntry['movement']): DriverSettlementEntry {
  const id = `entry-${++next}`;
  return {
    ...scope,
    id,
    key: `key-${id}`,
    actorId: 'manager',
    deviceId: 'terminal',
    recordedAt: '2026-11-08T20:00:00Z',
    movement: body,
  };
}
const bank = () => entry({ type: 'BANK_ISSUED', drawerId: 'register', amountCents: 2000 });
const sale = (amountCents = 18000, paymentId = 'cash-payment') =>
  entry({ type: 'CASH_CAPTURED', paymentId, orderId: 'order', amountCents });
const tip = (amountCents = 3500) =>
  entry({ type: 'CARD_TIP_EARNED', paymentId: 'card-payment', orderId: 'card-order', amountCents });
const handIn = (amountCents: number) =>
  entry({ type: 'CASH_HANDED_IN', drawerId: 'register', amountCents });
const payout = (tipEntryId: string, amountCents: number) =>
  entry({
    type: 'CARD_TIP_PAID',
    drawerId: 'register',
    allocations: [{ tipEntryId, amountCents }],
  });
const reverse = (entryId: string) =>
  entry({ type: 'REVERSAL', entryId, reason: 'Manager corrected record' });

describe('driver settlement projection — prepared for H-PAY review', () => {
  it('records a manager-accepted shortage or overage without changing sales, drawer cash or tips', () => {
    for (const handed of [19500, 20500]) {
      const entries = [
        bank(),
        sale(),
        handIn(handed),
        entry({ type: 'CASH_TIPS_DECLARED', amountCents: 1200 }),
      ];
      const before = projectDriverSettlement(scope, entries);
      const variance = entry({
        type: 'VARIANCE_ACCEPTED',
        deltaCents: handed - 20000,
        reason: 'Manager reviewed counted cash and receipts',
      });
      expect(projectDriverSettlement(scope, [...entries, variance])).toMatchObject({
        cashBalanceCents: 0,
        declaredCashTipsCents: 1200,
        drawerChanges: before.drawerChanges,
      });
      expect(
        projectDriverSettlement(scope, [...entries, variance, reverse(variance.id)])
          .cashBalanceCents,
      ).toBe(before.cashBalanceCents);
      expect(() =>
        projectDriverSettlement(scope, [
          ...entries,
          entry({ type: 'VARIANCE_ACCEPTED', reason: 'Incorrect variance', deltaCents: 1 }),
        ]),
      ).toThrow();
      expect(() =>
        projectDriverSettlement(scope, [
          ...entries,
          entry({ type: 'VARIANCE_ACCEPTED', deltaCents: handed - 20000, reason: ' ' }),
        ]),
      ).toThrow();
    }
  });
  it('counts actual bank and cash captures, keeps cash tips, and pays card tips separately', () => {
    const earned = tip();
    const entries = [
      bank(),
      sale(),
      earned,
      entry({ type: 'CASH_TIPS_DECLARED', amountCents: 1200 }),
    ];
    const before = projectDriverSettlement(scope, entries, 19500);
    expect(before).toMatchObject({
      cashBalanceCents: 20000,
      cardTipsOwedCents: 3500,
      declaredCashTipsCents: 1200,
      countedCashCents: 19500,
      varianceCents: -500,
      drawerChanges: [{ drawerId: 'register', deltaCents: -2000 }],
    });
    const partial = projectDriverSettlement(scope, [
      ...entries,
      handIn(5000),
      payout(earned.id, 1000),
    ]);
    expect(partial).toMatchObject({
      cashBalanceCents: 15000,
      cardTipsOwedCents: 2500,
      countedCashCents: null,
      varianceCents: null,
    });
    const final = projectDriverSettlement(scope, [
      ...entries,
      handIn(20000),
      payout(earned.id, 3500),
    ]);
    expect(final).toMatchObject({
      cashBalanceCents: 0,
      cardTipsOwedCents: 0,
      declaredCashTipsCents: 1200,
      drawerChanges: [{ drawerId: 'register', deltaCents: 14500 }],
    });
    expect(entries).toHaveLength(4);
  });
  it('does not turn a bank declaration, delivery, unpaid order, or count into a cash receipt', () => {
    expect(projectDriverSettlement(scope, [], 2000)).toMatchObject({
      cashBalanceCents: 0,
      cardTipsOwedCents: 0,
      countedCashCents: 2000,
      varianceCents: 2000,
      drawerChanges: [],
    });
    const entries = [bank(), sale()];
    expect(projectDriverSettlement(scope, entries, 19500).cashBalanceCents).toBe(20000);
    expect(projectDriverSettlement(scope, [...entries, handIn(19500)])).toMatchObject({
      cashBalanceCents: 500,
      cardTipsOwedCents: 0,
    });
  });
  it('records overages without taking them from tips or silently forgiving the difference', () => {
    const entries = [bank(), sale(), tip(), handIn(20500)];
    expect(projectDriverSettlement(scope, entries, 0)).toMatchObject({
      cashBalanceCents: -500,
      cardTipsOwedCents: 3500,
      varianceCents: 500,
    });
  });
  it('supports partial card-tip allocations across payments and drawers', () => {
    const first = tip(2500),
      second = entry({
        type: 'CARD_TIP_EARNED',
        paymentId: 'other-payment',
        orderId: 'other-order',
        amountCents: 1000,
      });
    const paid = entry({
      type: 'CARD_TIP_PAID',
      drawerId: 'second-register',
      allocations: [
        { tipEntryId: first.id, amountCents: 1500 },
        { tipEntryId: second.id, amountCents: 1000 },
      ],
    });
    expect(projectDriverSettlement(scope, [bank(), first, second, paid])).toMatchObject({
      cashBalanceCents: 2000,
      cardTipsOwedCents: 1000,
      drawerChanges: [
        { drawerId: 'register', deltaCents: -2000 },
        { drawerId: 'second-register', deltaCents: -2500 },
      ],
      unpaidCardTips: [{ tipEntryId: first.id, remainingCents: 1000 }],
    });
  });
  it('reverses records by reference without mutating or deleting their history', () => {
    const earned = tip(),
      paid = payout(earned.id, 1000);
    const entries = [bank(), sale(), earned, paid, reverse(paid.id)];
    const copy = structuredClone(entries);
    expect(projectDriverSettlement(scope, entries)).toMatchObject({
      cashBalanceCents: 20000,
      cardTipsOwedCents: 3500,
    });
    expect(entries).toEqual(copy);
    expect(projectDriverSettlement(scope, [...entries, reverse(earned.id)])).toMatchObject({
      cardTipsOwedCents: 0,
    });
    const cash = sale();
    expect(projectDriverSettlement(scope, [bank(), cash, reverse(cash.id)])).toMatchObject({
      cashBalanceCents: 2000,
    });
  });
  it('refuses to reverse a tip that has paid allocations until the payout is reversed', () => {
    const earned = tip(),
      paid = payout(earned.id, 1000);
    expect(() => projectDriverSettlement(scope, [earned, paid, reverse(earned.id)])).toThrow(
      'TIP_ALREADY_PAID',
    );
  });
  it('refuses duplicate captures, tips, entry ids and command keys instead of double counting', () => {
    const cash = sale(),
      earned = tip();
    expect(() => projectDriverSettlement(scope, [cash, cash])).toThrow('DUPLICATE_ENTRY');
    expect(() =>
      projectDriverSettlement(scope, [cash, { ...sale(1000, 'another'), key: cash.key }]),
    ).toThrow('DUPLICATE_KEY');
    expect(() => projectDriverSettlement(scope, [cash, sale()])).toThrow('DUPLICATE_PAYMENT');
    expect(() => projectDriverSettlement(scope, [earned, tip()])).toThrow('DUPLICATE_PAYMENT');
    expect(() => projectDriverSettlement(scope, [cash, reverse(cash.id), sale()])).toThrow(
      'DUPLICATE_PAYMENT',
    );
  });
  it('rejects duplicate, missing, reversed and excessive tip allocations', () => {
    const earned = tip();
    expect(() => projectDriverSettlement(scope, [earned, payout(earned.id, 3501)])).toThrow(
      'TIP_OVERPAID',
    );
    expect(() =>
      projectDriverSettlement(scope, [earned, payout(earned.id, 2000), payout(earned.id, 1501)]),
    ).toThrow('TIP_OVERPAID');
    expect(() => projectDriverSettlement(scope, [payout('missing', 100)])).toThrow('TIP_NOT_FOUND');
    expect(() =>
      projectDriverSettlement(scope, [earned, reverse(earned.id), payout(earned.id, 100)]),
    ).toThrow('TIP_NOT_FOUND');
    expect(() =>
      projectDriverSettlement(scope, [
        earned,
        entry({
          type: 'CARD_TIP_PAID',
          drawerId: 'register',
          allocations: [
            { tipEntryId: earned.id, amountCents: 100 },
            { tipEntryId: earned.id, amountCents: 100 },
          ],
        }),
      ]),
    ).toThrow('DUPLICATE_ALLOCATION');
    expect(() =>
      projectDriverSettlement(scope, [
        entry({ type: 'CARD_TIP_PAID', drawerId: 'register', allocations: [] }),
      ]),
    ).toThrow('EMPTY_ALLOCATION');
  });
  it.each(['locationId', 'shiftId', 'driverId'] as const)(
    'rejects cross-scope %s facts',
    (field) => {
      expect(() => projectDriverSettlement(scope, [{ ...bank(), [field]: 'foreign' }])).toThrow(
        'SCOPE_MISMATCH',
      );
    },
  );
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid movement cents %s',
    (amountCents) => {
      expect(() => projectDriverSettlement(scope, [sale(amountCents)])).toThrow();
    },
  );
  it('checks totals, allocations and count arithmetic for safe-integer overflow', () => {
    expect(() => projectDriverSettlement(scope, [sale(Number.MAX_SAFE_INTEGER), bank()])).toThrow(
      'add exceeds the safe integer range',
    );
    expect(() => projectDriverSettlement(scope, [sale(Number.MAX_SAFE_INTEGER)], -1)).toThrow();
    expect(() => projectDriverSettlement(scope, [], 1.5)).toThrow();
    expect(() => projectDriverSettlement(scope, [], Infinity)).toThrow();
    const large = tip(Number.MAX_SAFE_INTEGER);
    const extra = entry({
      type: 'CARD_TIP_EARNED',
      paymentId: 'extra-tip',
      orderId: 'extra-order',
      amountCents: 1,
    });
    expect(() => projectDriverSettlement(scope, [large, extra])).toThrow(
      'add exceeds the safe integer range',
    );
    expect(() =>
      projectDriverSettlement(scope, [
        large,
        extra,
        entry({
          type: 'CARD_TIP_PAID',
          drawerId: 'register',
          allocations: [
            { tipEntryId: large.id, amountCents: Number.MAX_SAFE_INTEGER },
            { tipEntryId: extra.id, amountCents: 1 },
          ],
        }),
      ]),
    ).toThrow('add exceeds the safe integer range');
    expect(() => projectDriverSettlement(scope, [handIn(Number.MAX_SAFE_INTEGER)], 1)).toThrow(
      'subtract exceeds the safe integer range',
    );
  });
  it('requires audit references and validates tip allocation cents too', () => {
    expect(() => projectDriverSettlement({ ...scope, locationId: '' }, [])).toThrow(
      'REFERENCE_REQUIRED',
    );
    for (const field of ['id', 'key', 'actorId', 'deviceId'] as const)
      expect(() => projectDriverSettlement(scope, [{ ...bank(), [field]: ' ' }])).toThrow(
        'REFERENCE_REQUIRED',
      );
    expect(() => projectDriverSettlement(scope, [{ ...bank(), recordedAt: 'invalid' }])).toThrow(
      'INVALID_TIMESTAMP',
    );
    expect(() =>
      projectDriverSettlement(scope, [
        entry({ type: 'BANK_ISSUED', drawerId: '', amountCents: 2000 }),
      ]),
    ).toThrow('REFERENCE_REQUIRED');
    const earned = tip();
    for (const amount of [0, -1, 1.5, Infinity])
      expect(() => projectDriverSettlement(scope, [earned, payout(earned.id, amount)])).toThrow();
  });
  it('rebuilds identically from a fresh copy and treats tip declarations as additional amounts', () => {
    const first = entry({ type: 'CASH_TIPS_DECLARED', amountCents: 1000 });
    const second = entry({ type: 'CASH_TIPS_DECLARED', amountCents: 500 });
    const facts = [bank(), sale(), first, second];
    expect(projectDriverSettlement(scope, facts)).toEqual(
      projectDriverSettlement(scope, structuredClone(facts)),
    );
    expect(projectDriverSettlement(scope, facts).declaredCashTipsCents).toBe(1500);
    expect(
      projectDriverSettlement(scope, [...facts, reverse(first.id)]).declaredCashTipsCents,
    ).toBe(500);
  });
  it('rejects unknown, duplicate or chained reversals and requires an audit reason', () => {
    const issued = bank(),
      reversed = reverse(issued.id);
    expect(() => projectDriverSettlement(scope, [reverse('missing')])).toThrow(
      'REVERSAL_NOT_FOUND',
    );
    expect(() => projectDriverSettlement(scope, [issued, reversed, reverse(issued.id)])).toThrow(
      'ALREADY_REVERSED',
    );
    expect(() => projectDriverSettlement(scope, [issued, reversed, reverse(reversed.id)])).toThrow(
      'REVERSAL_OF_REVERSAL',
    );
    expect(() =>
      projectDriverSettlement(scope, [
        issued,
        entry({ type: 'REVERSAL', entryId: issued.id, reason: ' ' }),
      ]),
    ).toThrow('REASON_REQUIRED');
  });
});

describe('a $0 bank (Q-82, owner 2026-11-22)', () => {
  it('is a recorded bank that moves no cash; a $0 hand-in is still refused', () => {
    const zero = entry({ type: 'BANK_ISSUED', drawerId: 'register', amountCents: 0 });
    expect(projectDriverSettlement(scope, [zero, sale(1000)])).toMatchObject({
      cashBalanceCents: 1000,
    });
    expect(() => projectDriverSettlement(scope, [zero, handIn(0)])).toThrow(
      'POSITIVE_CENTS_REQUIRED',
    );
    expect(() =>
      projectDriverSettlement(scope, [
        entry({ type: 'BANK_ISSUED', drawerId: 'register', amountCents: -1 }),
      ]),
    ).toThrow('POSITIVE_CENTS_REQUIRED');
  });

  // Q-89 (owner, 2026-11-23): money given back while the driver still holds the cash comes
  // off what the driver hands in.
  describe('cash returned to a customer out of what the driver holds (Q-89)', () => {
    const returned = (amountCents: number, paymentId = 'cash-payment') =>
      entry({ type: 'CASH_RETURNED', paymentId, orderId: 'order', amountCents });

    it('lowers what the driver owes by exactly that much, and touches no drawer and no tip', () => {
      const earned = tip();
      const before = projectDriverSettlement(scope, [bank(), sale(18000), earned]);
      const after = projectDriverSettlement(scope, [bank(), sale(18000), earned, returned(2500)]);
      expect(before.cashBalanceCents).toBe(20000);
      expect(after.cashBalanceCents).toBe(17500);
      expect(after.drawerChanges).toEqual(before.drawerChanges);
      expect(after.cardTipsOwedCents).toBe(before.cardTipsOwedCents);
      expect(after.declaredCashTipsCents).toBe(before.declaredCashTipsCents);
      // In parts, up to the whole payment and no further.
      expect(
        projectDriverSettlement(scope, [bank(), sale(18000), returned(2500), returned(15500)])
          .cashBalanceCents,
      ).toBe(2000);
    });

    it('refuses more than that payment brought in, a payment this driver never took, and a zero', () => {
      expect(() => projectDriverSettlement(scope, [bank(), sale(18000), returned(18001)])).toThrow(
        'RETURN_EXCEEDS_CAPTURE',
      );
      expect(() =>
        projectDriverSettlement(scope, [bank(), sale(18000), returned(10000), returned(8001)]),
      ).toThrow('RETURN_EXCEEDS_CAPTURE');
      // The other payment's room is its own.
      expect(() =>
        projectDriverSettlement(scope, [
          sale(1000, 'small'),
          sale(9000, 'large'),
          returned(1001, 'small'),
        ]),
      ).toThrow('RETURN_EXCEEDS_CAPTURE');
      expect(() => projectDriverSettlement(scope, [bank(), returned(100, 'unknown')])).toThrow(
        'RETURN_WITHOUT_CAPTURE',
      );
      // A card tip is not cash the driver holds for the shop.
      expect(() => projectDriverSettlement(scope, [tip(), returned(100, 'card-payment')])).toThrow(
        'RETURN_WITHOUT_CAPTURE',
      );
      expect(() => projectDriverSettlement(scope, [sale(), returned(0)])).toThrow(
        'POSITIVE_CENTS_REQUIRED',
      );
    });

    it('a capture cannot be taken back once money from it was returned', () => {
      const captured = sale(18000);
      expect(() =>
        projectDriverSettlement(scope, [captured, returned(2500), reverse(captured.id)]),
      ).toThrow('RETURN_EXCEEDS_CAPTURE');
    });

    it('a settlement after it expects that much less: the difference is not a shortage', () => {
      const entries = [bank(), sale(18000), returned(2500)];
      // The driver hands in what is left: the bank and the sale less the money given back.
      expect(projectDriverSettlement(scope, [...entries, handIn(17500)]).cashBalanceCents).toBe(0);
      expect(projectDriverSettlement(scope, entries, 17500).varianceCents).toBe(0);
    });
  });
});
