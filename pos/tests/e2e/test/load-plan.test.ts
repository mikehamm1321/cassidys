import { describe, expect, it } from 'vitest';
import { coordinatesOf, addressFor, phoneFor, SHOP, ZONE_MILES } from '../src/load/geo';
import {
  makePlan,
  planCounts,
  PAYMENT_COUNTS,
  SPECIAL_COUNTS,
  SCHEDULED_LATER,
  SCHEDULED_TOMORROW,
  LUNCH_ORDERS,
  COUPON_ORDERS,
} from '../src/load/plan';
import { SimClock } from '../src/load/sim-clock';
import { nextFriday, zonedDate, zonedInstant } from '../src/load/when';

describe('the Friday-rush plan', () => {
  it('is the same plan for the same seed and a different one for another', () => {
    expect(makePlan(20261115)).toEqual(makePlan(20261115));
    expect(JSON.stringify(makePlan(1).orders)).not.toBe(JSON.stringify(makePlan(2).orders));
  });

  it('has the full mix with its fixed counts, whatever the seed (no order picked twice)', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const plan = makePlan(seed * 7919);
      const counts = planCounts(plan);
      expect(counts['orders']).toBe(250);
      expect(counts['source WEB']).toBe(10);
      expect(counts['source AI']).toBe(10);
      for (const t of ['PICKUP', 'DELIVERY', 'DINE_IN'])
        expect(counts[`type ${t}`]).toBeGreaterThan(20);
      expect(new Set(plan.orders.map((o) => o.terminal))).toEqual(new Set(['T1', 'T2', 'T3']));
      for (const [s, n] of Object.entries(SPECIAL_COUNTS)) expect(counts[`special ${s}`]).toBe(n);
      for (const [p, n] of Object.entries(PAYMENT_COUNTS)) expect(counts[`payment ${p}`]).toBe(n);
      expect(counts['scheduled later tonight']).toBe(SCHEDULED_LATER);
      expect(counts['scheduled tomorrow']).toBe(SCHEDULED_TOMORROW);
      expect(counts['lunch special']).toBe(LUNCH_ORDERS);
      expect(counts['coupon']).toBe(COUPON_ORDERS);
      expect(counts['half-and-half pizza']).toBeGreaterThan(10);
      // Note 11 (owner, 2026-11-25): a line added to a sent order needs no manager while it
      // is unpaid and a manager once a payment is on it; the rush plays both.
      const paidEdits = counts['special EDIT_AFTER_SEND paid first'] ?? 0;
      expect(paidEdits).toBeGreaterThan(0);
      expect(paidEdits).toBeLessThan(SPECIAL_COUNTS.EDIT_AFTER_SEND ?? 0);
    }
  });

  it('keeps the rules of the evening: lunch before 16:00, no phone agent during the cut, 150 an hour or more', () => {
    for (const seed of [1, 7, 20261115]) {
      const plan = makePlan(seed);
      const [cutFrom, cutTo] = plan.faults.internetCut;
      for (const o of plan.orders) {
        if (o.lunch) expect(o.at).toBeLessThan(25);
        if (o.source === 'AI') expect(o.at < cutFrom - 1 || o.at > cutTo + 1).toBe(true);
        if (o.source !== 'STAFF') expect(o.type).toBe('PICKUP');
      }
      const perHour = (plan.orders.length / plan.minutes) * 60;
      expect(perHour).toBeGreaterThanOrEqual(150);
    }
  });
});

describe('the synthetic places', () => {
  it('puts inside addresses within the circle and the far one outside', () => {
    const miles = (a: { latitude: number; longitude: number }) =>
      Math.hypot((a.latitude - SHOP.latitude) * 69, (a.longitude - SHOP.longitude) * 55.8);
    for (let i = 0; i < 60; i++) {
      const at = coordinatesOf(addressFor(i).line1);
      expect(at).toBeDefined();
      if (at) expect(miles(at)).toBeLessThan(ZONE_MILES - 1);
    }
    const far = coordinatesOf(addressFor(99, true).line1);
    expect(far && miles(far)).toBeGreaterThan(ZONE_MILES * 4);
    expect(coordinatesOf('1 Unknown Street')).toBeUndefined();
  });
  it('uses only 555-01xx numbers', () => {
    expect(phoneFor(0)).toBe('+18315550100');
    expect(phoneFor(99)).toBe('+18315550199');
    expect(() => phoneFor(100)).toThrow();
  });
});

describe('the shop clock', () => {
  it('runs faster than the wall clock, jumps forward only, and is rebuilt from its state', () => {
    let wall = 1_000;
    const c = new SimClock(
      { baseMs: 50_000, realBaseMs: 1_000, factor: 15, offsetMs: 0 },
      () => wall,
    );
    wall = 2_000;
    expect(c.nowMs()).toBe(65_000);
    c.jump(5_000);
    expect(c.nowMs()).toBe(70_000);
    expect(() => {
      c.jump(-1);
    }).toThrow();
    const copy = SimClock.fromEnv(c.toEnv());
    expect(copy.snapshot()).toEqual(c.snapshot());
    expect(c.wallMsUntil(100_000)).toBe(2_000);
  });
  it('picks a Friday at 15:30 in the shop zone, ahead of now', () => {
    const now = Date.parse('2026-11-16T01:52:00Z'); // Sunday evening, Pacific
    const at = nextFriday(now, '15:30', 'America/Los_Angeles', 3_600_000);
    expect(new Date(at).toISOString()).toBe('2026-11-20T23:30:00.000Z');
    expect(zonedDate(at, 'America/Los_Angeles')).toBe('2026-11-20');
    expect(new Date(zonedInstant('2026-07-10', '15:30', 'America/Los_Angeles')).toISOString()).toBe(
      '2026-07-10T22:30:00.000Z',
    );
  });
});
