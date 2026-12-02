import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  milesApartText,
  straightLineMeters,
  suggestRoutes,
  type RouteOrder,
  type RoutePosition,
  type RouteSuggestSettings,
  type SuggestedRun,
} from '../src/delivery/route-suggest';

/**
 * M5-T13 fixtures. Every position is laid out on a km grid around the shop and every expected
 * run was worked out by hand (straight-line distances, Pythagoras on the grid) before the code
 * ran. Near the equator one km of latitude or longitude is the same, so the grid is flat to
 * well under a meter at these sizes. Defaults: 3 stops, 2 km spread, 6 minutes wait.
 */
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const shop: RoutePosition = { latitude: 0, longitude: 0 };
const grid = (northKm: number, eastKm: number, from: RoutePosition = shop): RoutePosition => ({
  latitude: from.latitude + northKm / KM_PER_DEGREE,
  longitude: from.longitude + eastKm / KM_PER_DEGREE,
});
const now = new Date('2026-11-10T20:00:00Z');
const time = (hhmm: string) => new Date(`2026-11-10T${hhmm}:00Z`);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function order(
  n: number,
  position: RoutePosition | null,
  extra: Partial<Omit<RouteOrder, 'id' | 'displayNumber' | 'position'>> = {},
): RouteOrder {
  return {
    id: id(n),
    displayNumber: n,
    position,
    promisedAt: time('20:30'),
    placedAt: time('19:40'),
    ready: true,
    readyAt: null,
    ...extra,
  };
}
const defaults: RouteSuggestSettings = { maxStops: 3, maxSpreadMeters: 2000, maxWaitMinutes: 6 };
const run = (orders: RouteOrder[], settings: Partial<RouteSuggestSettings> = {}, from = shop) =>
  suggestRoutes({ shop: from, orders, settings: { ...defaults, ...settings }, now });
const numberOf = new Map<string, number>();
for (let n = 0; n < 100; n++) numberOf.set(id(n), n);
const brief = (runs: SuggestedRun[]) =>
  runs.map((r) => ({
    kind: r.kind,
    stops: r.orderIds.map((o) => numberOf.get(o)),
    spread: r.spreadMeters,
    wait: r.waitMinutes,
    reason: r.reason,
  }));
const alone = (n: number) => ({
  kind: 'ALONE',
  stops: [n],
  spread: 0,
  wait: 0,
  reason: 'nothing else close in the same direction',
});

