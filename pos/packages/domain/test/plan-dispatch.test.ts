import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  planDispatch,
  type CurrentPlan,
  type DispatchPlan,
  type PlanDriver,
  type PlanOrder,
  type PlanSettings,
} from '../src/delivery/plan-dispatch';
import type { RoutePosition } from '../src/delivery/route-suggest';

/**
 * Automatic assignment fixtures. Positions are on a km grid around the shop (flat to under a
 * meter at these sizes) and every expected plan was worked out by hand before the code ran.
 * Defaults: 3 stops, 2 km spread, 6 minutes wait, 30 km/h (2 minutes a km), 3 minutes a door.
 */
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const shop: RoutePosition = { latitude: 0, longitude: 0 };
const grid = (northKm: number, eastKm: number): RoutePosition => ({
  latitude: northKm / KM_PER_DEGREE,
  longitude: eastKm / KM_PER_DEGREE,
});
const now = new Date('2026-11-14T20:00:00Z');
const time = (hhmm: string) => new Date(`2026-11-14T${hhmm}:00Z`);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const shift = (letter: string) => `shift-${letter}`;
function order(
  n: number,
  position: RoutePosition | null,
  extra: Partial<Omit<PlanOrder, 'id' | 'displayNumber' | 'position'>> = {},
): PlanOrder {
  return {
    id: id(n),
    displayNumber: n,
    position,
    promisedAt: time('20:40'),
    placedAt: time('19:40'),
    ready: true,
    readyAt: null,
    readySince: time('19:59'),
    ...extra,
  };
}
/** Still in the oven, expected out in `minutes`. */
const baking = (minutes: number) => ({
  ready: false,
  readySince: null,
  readyAt: new Date(now.getTime() + minutes * 60_000),
});
const driver = (letter: string, freeSince: string): PlanDriver => ({
  shiftId: shift(letter),
  freeSince: time(freeSince),
});
const defaults: PlanSettings = {
  maxStops: 3,
  maxSpreadMeters: 2000,
  maxWaitMinutes: 6,
  averageSpeedKmh: 30,
  minutesPerStop: 3,
};
const plan = (input: {
  orders: PlanOrder[];
  drivers: PlanDriver[];
  plans?: CurrentPlan[];
  held?: number[];
  settings?: Partial<PlanSettings>;
}) =>
  planDispatch({
    shop,
    now,
    settings: { ...defaults, ...input.settings },
    orders: input.orders,
    drivers: input.drivers,
    plans: input.plans ?? [],
    heldOrderIds: new Set((input.held ?? []).map(id)),
  });
const numberOf = new Map<string, number>();
for (let n = 0; n < 100; n++) numberOf.set(id(n), n);
const brief = (result: DispatchPlan) => ({
  runs: Object.fromEntries(
    result.runs.map((r) => [
      r.shiftId.replace('shift-', ''),
      r.orderIds.map((o) => numberOf.get(o)),
    ]),
  ),
  waiting: result.waiting.map((w) => [numberOf.get(w.orderId), w.reason]),
});

