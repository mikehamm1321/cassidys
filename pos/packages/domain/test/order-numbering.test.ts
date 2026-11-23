import { describe, expect, it } from 'vitest';
import {
  deliveryOrderLabel,
  numberingDecision,
  orderLabel,
  promisedTime,
} from '../src/orders/numbering';

/**
 * Q-79 (owner, 2026-11-22): an order belongs to the business day it is made on and takes its
 * number from that day's counter. Watsonville (America/Los_Angeles), cutoff 04:00.
 */
const shop = { timeZone: 'America/Los_Angeles', cutoff: '04:00' };
// Thursday 19 November 2026, 2:00 PM local.
const thursday = new Date('2026-11-19T22:00:00.000Z');
// Saturday 21 November 2026, 6:00 PM local.
const saturdaySix = '2026-11-22T02:00:00.000Z';

describe('numberingDecision (Q-79)', () => {
  it('an order for now is numbered on today', () => {
    expect(
      numberingDecision(
        { fulfillmentStatus: 'ACCEPTED', displayNumber: null, scheduledAt: undefined },
        thursday,
        shop,
      ),
    ).toEqual({ kind: 'NUMBER', businessDate: '2026-11-19' });
  });

  it('an order for later the same business day is numbered at once', () => {
    expect(
      numberingDecision(
        // Thursday 9:00 PM.
        { fulfillmentStatus: 'ACCEPTED', displayNumber: null, scheduledAt: '2026-11-20T05:00:00Z' },
        thursday,
        shop,
      ),
    ).toEqual({ kind: 'NUMBER', businessDate: '2026-11-19' });
  });

  it('after midnight but before the 04:00 cutoff is still the same business day', () => {
    expect(
      numberingDecision(
        // Friday 1:30 AM local belongs to Thursday.
        { fulfillmentStatus: 'ACCEPTED', displayNumber: null, scheduledAt: '2026-11-20T09:30:00Z' },
        thursday,
        shop,
      ),
    ).toEqual({ kind: 'NUMBER', businessDate: '2026-11-19' });
  });

  it('an order for a later business day waits for its day', () => {
    expect(
      numberingDecision(
        { fulfillmentStatus: 'ACCEPTED', displayNumber: null, scheduledAt: saturdaySix },
        thursday,
        shop,
      ),
    ).toEqual({ kind: 'WAIT' });
  });

  it('an order for a later day that is started now is made today, so numbered today', () => {
    expect(
      numberingDecision(
        { fulfillmentStatus: 'IN_PRODUCTION', displayNumber: null, scheduledAt: saturdaySix },
        thursday,
        shop,
      ),
    ).toEqual({ kind: 'NUMBER', businessDate: '2026-11-19' });
  });

  it('a draft and a cancelled order never take a number', () => {
    for (const fulfillmentStatus of ['DRAFT', 'CANCELLED'] as const)
      expect(
        numberingDecision(
          { fulfillmentStatus, displayNumber: null, scheduledAt: undefined },
          thursday,
          shop,
        ),
      ).toEqual({ kind: 'KEEP' });
  });

  it('a numbered order keeps its number, even moved to a later day', () => {
    expect(
      numberingDecision(
        { fulfillmentStatus: 'ACCEPTED', displayNumber: 4, scheduledAt: saturdaySix },
        thursday,
        shop,
      ),
    ).toEqual({ kind: 'KEEP' });
  });
});

describe('orderLabel', () => {
  it('is the number when there is one', () => {
    expect(
      orderLabel({ displayNumber: 57, scheduledAt: saturdaySix, customerName: 'Dana' }, shop),
    ).toBe('#57');
  });

  it('without a number: the day, the time and the customer', () => {
    expect(
      orderLabel({ displayNumber: null, scheduledAt: saturdaySix, customerName: 'Dana' }, shop),
    ).toBe('Sat 6:00 PM · Dana');
    expect(orderLabel({ displayNumber: null, scheduledAt: saturdaySix }, shop)).toBe('Sat 6:00 PM');
    expect(orderLabel({ displayNumber: null, scheduledAt: null, customerName: 'Dana' }, shop)).toBe(
      'Dana',
    );
    expect(orderLabel({ displayNumber: null, scheduledAt: null }, shop)).toBe('—');
  });

  it('the long form names the date, as a receipt does', () => {
    expect(
      orderLabel({ displayNumber: null, scheduledAt: saturdaySix }, shop, { long: true }),
    ).toBe('Order for Sat Nov 21, 6:00 PM');
  });
});

// R-90: dispatch and the driver's phone named an order without a number by six letters of
// its id ("Order 3f9a2c"). They now say what the terminal says.
describe('deliveryOrderLabel and promisedTime (R-90)', () => {
  const order = (over: Partial<Parameters<typeof deliveryOrderLabel>[0]> = {}) => ({
    displayNumber: null,
    promisedAt: saturdaySix,
    customer: { name: 'Dana' },
    ...over,
  });

  it('is the number when there is one, as on the terminal', () => {
    expect(deliveryOrderLabel(order({ displayNumber: 57 }), shop)).toBe('#57');
  });

  it('without a number: when it is promised and who it is for, never part of its id', () => {
    expect(deliveryOrderLabel(order(), shop)).toBe('Sat 6:00 PM · Dana');
    expect(deliveryOrderLabel(order({ promisedAt: null }), shop)).toBe('Dana');
    expect(deliveryOrderLabel(order({ customer: null }), shop)).toBe('Sat 6:00 PM');
    expect(deliveryOrderLabel(order({ promisedAt: null, customer: null }), shop)).toBe(
      'Order without a number',
    );
  });

  it('a promised time reads as a clock time today, with its day when it is another day', () => {
    // Saturday 21 November, 5:10 PM local: the promise is 50 minutes away, today.
    const saturdayFive = new Date('2026-11-22T01:10:00.000Z');
    expect(promisedTime(saturdaySix, saturdayFive, shop)).toBe('6:00 PM');
    expect(promisedTime(saturdaySix, thursday, shop)).toBe('Sat 6:00 PM');
    // Never seconds, never a date with slashes.
    expect(promisedTime('2026-11-22T02:08:07.000Z', saturdayFive, shop)).toBe('6:08 PM');
    expect(promisedTime('not a time', saturdayFive, shop)).toBe('');
  });
});