describe('route suggestion fixtures (hand-worked)', () => {
  it('1: no waiting orders gives no suggestions', () => {
    expect(run([])).toEqual([]);
  });

  it('2: one order goes alone', () => {
    expect(brief(run([order(1, grid(1, 0))]))).toEqual([alone(1)]);
  });

  it('3: opposite directions are never grouped, even 1 km apart', () => {
    // N 0.5 km and S 0.5 km: apart 1.0 km (within 2 km), but 1.0^2 > 0.5^2 + 0.5^2.
    expect(brief(run([order(1, grid(0.5, 0)), order(2, grid(-0.5, 0))]))).toEqual([
      alone(1),
      alone(2),
    ]);
  });

  it('4: two orders in the same direction go together, nearer first', () => {
    // #1 (1, 0) is 1.000 km out, #2 (1, 0.8) is 1.281 km out; apart 0.8 km.
    // Drive #1 then #2: 1.000 + 0.8 = 1.800; #2 then #1: 1.281 + 0.8 = 2.081.
    expect(brief(run([order(2, grid(1, 0.8)), order(1, grid(1, 0))]))).toEqual([
      {
        kind: 'RUN',
        stops: [1, 2],
        spread: 800,
        wait: 0,
        reason: 'same direction, 0.5 miles apart',
      },
    ]);
  });

  it('5: a stop behind the shop is a different direction even when close', () => {
    // #1 (1, 0) and #2 (-0.2, 1.0): apart sqrt(1.2^2 + 1^2) = 1.562 km, within 2 km.
    // From the shop 1.000 and 1.020 km: 1.562^2 = 2.440 > 1.000 + 1.040 = 2.040.
    expect(brief(run([order(1, grid(1, 0)), order(2, grid(-0.2, 1))]))).toEqual([
      alone(1),
      alone(2),
    ]);
  });

  it('6: same direction but farther apart than the limit stays separate, until the limit grows', () => {
    // #1 (1, 0), #2 (3.5, 0): apart 2.5 km.
    const orders = [order(1, grid(1, 0)), order(2, grid(3.5, 0))];
    expect(brief(run(orders))).toEqual([alone(1), alone(2)]);
    expect(brief(run(orders, { maxSpreadMeters: 3000 }))).toEqual([
      {
        kind: 'RUN',
        stops: [1, 2],
        spread: 2500,
        wait: 0,
        reason: 'same direction, 1.6 miles apart',
      },
    ]);
  });

  it('N-9: says how far apart in miles with one decimal, a mile singular', () => {
    // 1609.344 m to the mile, worked by hand.
    expect(milesApartText(800)).toBe('0.5 miles apart');
    expect(milesApartText(1609)).toBe('1.0 mile apart');
    expect(milesApartText(3218.688)).toBe('2.0 miles apart');
    expect(milesApartText(0)).toBe('0.0 miles apart');
    expect(milesApartText(1000)).not.toMatch(/km/);
  });
  it('7: a cluster of four with a cap of three leaves the farthest one alone', () => {
    // All at 2 km north; east offsets #1 0, #2 +0.3, #3 -0.5, #4 +0.9. Seed #1 (lowest number).
    // From #1: #2 0.3, #3 0.5, #4 0.9 -> take #2. Then worst distance to {#1,#2}:
    // #3 max(0.5, 0.8) = 0.8, #4 max(0.9, 0.6) = 0.9 -> take #3. #4 is left alone.
    // Drop order (shop to each: #1 2.000, #2 2.022, #3 2.062), all six orders tried:
    // 1-2-3 3.100, 1-3-2 3.300, 2-1-3 2.822, 2-3-1 3.322, 3-1-2 2.862, 3-2-1 3.162 -> 2-1-3.
    const cluster = [
      order(4, grid(2, 0.9)),
      order(3, grid(2, -0.5)),
      order(2, grid(2, 0.3)),
      order(1, grid(2, 0)),
    ];
    expect(brief(run(cluster))).toEqual([
      {
        kind: 'RUN',
        stops: [2, 1, 3],
        spread: 800,
        wait: 0,
        reason: 'same direction, 0.5 miles apart',
      },
      alone(4),
    ]);
  });

  it('8: the same cluster with a cap of two makes two pairs', () => {
    // #1 takes #2 (0.3). #3 then takes #4: apart 1.4 km; 1.96 <= 4.25 + 4.81.
    // Pair drop orders: #1 (2.000) before #2 (2.022); #3 (2.062) before #4 (2.193).
    const cluster = [
      order(1, grid(2, 0)),
      order(2, grid(2, 0.3)),
      order(3, grid(2, -0.5)),
      order(4, grid(2, 0.9)),
    ];
    expect(brief(run(cluster, { maxStops: 2 }))).toEqual([
      {
        kind: 'RUN',
        stops: [1, 2],
        spread: 300,
        wait: 0,
        reason: 'same direction, 0.2 miles apart',
      },
      {
        kind: 'RUN',
        stops: [3, 4],
        spread: 1400,
        wait: 0,
        reason: 'same direction, 0.9 miles apart',
      },
    ]);
  });

  it('9: a late order goes alone now; its neighbour is not held for it', () => {
    // Now 20:00. #1 was promised 19:55 (late), #2 at 20:20, 0.2 km from #1.
    const orders = [
      order(2, grid(1, 0.2), { promisedAt: time('20:20') }),
      order(1, grid(1, 0), { promisedAt: time('19:55') }),
    ];
    expect(brief(run(orders))).toEqual([
      { kind: 'LATE', stops: [1], spread: 0, wait: 0, reason: 'late, send now' },
      alone(2),
    ]);
  });

  it('10: an order with no known position is suggested alone, the others still pair', () => {
    // #2 (1, 0) and #3 (1.2, 0): apart 0.2 km; #2 is nearer the shop so it drops first.
    const orders = [order(3, grid(1.2, 0)), order(1, null), order(2, grid(1, 0))];
    expect(brief(run(orders))).toEqual([
      {
        kind: 'NO_POSITION',
        stops: [1],
        spread: 0,
        wait: 0,
        reason: 'address not located, send alone',
      },
      {
        kind: 'RUN',
        stops: [2, 3],
        spread: 200,
        wait: 0,
        reason: 'same direction, 0.1 miles apart',
      },
    ]);
  });

  it('11: equal partners are broken by the lower order number', () => {
    // Seed #10 (1, 0); #11 at (1, +0.5) and #12 at (1, -0.5) are both 0.5 km away. Cap 2.
    const orders = [order(12, grid(1, -0.5)), order(11, grid(1, 0.5)), order(10, grid(1, 0))];
    expect(brief(run(orders, { maxStops: 2 }))).toEqual([
      {
        kind: 'RUN',
        stops: [10, 11],
        spread: 500,
        wait: 0,
        reason: 'same direction, 0.3 miles apart',
      },
      alone(12),
    ]);
  });

  it('12: urgency comes before order number, and time placed stands in for a missing promise', () => {
    // No promised times. Placed: #2 19:40, #3 19:45, #1 19:50, so #2 seeds.
    // #1 (1, +0.5) and #3 (1, -0.5) are both 0.5 km from #2; #3 was placed first and wins.
    const orders = [
      order(1, grid(1, 0.5), { promisedAt: null, placedAt: time('19:50') }),
      order(2, grid(1, 0), { promisedAt: null, placedAt: time('19:40') }),
      order(3, grid(1, -0.5), { promisedAt: null, placedAt: time('19:45') }),
    ];
    expect(brief(run(orders, { maxStops: 2 }))).toEqual([
      {
        kind: 'RUN',
        stops: [2, 3],
        spread: 500,
        wait: 0,
        reason: 'same direction, 0.3 miles apart',
      },
      alone(1),
    ]);
  });

  it('13: equal drives drop the more urgent order first', () => {
    // #1 (1, +0.3) and #2 (1, -0.3) are both 1.044 km from the shop, 0.6 km apart, so both
    // drop orders drive 1.644 km. #2 is promised earlier (20:10 vs 20:20) and goes first.
    const orders = [
      order(1, grid(1, 0.3), { promisedAt: time('20:20') }),
      order(2, grid(1, -0.3), { promisedAt: time('20:10') }),
    ];
    expect(brief(run(orders))).toEqual([
      {
        kind: 'RUN',
        stops: [2, 1],
        spread: 600,
        wait: 0,
        reason: 'same direction, 0.4 miles apart',
      },
    ]);
  });

  it('14: a ready order waits for a partner only up to the limit', () => {
    // Now 20:00, limit 6 min. #2 ready at 20:04 (0.4 km from #1) can join;
    // #3 at 20:10 is 10 min away; #4 has no ready time at all.
    const orders = [
      order(1, grid(1, 0)),
      order(2, grid(1, 0.4), { ready: false, readyAt: time('20:04') }),
      order(3, grid(1.1, 0), { ready: false, readyAt: time('20:10') }),
      order(4, grid(1, 0.1), { ready: false, readyAt: null }),
    ];
    expect(brief(run(orders))).toEqual([
      {
        kind: 'RUN',
        stops: [1, 2],
        spread: 400,
        wait: 4,
        reason: 'same direction, 0.2 miles apart, wait about 4 min',
      },
      { kind: 'NOT_READY', stops: [3], spread: 0, wait: 10, reason: 'not ready yet' },
      { kind: 'NOT_READY', stops: [4], spread: 0, wait: null, reason: 'not ready yet' },
    ]);
    // With no waiting allowed, #2 is not ready "in time" either.
    expect(brief(run(orders, { maxWaitMinutes: 0 }))[0]).toEqual(alone(1));
  });

  it('15: a real latitude, along one meridian: north pair together, south one alone', () => {
    // Shop near Watsonville. #1 1.5 km N, #2 2.9 km N (apart 1.4), #3 1.0 km S.
    const town = { latitude: 36.91, longitude: -121.757 };
    const orders = [
      order(1, grid(1.5, 0, town)),
      order(2, grid(2.9, 0, town)),
      order(3, grid(-1, 0, town)),
    ];
    expect(brief(run(orders, {}, town))).toEqual([
      {
        kind: 'RUN',
        stops: [1, 2],
        spread: 1400,
        wait: 0,
        reason: 'same direction, 0.9 miles apart',
      },
      alone(3),
    ]);
  });

  it('measures straight-line meters the same way the grid was laid out', () => {
    expect(straightLineMeters(shop, grid(1, 0))).toBe(1000);
    expect(straightLineMeters(grid(2, 0.3), grid(2, -0.5))).toBe(800);
    expect(straightLineMeters(shop, grid(3, 4))).toBe(5000);
  });

  it('refuses a cap above what one run can hold, and duplicate orders', () => {
    expect(() => run([], { maxStops: 4 })).toThrow(RangeError);
    expect(() => run([], { maxStops: 0 })).toThrow(RangeError);
    expect(() => run([order(1, null), order(1, null)])).toThrow(RangeError);
  });
});