describe('automatic assignment fixtures (hand-worked)', () => {
  it('1: nothing to deliver gives no runs', () => {
    expect(brief(plan({ orders: [], drivers: [driver('a', '19:50')] }))).toEqual({
      runs: {},
      waiting: [],
    });
  });

  it('2: the driver back at the shop longest takes the next run', () => {
    // B came back at 19:45, A at 19:50: B is first in line.
    const result = plan({
      orders: [order(1, grid(1, 0))],
      drivers: [driver('a', '19:50'), driver('b', '19:45')],
    });
    expect(brief(result)).toEqual({ runs: { b: [1] }, waiting: [] });
  });

  it('3: two orders the same way ride together, the nearer door first', () => {
    // 1 is 2 km north, 2 is 1 km north: 1 km apart, same direction. Shop, 2, 1 is 2 km of
    // driving; shop, 1, 2 is 3 km.
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0))],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(result)).toEqual({ runs: { a: [2, 1] }, waiting: [] });
    expect(result.runs[0]?.reason).toBe('same direction, 0.6 miles apart');
    expect(result.runs[0]?.locked).toBe(false);
  });

  it('4: opposite directions go with two drivers, the more urgent order to the first in line', () => {
    const result = plan({
      orders: [
        order(1, grid(1, 0), { promisedAt: time('20:40') }),
        order(2, grid(-1, 0), { promisedAt: time('20:30') }),
      ],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(result)).toEqual({ runs: { a: [2], b: [1] }, waiting: [] });
  });

  it('5: more runs than drivers leaves the least urgent waiting for a driver', () => {
    const result = plan({
      orders: [
        order(1, grid(1, 0), { promisedAt: time('20:40') }),
        order(2, grid(-1, 0), { promisedAt: time('20:30') }),
        order(3, grid(0, 3), { promisedAt: time('20:35') }),
      ],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(result)).toEqual({ runs: { a: [2], b: [3] }, waiting: [[1, 'NO_DRIVER']] });
  });

  it('6: no driver at the shop: every order waits for one', () => {
    const result = plan({ orders: [order(1, grid(1, 0)), order(2, grid(1, 0.5))], drivers: [] });
    expect(brief(result)).toEqual({
      runs: {},
      waiting: [
        [1, 'NO_DRIVER'],
        [2, 'NO_DRIVER'],
      ],
    });
  });

  it('7: a plan a driver already sees is kept, in its order, when nothing changes', () => {
    // By distance the planner would drop 2 first; the driver was shown 1 then 2.
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0))],
      drivers: [driver('a', '19:50'), driver('b', '19:45')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2)], locked: false }],
    });
    expect(brief(result)).toEqual({ runs: { a: [1, 2] }, waiting: [] });
  });

  it('8: a new order the same way joins a run that has not left, and the drops are put in order', () => {
    // A holds order 1, 2 km north. Order 2 comes up 1 km north. B is idle and first in line,
    // but the double is the better trip.
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0))],
      drivers: [driver('a', '19:50'), driver('b', '19:45')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1)], locked: false }],
    });
    expect(brief(result)).toEqual({ runs: { a: [2, 1] }, waiting: [] });
  });

  it('9: a run a manager set by hand is neither added to nor reordered', () => {
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0)), order(3, grid(1.5, 0))],
      drivers: [driver('a', '19:50'), driver('b', '19:45')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2)], locked: true }],
    });
    expect(brief(result)).toEqual({ runs: { b: [3], a: [1, 2] }, waiting: [] });
    expect(result.runs.find((r) => r.shiftId === shift('a'))).toMatchObject({
      locked: true,
      reason: 'set by a manager',
    });
  });

  it('10: a held order is never assigned, and leaves a plan it was in', () => {
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0))],
      drivers: [driver('a', '19:50')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2)], locked: true }],
      held: [2],
    });
    expect(brief(result)).toEqual({ runs: { a: [1] }, waiting: [[2, 'HELD']] });
  });

  it('11: an order that is gone (cancelled, changed to pickup, already out) leaves its plan', () => {
    const result = plan({
      orders: [order(2, grid(1, 0))],
      drivers: [driver('a', '19:50')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2)], locked: false }],
    });
    expect(brief(result)).toEqual({ runs: { a: [2] }, waiting: [] });
  });

  it('12: a driver who is no longer at the shop gives the run up to the next in line', () => {
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0))],
      drivers: [driver('b', '19:45')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2)], locked: true }],
    });
    expect(brief(result)).toEqual({ runs: { b: [2, 1] }, waiting: [] });
    expect(result.runs[0]?.locked).toBe(false);
  });

  it('13: a run is never more than the stop limit', () => {
    const orders = [1, 2, 3, 4].map((n) => order(n, grid(1 + n * 0.1, 0)));
    const result = plan({ orders, drivers: [driver('a', '19:50'), driver('b', '19:55')] });
    // Most urgent is 1 (lowest number on equal times); its nearest partners are 2 then 3.
    expect(brief(result)).toEqual({ runs: { a: [1, 2, 3], b: [4] }, waiting: [] });
    const two = plan({
      orders,
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
      settings: { maxStops: 2 },
    });
    expect(brief(two)).toEqual({ runs: { a: [1, 2], b: [3, 4] }, waiting: [] });
  });

  it('14: a late order goes alone and first; nothing joins it', () => {
    const result = plan({
      orders: [order(1, grid(1, 0)), order(2, grid(1.2, 0), { promisedAt: time('19:55') })],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(result)).toEqual({ runs: { a: [2], b: [1] }, waiting: [] });
    expect(result.runs[0]?.reason).toBe('late, send now');
    // Nor does a new order join a late run that has not left.
    const later = plan({
      orders: [order(1, grid(1, 0)), order(2, grid(1.2, 0), { promisedAt: time('19:55') })],
      drivers: [driver('a', '19:50')],
      plans: [{ shiftId: shift('a'), orderIds: [id(2)], locked: false }],
    });
    expect(brief(later)).toEqual({ runs: { a: [2] }, waiting: [[1, 'NO_DRIVER']] });
  });

  it('15: an address with no position goes alone', () => {
    const result = plan({
      orders: [order(1, null), order(2, grid(1, 0))],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(result)).toEqual({ runs: { a: [1], b: [2] }, waiting: [] });
    expect(result.runs[0]?.reason).toBe('address not located, send alone');
  });

  it('16: the time guard: a partner that would make a promise late is left for another driver', () => {
    // Order 1: 4 km north, promised 20:09. Alone it arrives 20:08 (8 minutes of driving).
    // Order 2: 3 km north, promised 20:40. Together the best route is shop, 2, 1: 2 at 20:06,
    // three minutes at the door, 1 km more: 1 at 20:11, two minutes past its promise.
    const second = order(2, grid(3, 0), { promisedAt: time('20:40') });
    const orders = [order(1, grid(4, 0), { promisedAt: time('20:09') }), second];
    const result = plan({ orders, drivers: [driver('a', '19:50'), driver('b', '19:55')] });
    expect(brief(result)).toEqual({ runs: { a: [1], b: [2] }, waiting: [] });
    // With two more minutes of promise the double holds.
    const roomy = plan({
      orders: [order(1, grid(4, 0), { promisedAt: time('20:11') }), second],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(roomy)).toEqual({ runs: { a: [2, 1] }, waiting: [] });
  });

  it('17: the time guard also stops a new order joining a run that has not left', () => {
    const result = plan({
      orders: [
        order(1, grid(4, 0), { promisedAt: time('20:09') }),
        order(2, grid(3, 0), { promisedAt: time('20:40') }),
      ],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1)], locked: false }],
    });
    expect(brief(result)).toEqual({ runs: { a: [1], b: [2] }, waiting: [] });
  });

  it('18: ready food waits a few minutes for a partner still in the oven', () => {
    // 1 is ready (one minute on the rack); 2 lies the same way and is 4 minutes out.
    const result = plan({
      orders: [order(1, grid(2, 0)), order(2, grid(1, 0), baking(4))],
      drivers: [driver('a', '19:50')],
    });
    expect(brief(result)).toEqual({ runs: { a: [2, 1] }, waiting: [] });
    expect(result.runs[0]).toMatchObject({
      waitMinutes: 4,
      reason: 'same direction, 0.6 miles apart, wait about 4 min',
    });
  });

  it('19: but not past the wait limit, counted from when the food came up', () => {
    // 1 has stood 3 minutes; 4 more would be 7, over the limit of 6.
    const result = plan({
      orders: [
        order(1, grid(2, 0), { readySince: time('19:57') }),
        order(2, grid(1, 0), baking(4)),
      ],
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
    });
    expect(brief(result)).toEqual({ runs: { a: [1] }, waiting: [[2, 'NOT_READY']] });
  });

  it('20: a kitchen that slips: the planned run lets go of the stop still being made', () => {
    // The plan was made when 2 was 4 minutes out. Now 1 has stood 5 minutes and 2 still
    // needs 2 more.
    const result = plan({
      orders: [
        order(1, grid(2, 0), { readySince: time('19:55') }),
        order(2, grid(1, 0), baking(2)),
      ],
      drivers: [driver('a', '19:50')],
      plans: [{ shiftId: shift('a'), orderIds: [id(2), id(1)], locked: false }],
    });
    expect(brief(result)).toEqual({ runs: { a: [1] }, waiting: [[2, 'NOT_READY']] });
    // A manager's run is the manager's call: it stays whole.
    const locked = plan({
      orders: [
        order(1, grid(2, 0), { readySince: time('19:55') }),
        order(2, grid(1, 0), baking(2)),
      ],
      drivers: [driver('a', '19:50')],
      plans: [{ shiftId: shift('a'), orderIds: [id(2), id(1)], locked: true }],
    });
    expect(brief(locked)).toEqual({ runs: { a: [2, 1] }, waiting: [] });
  });

  it('21: food still being made never holds a driver by itself', () => {
    const result = plan({
      orders: [order(1, grid(1, 0), baking(3)), order(2, grid(-1, 0), baking(20))],
      drivers: [driver('a', '19:50')],
    });
    expect(brief(result)).toEqual({
      runs: {},
      waiting: [
        [1, 'NOT_READY'],
        [2, 'NOT_READY'],
      ],
    });
  });

  it('22: ready food leaves before a run that is still waiting on the oven', () => {
    // 1 and 2 pair north but wait 4 minutes; 3 is ready, south, less urgent. One driver.
    const result = plan({
      orders: [
        order(1, grid(2, 0), { promisedAt: time('20:30') }),
        order(2, grid(1, 0), { ...baking(4), promisedAt: time('20:30') }),
        order(3, grid(-1, 0), { promisedAt: time('20:40') }),
      ],
      drivers: [driver('a', '19:50')],
    });
    expect(brief(result)).toEqual({
      runs: { a: [3] },
      // 2 is still in the oven: that is why it waits, whether or not a driver is free (the
      // reason is a fact about the order, so planning again names it the same way).
      waiting: [
        [1, 'NO_DRIVER'],
        [2, 'NOT_READY'],
      ],
    });
  });

  it('25: an order still being made that got no driver waits as "not ready", on every pass', () => {
    // The world the replan property found (seed 213821491), as it was shrunk: two drivers,
    // two stops a run, seven orders promised now. 6 is a minute from ready, at the shop's
    // own spot beside ready 7. The first pass called 6 "no driver", planning again from that
    // answer called it "not ready".
    const due = { promisedAt: time('20:00'), readySince: time('20:00') };
    const oven = { ...baking(1), promisedAt: time('20:00') };
    const input = {
      orders: [
        order(1, null, { ...due, promisedAt: time('20:01') }),
        order(2, null, due),
        order(3, null, oven),
        order(4, null, due),
        order(5, { latitude: 0, longitude: -0.0008993203637245379 }, due),
        order(6, { latitude: 0, longitude: 0 }, oven),
        order(7, { latitude: 0, longitude: 0 }, due),
      ],
      drivers: [driver('a', '19:50'), driver('b', '19:51')],
      held: [4],
      settings: { maxStops: 2 },
    };
    const first = plan(input);
    const reasons = new Map(brief(first).waiting.map(([n, why]) => [n, why]));
    expect(reasons.get(6)).toBe('NOT_READY');
    expect(reasons.get(3)).toBe('NOT_READY');
    expect(reasons.get(4)).toBe('HELD');
    const again = plan({
      ...input,
      plans: first.runs.map((r) => ({
        shiftId: r.shiftId,
        orderIds: r.orderIds,
        locked: r.locked,
      })),
    });
    expect(brief(again)).toEqual(brief(first));
  });

  it('26: two orders still being made do not take a driver between them', () => {
    // Found by the replan property (seed -1747255872): 2 is ready, 1 and 3 are a minute from
    // ready, all at one spot, two stops a run, two drivers. The first pass left 1 and 3
    // waiting; planning again paired them and sent the second driver to stand at the oven.
    const due = { promisedAt: time('20:00'), readySince: time('20:00') };
    const oven = { ...baking(1), promisedAt: time('20:00') };
    const spot = { latitude: 0, longitude: 0 };
    const input = {
      orders: [order(1, spot, oven), order(2, spot, due), order(3, spot, oven)],
      drivers: [driver('a', '19:50'), driver('b', '19:51')],
      settings: { maxStops: 2 },
    };
    const first = plan(input);
    expect(brief(first)).toEqual({
      runs: { a: [2] },
      waiting: [
        [1, 'NOT_READY'],
        [3, 'NOT_READY'],
      ],
    });
    const again = plan({
      ...input,
      plans: first.runs.map((r) => ({
        shiftId: r.shiftId,
        orderIds: r.orderIds,
        locked: r.locked,
      })),
    });
    expect(brief(again)).toEqual(brief(first));
    // With nothing ready at all, nobody is assigned.
    expect(brief(plan({ ...input, orders: [order(1, spot, oven), order(3, spot, oven)] }))).toEqual(
      {
        runs: {},
        waiting: [
          [1, 'NOT_READY'],
          [3, 'NOT_READY'],
        ],
      },
    );
  });

  it('27: a planned run with nothing ready in it is given up; its stops wait as "not ready"', () => {
    // Found by the stability property (seed -1688219169). B was shown 1, 2 (ready, 2 for six
    // minutes) and 5 (a minute from ready); A was shown only 8, also a minute from ready.
    // B cannot wait, so it lets 5 go. A had nothing ready, so A's run is given up, and 5
    // does not hop onto it: both wait until something is ready.
    const due = { promisedAt: time('20:00'), readySince: time('20:00') };
    const oven = { ...baking(1), promisedAt: time('20:00') };
    const spot = { latitude: 0, longitude: 0 };
    const result = plan({
      orders: [
        order(1, null, due),
        order(2, null, { ...due, readySince: time('19:54') }),
        order(5, spot, oven),
        order(8, spot, oven),
      ],
      drivers: [driver('a', '19:40'), driver('b', '19:41')],
      plans: [
        { shiftId: shift('b'), orderIds: [id(1), id(2), id(5)], locked: false },
        { shiftId: shift('a'), orderIds: [id(8)], locked: false },
      ],
    });
    const shown = brief(result);
    expect(shown.runs['b']).toEqual(expect.arrayContaining([1, 2]));
    expect(Object.values(shown.runs).flat()).not.toContain(5);
    expect(Object.values(shown.runs).flat()).not.toContain(8);
    expect(shown.waiting).toEqual(
      expect.arrayContaining([
        [5, 'NOT_READY'],
        [8, 'NOT_READY'],
      ]),
    );
    // A manager's locked run is left alone even with nothing ready in it.
    const locked = plan({
      orders: [order(8, spot, oven)],
      drivers: [driver('a', '19:40')],
      plans: [{ shiftId: shift('a'), orderIds: [id(8)], locked: true }],
    });
    expect(brief(locked).runs).toEqual({ a: [8] });
  });

  it('23: a full run takes no more, whatever comes up beside it', () => {
    // A already holds three stops north; a fourth right beside them goes to B.
    const orders = [1, 2, 3, 4].map((n) => order(n, grid(1 + n * 0.1, 0)));
    const result = plan({
      orders,
      drivers: [driver('a', '19:50'), driver('b', '19:55')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2), id(3)], locked: false }],
    });
    expect(brief(result)).toEqual({ runs: { a: [1, 2, 3], b: [4] }, waiting: [] });
    // With one driver it waits for a driver; it does not make a fourth stop.
    const alone = plan({
      orders,
      drivers: [driver('a', '19:50')],
      plans: [{ shiftId: shift('a'), orderIds: [id(1), id(2), id(3)], locked: false }],
    });
    expect(brief(alone)).toEqual({ runs: { a: [1, 2, 3] }, waiting: [[4, 'NO_DRIVER']] });
  });

  it('24: an order left over from grouping still rides with a run made in the same pass', () => {
    // Two stops at most. 1 and 3 are at the same door, due now; 2 is 100 m west, due now.
    // Grouping pairs 1 with 3, then lets 3 go because the door time would make it late when
    // alone it would not be. 2 is late whatever happens, so riding with 1 costs it nothing.
    const due = { promisedAt: now };
    const orders = [
      order(1, grid(0, 0), due),
      order(2, grid(0, -0.1), due),
      order(3, grid(0, 0), due),
    ];
    const first = plan({ orders, drivers: [driver('a', '19:50')], settings: { maxStops: 2 } });
    expect(brief(first)).toEqual({ runs: { a: [1, 2] }, waiting: [[3, 'NO_DRIVER']] });
    const again = plan({
      orders,
      drivers: [driver('a', '19:50')],
      settings: { maxStops: 2 },
      plans: first.runs.map((r) => ({ shiftId: r.shiftId, orderIds: r.orderIds, locked: false })),
    });
    expect(brief(again)).toEqual(brief(first));
  });

  it('refuses nonsense input', () => {
    expect(() => plan({ orders: [], drivers: [], settings: { averageSpeedKmh: 0 } })).toThrow(
      RangeError,
    );
    expect(() =>
      plan({ orders: [], drivers: [driver('a', '19:50'), driver('a', '19:51')] }),
    ).toThrow(RangeError);
    expect(() =>
      plan({
        orders: [],
        drivers: [driver('a', '19:50')],
        plans: [
          { shiftId: shift('a'), orderIds: [], locked: false },
          { shiftId: shift('a'), orderIds: [], locked: false },
        ],
      }),
    ).toThrow(RangeError);
  });
});

