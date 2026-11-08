import { describe, expect, it } from 'vitest';
import { estimatePromise, type PromisePolicy } from '../src/time/promised-time';
import { replayOrder } from '../src/orders/reducer';

const policy: PromisePolicy = {
  baseMinutes: { PICKUP: 15, DELIVERY: 30, DINE_IN: 12, CATERING: 45 },
  minutesPerOpenOrder: 2,
  maxLoadMinutes: 30,
};
const now = new Date('2030-03-10T09:50:00Z');
describe('hub promised-time estimate', () => {
  it('rebuilds the accepted and revised estimate from audited order events', () => {
    const promise = estimatePromise({
      now,
      fulfillment: { type: 'PICKUP' },
      openOrders: 1,
      policy,
      timeZone: 'UTC',
    });
    const state = replayOrder([
      {
        type: 'OrderDrafted',
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      },
      { type: 'OrderSubmitted', promise },
      { type: 'OrderFired' },
    ]);
    expect(state.promise).toEqual(promise);
    const revised = { ...promise, promisedAt: '2030-03-10T11:00:00.000Z' };
    expect(
      replayOrder([
        {
          type: 'OrderDrafted',
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        },
        { type: 'OrderSubmitted', promise },
        { type: 'PromiseEstimated', promise: revised },
      ]).promise,
    ).toEqual(revised);
  });
  it.each([
    ['PICKUP', 15],
    ['DELIVERY', 30],
    ['DINE_IN', 12],
    ['CATERING', 45],
  ] as const)('uses the configured %s base and distinct active order load', (type, base) => {
    expect(
      estimatePromise({
        now,
        fulfillment: { type },
        openOrders: 3,
        policy,
        timeZone: 'America/Los_Angeles',
      }),
    ).toMatchObject({
      promisedAt: new Date(now.getTime() + (base + 6) * 60000).toISOString(),
      baseMinutes: base,
      loadMinutes: 6,
      openOrders: 3,
      basis: 'BASE_PLUS_LOAD',
    });
  });
  it('caps the load penalty and uses elapsed minutes across DST', () => {
    const result = estimatePromise({
      now,
      fulfillment: { type: 'PICKUP' },
      openOrders: 100,
      policy,
      timeZone: 'America/Los_Angeles',
    });
    expect(result.loadMinutes).toBe(30);
    expect(result.promisedAt).toBe('2030-03-10T10:35:00.000Z');
  });
  it('preserves an explicitly scheduled requested time regardless of load', () => {
    const at = '2030-03-11T01:30:00.000Z';
    expect(
      estimatePromise({
        now,
        fulfillment: { type: 'DELIVERY', scheduledAt: at },
        openOrders: 500,
        policy,
        timeZone: 'America/Los_Angeles',
      }),
    ).toMatchObject({ promisedAt: at, basis: 'SCHEDULED', loadMinutes: 0 });
  });
  it('permits a zero load factor and rejects invalid inputs instead of promising nonsense', () => {
    expect(
      estimatePromise({
        now,
        fulfillment: { type: 'PICKUP' },
        openOrders: 8,
        policy: { ...policy, minutesPerOpenOrder: 0 },
        timeZone: 'UTC',
      }).loadMinutes,
    ).toBe(0);
    for (const openOrders of [-1, 0.5, NaN, Infinity])
      expect(() =>
        estimatePromise({
          now,
          fulfillment: { type: 'PICKUP' },
          openOrders,
          policy,
          timeZone: 'UTC',
        }),
      ).toThrow();
    expect(() =>
      estimatePromise({
        now: new Date(NaN),
        fulfillment: { type: 'PICKUP' },
        openOrders: 0,
        policy,
        timeZone: 'UTC',
      }),
    ).toThrow();
    expect(() =>
      estimatePromise({
        now,
        fulfillment: { type: 'PICKUP' },
        openOrders: 0,
        policy: { ...policy, maxLoadMinutes: -1 },
        timeZone: 'UTC',
      }),
    ).toThrow();
  });
});