describe('route suggestion properties', () => {
  const orderArb = fc.record({
    position: fc.option(
      fc.tuple(fc.integer({ min: -4000, max: 4000 }), fc.integer({ min: -4000, max: 4000 })),
    ),
    promisedOffset: fc.option(fc.integer({ min: -20, max: 40 })),
    ready: fc.boolean(),
    readyOffset: fc.option(fc.integer({ min: -5, max: 15 })),
    displayNumber: fc.option(fc.integer({ min: 1, max: 999 })),
    sortKey: fc.double({ noNaN: true }),
  });
  const caseArb = fc.record({
    orders: fc.array(orderArb, { maxLength: 14 }),
    maxStops: fc.integer({ min: 1, max: 3 }),
    maxSpreadMeters: fc.integer({ min: 100, max: 5000 }),
    maxWaitMinutes: fc.integer({ min: 0, max: 10 }),
  });
  it('puts every waiting order in exactly one suggestion, within the cap, whatever the input order', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const orders: RouteOrder[] = c.orders.map((o, i) => ({
          id: id(i),
          displayNumber: o.displayNumber,
          position: o.position ? grid(o.position[0] / 1000, o.position[1] / 1000) : null,
          promisedAt:
            o.promisedOffset === null ? null : new Date(now.getTime() + o.promisedOffset * 60_000),
          placedAt: time('19:30'),
          ready: o.ready,
          readyAt:
            o.ready || o.readyOffset === null
              ? null
              : new Date(now.getTime() + o.readyOffset * 60_000),
        }));
        const settings = {
          maxStops: c.maxStops,
          maxSpreadMeters: c.maxSpreadMeters,
          maxWaitMinutes: c.maxWaitMinutes,
        };
        const result = suggestRoutes({ shop, orders, settings, now });
        const seen = result.flatMap((r) => r.orderIds);
        expect([...seen].sort()).toEqual(orders.map((o) => o.id).sort());
        for (const r of result) {
          expect(r.orderIds.length).toBeLessThanOrEqual(c.maxStops);
          expect(r.kind === 'RUN').toBe(r.orderIds.length > 1);
          expect(r.spreadMeters).toBeLessThanOrEqual(r.kind === 'RUN' ? c.maxSpreadMeters : 0);
        }
        const shuffled = orders
          .map((o, i) => ({ o, key: c.orders[i]?.sortKey ?? 0 }))
          .sort((a, b) => a.key - b.key)
          .map((x) => x.o);
        expect(suggestRoutes({ shop, orders: shuffled, settings, now })).toEqual(result);
        expect(suggestRoutes({ shop, orders: [...orders].reverse(), settings, now })).toEqual(
          result,
        );
      }),
      { numRuns: 1000 },
    );
  });
});