describe('automatic assignment properties', () => {
  // To replay a failure the full check printed: FC_SEED=<seed> FC_PATH=<path> on the test run.
  const replay =
    process.env['FC_SEED'] === undefined
      ? {}
      : { seed: Number(process.env['FC_SEED']), path: process.env['FC_PATH'] ?? '' };
  const position = fc.option(
    fc.record({
      north: fc.integer({ min: -40, max: 40 }),
      east: fc.integer({ min: -40, max: 40 }),
    }),
    { nil: null, freq: 8 },
  );
  const orders = fc
    .array(
      fc.record({
        position,
        promised: fc.integer({ min: -20, max: 60 }),
        readyIn: fc.option(fc.integer({ min: 1, max: 15 }), { nil: null }),
        stood: fc.integer({ min: 0, max: 12 }),
      }),
      { maxLength: 12 },
    )
    .map((list) =>
      list.map((o, i) =>
        order(i + 1, o.position ? grid(o.position.north / 10, o.position.east / 10) : null, {
          promisedAt: new Date(now.getTime() + o.promised * 60_000),
          ...(o.readyIn === null
            ? { readySince: new Date(now.getTime() - o.stood * 60_000) }
            : baking(o.readyIn)),
        }),
      ),
    );
  const world = fc.record({
    orders,
    drivers: fc.integer({ min: 0, max: 5 }),
    planned: fc.array(fc.record({ driver: fc.integer({ min: 0, max: 6 }), locked: fc.boolean() }), {
      maxLength: 12,
    }),
    held: fc.array(fc.integer({ min: 1, max: 12 }), { maxLength: 3 }),
    maxStops: fc.integer({ min: 1, max: 3 }),
  });
  const build = (w: {
    orders: PlanOrder[];
    drivers: number;
    planned: { driver: number; locked: boolean }[];
    held: number[];
    maxStops: number;
  }) => {
    const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const drivers = letters.slice(0, w.drivers).map((l, i) => driver(l, `19:${String(40 + i)}`));
    // Existing plans: order i belongs to planned[i].driver's run while that run has room.
    const byShift = new Map<string, CurrentPlan & { orderIds: string[] }>();
    w.orders.forEach((o, i) => {
      const p = w.planned[i];
      if (!p) return;
      const shiftId = shift(letters[p.driver] ?? 'a');
      const current = byShift.get(shiftId) ?? { shiftId, orderIds: [], locked: p.locked };
      if (current.orderIds.length < w.maxStops) current.orderIds.push(o.id);
      byShift.set(shiftId, current);
    });
    return {
      orders: w.orders,
      drivers,
      plans: [...byShift.values()],
      held: w.held,
      settings: { maxStops: w.maxStops },
    };
  };

  it('every order is in exactly one place, runs respect the limit, and each driver has one run', () => {
    fc.assert(
      fc.property(world, (w) => {
        const input = build(w);
        const result = plan(input);
        const seen = [
          ...result.runs.flatMap((r) => r.orderIds),
          ...result.waiting.map((x) => x.orderId),
        ];
        expect([...seen].sort()).toEqual(input.orders.map((o) => o.id).sort());
        expect(new Set(result.runs.map((r) => r.shiftId)).size).toBe(result.runs.length);
        const shifts = new Set(input.drivers.map((d) => d.shiftId));
        for (const r of result.runs) {
          expect(shifts.has(r.shiftId)).toBe(true);
          expect(r.orderIds.length).toBeGreaterThan(0);
          expect(r.orderIds.length).toBeLessThanOrEqual(w.maxStops);
        }
        const held = new Set(input.held.map(id));
        for (const r of result.runs) for (const o of r.orderIds) expect(held.has(o)).toBe(false);
      }),
      { numRuns: 300, ...replay },
    );
  });

  it('a locked run keeps its stops and their order while its driver and orders remain', () => {
    fc.assert(
      fc.property(world, (w) => {
        const input = build(w);
        const result = plan(input);
        const shifts = new Set(input.drivers.map((d) => d.shiftId));
        const held = new Set(input.held.map(id));
        for (const p of input.plans) {
          if (!p.locked || !shifts.has(p.shiftId)) continue;
          const expected = p.orderIds.filter((o) => !held.has(o));
          // With every stop held the run is gone and the driver is free for another.
          if (!expected.length) continue;
          const got = result.runs.find((r) => r.shiftId === p.shiftId);
          expect(got?.orderIds ?? []).toEqual(expected);
        }
      }),
      { numRuns: 300, ...replay },
    );
  });

  // Ready food a driver has been shown stays with that driver. A stop still being made is
  // different: a run whose ready food cannot wait lets it go (fixture 20), and it may then
  // ride with whoever can wait for it (fixture 27).
  it('ready food already shown to a driver never moves to another driver while both remain', () => {
    fc.assert(
      fc.property(world, (w) => {
        const input = build(w);
        const result = plan(input);
        const shifts = new Set(input.drivers.map((d) => d.shiftId));
        const where = new Map(result.runs.flatMap((r) => r.orderIds.map((o) => [o, r.shiftId])));
        for (const p of input.plans) {
          if (!shifts.has(p.shiftId)) continue;
          for (const o of p.orderIds) {
            const at = where.get(o);
            const ready = input.orders.find((x) => x.id === o)?.ready === true;
            if (at !== undefined && ready) expect(at).toBe(p.shiftId);
          }
        }
      }),
      { numRuns: 300, ...replay },
    );
  });

  it('planning again with its own answer changes nothing, and input order does not matter', () => {
    fc.assert(
      fc.property(world, (w) => {
        const input = build(w);
        const first = plan(input);
        const again = plan({
          ...input,
          plans: first.runs.map((r) => ({
            shiftId: r.shiftId,
            orderIds: r.orderIds,
            locked: r.locked,
          })),
        });
        expect(brief(again)).toEqual(brief(first));
        const shuffled = plan({
          ...input,
          orders: [...input.orders].reverse(),
          drivers: [...input.drivers].reverse(),
          plans: [...input.plans].reverse(),
        });
        expect(brief(shuffled)).toEqual(brief(first));
      }),
      { numRuns: 300, ...replay },
    );
  });

  it('no driver stands idle while an assignable ready order waits', () => {
    fc.assert(
      fc.property(world, (w) => {
        const input = build(w);
        const result = plan(input);
        const busy = new Set(result.runs.map((r) => r.shiftId));
        const idle = input.drivers.some((d) => !busy.has(d.shiftId));
        if (idle) expect(result.waiting.some((x) => x.reason === 'NO_DRIVER')).toBe(false);
      }),
      { numRuns: 300, ...replay },
    );
  });
});
