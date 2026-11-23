import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  HoursSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  type Channel,
  type FulfillmentType,
  type MenuDocument,
} from '@cassidys/contracts';
import { cassidysMenu, menuBuilder } from '@cassidys/testing';
import {
  clarifyForAgent,
  isStoreOpen,
  localParts,
  price,
  refusesWhenClosed,
  storeMessage,
  storeStatus,
  type StoreStatus,
} from '../src/index';

/**
 * M7-T08 defect: the status said "We're open." after the last-order time while every quote
 * was refused. The rule held here: at every moment, what the status says about taking
 * orders is exactly what the engine does with an order at that moment, for the same
 * channel and order type. Expected sentences are written out by hand.
 * 2026-11-09 is a Monday; Pacific time is -08:00 in November.
 */
const TZ = 'America/Los_Angeles';
const at = (date: string, time: string) => `${date}T${time}:00-08:00`;

/** Hours and last orders. Tuesday closed; Thursday has no last-order time; Saturday's is after midnight. */
const HOURS = HoursSchema.parse({
  MON: [{ open: '11:00', close: '22:00' }],
  TUE: [],
  WED: [
    { open: '11:00', close: '14:00' },
    { open: '14:00', close: '22:00' },
  ],
  THU: [{ open: '11:00', close: '22:00' }],
  FRI: [{ open: '11:00', close: '23:30' }],
  SAT: [{ open: '11:00', close: '02:00' }],
  SUN: [{ open: '12:00', close: '21:00' }],
});
const LAST: MenuDocument['lastOrder'] = {
  MON: { allOrders: '21:50', delivery: '21:00' },
  TUE: { allOrders: '21:50', delivery: '21:00' },
  WED: { allOrders: '21:50', delivery: '21:00' },
  FRI: { allOrders: '22:50', delivery: '22:00' },
  SAT: { allOrders: '01:00', delivery: '23:00' },
  SUN: { allOrders: '20:30' },
};
const REAL_LAST = cassidysMenu('loc_test').lastOrder;
/** No hours, and limits written after midnight (Friday 00:30, Saturday 01:00). */
const LATE_LAST: MenuDocument['lastOrder'] = {
  ...REAL_LAST,
  FRI: { allOrders: '00:30', delivery: '23:00' },
  SAT: { allOrders: '01:00', delivery: '22:00' },
};

const status = (
  iso: string,
  hours: MenuDocument['hours'],
  lastOrder: MenuDocument['lastOrder'],
  fulfillmentType?: FulfillmentType,
  channel?: Channel,
): StoreStatus =>
  storeStatus(hours, iso, TZ, {
    lastOrder,
    ...(fulfillmentType === undefined ? {} : { fulfillmentType }),
    ...(channel === undefined ? {} : { channel }),
  });

describe('store status with last-order times (M7-T08 defect)', () => {
  it.each([
    // [what, at, hours, lastOrder, type, channel, sentence]
    [
      'open, with closing and an earlier last order',
      at('2026-11-09', '18:30'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We're open until 10:00 PM. We take orders until 9:50 PM.",
    ],
    [
      'open, delivery stops earlier',
      at('2026-11-09', '18:30'),
      HOURS,
      LAST,
      'DELIVERY',
      undefined,
      "We're open until 10:00 PM. We take delivery orders until 9:00 PM.",
    ],
    [
      'open, the counter has no last order',
      at('2026-11-09', '18:30'),
      HOURS,
      LAST,
      undefined,
      'COUNTER',
      "We're open until 10:00 PM.",
    ],
    [
      'open, a night with no last-order time',
      at('2026-11-12', '21:55'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We're open until 10:00 PM.",
    ],
    [
      'open, a last order after midnight',
      at('2026-11-14', '23:30'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We're open until 2:00 AM. We take orders until 1:00 AM.",
    ],
    [
      'open in the small hours before a 01:00 last order',
      at('2026-11-15', '00:30'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We're open until 2:00 AM. We take orders until 1:00 AM.",
    ],
    [
      'open, only a last-order time (the real menu)',
      at('2026-11-09', '18:30'),
      {},
      REAL_LAST,
      undefined,
      undefined,
      "We're open. We take orders until 9:50 PM.",
    ],
    ['open, neither', at('2026-11-09', '18:30'), {}, {}, undefined, undefined, "We're open."],
    [
      'stopped, the next opening skips closed Tuesday',
      at('2026-11-09', '21:55'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We've stopped taking orders for tonight. We open Wednesday at 11:00 AM.",
    ],
    [
      'stopped, opening tomorrow',
      at('2026-11-11', '21:55'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We've stopped taking orders for tonight. We open tomorrow at 11:00 AM.",
    ],
    [
      'stopped after a 01:00 limit, opening later today',
      at('2026-11-15', '01:00'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We've stopped taking orders for tonight. We open today at 12:00 PM.",
    ],
    [
      'stopped for delivery only',
      at('2026-11-13', '22:30'),
      HOURS,
      LAST,
      'DELIVERY',
      undefined,
      "We've stopped taking delivery orders for tonight. We open tomorrow at 11:00 AM.",
    ],
    [
      'pickup carries on past the delivery limit',
      at('2026-11-13', '22:30'),
      HOURS,
      LAST,
      'PICKUP',
      undefined,
      "We're open until 11:30 PM. We take orders until 10:50 PM.",
    ],
    [
      'stopped, no hours (the real menu at 22:19)',
      at('2026-11-09', '22:19'),
      {},
      REAL_LAST,
      undefined,
      undefined,
      "We've stopped taking orders for tonight. Please call back tomorrow.",
    ],
    [
      'stopped, no hours, 00:30 is still last night',
      at('2026-11-10', '00:30'),
      {},
      REAL_LAST,
      undefined,
      undefined,
      "We've stopped taking orders for tonight. Please call back tomorrow.",
    ],
    [
      'stopped for delivery, no hours',
      at('2026-11-09', '21:30'),
      {},
      REAL_LAST,
      'DELIVERY',
      undefined,
      "We've stopped taking delivery orders for tonight. Please call back tomorrow.",
    ],
    [
      'taking orders again at 04:00, no hours',
      at('2026-11-10', '04:00'),
      {},
      REAL_LAST,
      undefined,
      undefined,
      "We're open. We take orders until 9:50 PM.",
    ],
    [
      'closed by the hours, unchanged wording',
      at('2026-11-09', '22:19'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We're closed right now. We open Wednesday at 11:00 AM.",
    ],
    [
      'closed by the hours, small hours',
      at('2026-11-15', '02:00'),
      HOURS,
      LAST,
      undefined,
      undefined,
      "We're closed right now. We open today at 12:00 PM.",
    ],
  ] as const)('%s', (_what, iso, hours, lastOrder, type, channel, sentence) => {
    expect(storeMessage(status(iso, hours, lastOrder, type, channel))).toBe(sentence);
  });

  it('carries when orders stopped, and no opening time when there are no hours', () => {
    expect(status(at('2026-11-09', '21:55'), HOURS, LAST)).toEqual({
      open: false,
      hoursKnown: true,
      ordersStopped: { time: '21:50', kind: 'ALL' },
      opensAt: { day: 'WED', time: '11:00', inDays: 2 },
    });
    expect(status(at('2026-11-09', '22:19'), {}, REAL_LAST)).toEqual({
      open: false,
      hoursKnown: false,
      ordersStopped: { time: '21:50', kind: 'ALL' },
    });
    // While open, `closesAt` stays the end of the hours; the last order is separate.
    expect(status(at('2026-11-09', '18:30'), HOURS, LAST)).toEqual({
      open: true,
      hoursKnown: true,
      closesAt: '22:00',
      ordersUntil: { time: '21:50', kind: 'ALL' },
    });
    expect(status(at('2026-11-09', '18:30'), {}, REAL_LAST)).toEqual({
      open: true,
      hoursKnown: false,
      ordersUntil: { time: '21:50', kind: 'ALL' },
    });
    // Hours closing before the last-order time: the closing is what the caller needs.
    const early = HoursSchema.parse({ MON: [{ open: '11:00', close: '21:00' }] });
    expect(status(at('2026-11-09', '18:30'), early, LAST)).toEqual({
      open: true,
      hoursKnown: true,
      closesAt: '21:00',
    });
  });

  it('inside hours that run through 04:00, orders resume at the cut-off, not as an opening', () => {
    const allNight = HoursSchema.parse({
      MON: [{ open: '18:00', close: '06:00' }],
      TUE: [{ open: '18:00', close: '06:00' }],
    });
    const last = { MON: { allOrders: '23:00' }, TUE: { allOrders: '23:00' } };
    const s = status(at('2026-11-09', '23:30'), allNight, last);
    expect(s).toEqual({
      open: false,
      hoursKnown: true,
      ordersStopped: { time: '23:00', kind: 'ALL' },
      ordersResumeAt: { day: 'TUE', time: '04:00', inDays: 1 },
    });
    expect(storeMessage(s)).toBe(
      "We've stopped taking orders for tonight. We take orders again tomorrow at 4:00 AM.",
    );
    expect(storeMessage(status(at('2026-11-10', '00:30'), allNight, last))).toBe(
      "We've stopped taking orders for tonight. We take orders again today at 4:00 AM.",
    );
  });

  it('keeps the three-argument call as it was (the hours only)', () => {
    expect(storeStatus({}, at('2026-11-09', '22:19'), TZ)).toEqual({
      open: true,
      hoursKnown: false,
    });
    expect(storeStatus(HOURS, at('2026-11-09', '21:55'), TZ)).toEqual({
      open: true,
      hoursKnown: true,
      closesAt: '22:00',
    });
  });
});

/* ---------------- the property: the status and the engine agree ---------------- */

const base = (): MenuDocument =>
  menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .pizza('pizza_cheese', { name: 'Cheese Pizza', prices: { medium: 1299 } })
    .zone('zone_home', 700)
    .build();
const MENUS: Record<string, MenuDocument> = {
  'hours and last orders': { ...base(), hours: HOURS, lastOrder: LAST },
  'last orders only (the real menu)': { ...base(), hours: {}, lastOrder: REAL_LAST },
  'last orders only, after midnight': { ...base(), hours: {}, lastOrder: LATE_LAST },
  'hours only': { ...base(), hours: HOURS, lastOrder: {} },
  neither: { ...base(), hours: {}, lastOrder: {} },
};
const ASKS: { channel: Channel; type: FulfillmentType }[] = [
  { channel: 'AI_PHONE', type: 'PICKUP' },
  { channel: 'AI_PHONE', type: 'DELIVERY' },
  { channel: 'WEB', type: 'PICKUP' },
  { channel: 'COUNTER', type: 'PICKUP' },
  { channel: 'PHONE', type: 'PICKUP' },
];
const CART = CartSchema.parse({ lines: [{ itemId: 'pizza_cheese', variantId: 'medium' }] });

/** The engine's answer: priced without STORE_CLOSED. */
function engineTakes(menu: MenuDocument, iso: string, channel: Channel, type: FulfillmentType) {
  const result = price(
    CART,
    menu,
    PricingContextSchema.parse({
      locationId: 'loc_test',
      at: iso,
      timeZone: TZ,
      channel,
      fulfillmentType: type,
      ...(type === 'DELIVERY' ? { deliveryZoneId: 'zone_home' } : {}),
    }),
  );
  if (!result.ok && result.errors.some((e) => e.code !== 'STORE_CLOSED'))
    throw new Error(`unexpected errors at ${iso}: ${JSON.stringify(result.errors)}`);
  return result.ok;
}

/** Every 10 minutes from `startIso` for `days` days, stepping real time (so DST shows). */
function instants(startIso: string, days: number): string[] {
  const start = new Date(startIso).getTime();
  return Array.from({ length: (days * 24 * 60) / 10 }, (_, i) =>
    new Date(start + i * 600_000).toISOString(),
  );
}
const SPANS = {
  'a November week': instants('2026-11-09T00:00:00-08:00', 7),
  'spring forward (Sun 2026-03-08)': instants('2026-03-06T00:00:00-08:00', 4),
  'fall back (Sun 2026-11-01)': instants('2026-10-30T00:00:00-07:00', 4),
};
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Problems where the status and the engine disagree over `span`. */
function disagreements(
  span: string[],
  menu: MenuDocument,
  channel: Channel,
  type: FulfillmentType,
): string[] {
  const out: string[] = [];
  // Q-27 (owner, 2026-11-23): the engine never refuses the counter or a staff phone order.
  // For them the status is the shop's hours as they are (for a banner), so it is checked
  // against the hours, and the engine is checked to take the order at every instant.
  const refused = refusesWhenClosed(channel);
  const engine = span.map((iso) => engineTakes(menu, iso, channel, type));
  const taken = refused ? engine : span.map((iso) => isStoreOpen(menu.hours, localParts(iso, TZ)));
  if (!refused)
    span.forEach((iso, i) => {
      if (!engine[i]) out.push(`${iso}: the engine refused ${channel}`);
    });
  const statuses = span.map((iso) =>
    storeStatus(menu.hours, iso, TZ, { lastOrder: menu.lastOrder, fulfillmentType: type, channel }),
  );
  // The next instant the engine takes an order, scanning back from the end.
  const next: (number | undefined)[] = [];
  for (let i = span.length - 1, n: number | undefined; i >= 0; i--) {
    next[i] = n;
    if (taken[i]) n = i;
  }
  span.forEach((iso, i) => {
    const s = statuses[i]!;
    const local = localParts(iso, TZ);
    const where = `${iso} (${local.day} ${local.time})`;
    if (s.open !== taken[i])
      out.push(`${where}: status open=${String(s.open)}, engine ${String(taken[i])}`);
    // Never "We're open" unless orders are taken, and always when they are.
    if (storeMessage(s).startsWith("We're open") !== taken[i])
      out.push(`${where}: "${storeMessage(s)}"`);
    if (s.open || !s.hoursKnown) {
      if (s.opensAt !== undefined || s.ordersResumeAt !== undefined)
        out.push(`${where}: a time given when ${s.open ? 'open' : 'no hours are known'}`);
      return;
    }
    const j = next[i];
    if (j === undefined) return; // beyond the span
    const target = localParts(span[j]!, TZ);
    const want = {
      day: target.day,
      time: target.time,
      inDays: dayNumber(target.date) - dayNumber(local.date),
    };
    const got = s.opensAt ?? s.ordersResumeAt;
    if (JSON.stringify(got) !== JSON.stringify(want))
      out.push(`${where}: next ${JSON.stringify(got)}, engine ${JSON.stringify(want)}`);
  });
  return out;
}

describe('the status agrees with the engine at every 10 minutes (M7-T08 defect)', () => {
  for (const [spanName, span] of Object.entries(SPANS))
    for (const [menuName, menu] of Object.entries(MENUS))
      it(`${spanName}: ${menuName}`, () => {
        for (const { channel, type } of ASKS)
          expect(disagreements(span, menu, channel, type), `${channel} ${type}`).toEqual([]);
      });

  it('covers the moments the defect was about', () => {
    const real = MENUS['last orders only (the real menu)']!;
    const take = (iso: string) => engineTakes(real, iso, 'AI_PHONE', 'PICKUP');
    // Worked by hand: Monday's limit is 21:50; Tuesday 00:30 is still Monday night; 04:00 turns the day.
    expect([take(at('2026-11-09', '21:49')), take(at('2026-11-09', '22:19'))]).toEqual([
      true,
      false,
    ]);
    expect([take(at('2026-11-10', '00:30')), take(at('2026-11-10', '04:00'))]).toEqual([
      false,
      true,
    ]);
    expect(engineTakes(real, at('2026-11-09', '22:19'), 'COUNTER', 'PICKUP')).toBe(true);
    expect(engineTakes(real, at('2026-11-09', '22:19'), 'PHONE', 'PICKUP')).toBe(true);
  });
});

/* ---------------- the clarification read on a STORE_CLOSED refusal ---------------- */

describe('the STORE_CLOSED clarification says what is true then (M7-T08 defect)', () => {
  const real = (): MenuDocument =>
    MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));
  const cart = CartSchema.parse({ lines: [{ itemId: 'pizza_cheese', variantId: 'large' }] });
  const refusal = (iso: string, menu: MenuDocument, type: FulfillmentType = 'PICKUP') => {
    const result = price(
      cart,
      menu,
      PricingContextSchema.parse({
        locationId: 'loc_hub',
        at: iso,
        timeZone: TZ,
        channel: 'AI_PHONE',
        fulfillmentType: type,
      }),
    );
    if (result.ok) throw new Error(`priced at ${iso}`);
    return result.errors;
  };
  const askFor = (iso: string, menu: MenuDocument, when: Record<string, unknown> = {}) =>
    clarifyForAgent(refusal(iso, menu), cart, menu, { at: iso, timeZone: TZ, ...when }).find(
      (c) => c.code === 'STORE_CLOSED',
    )?.ask;

  /** The real menu as it was until Q-27 (2026-11-23): last-order times, no opening hours. */
  const lastOnly = (): MenuDocument => ({ ...real(), hours: {} });

  it('a menu with last-order times only, at 22:19 and at 00:30', () => {
    const stopped = "We've stopped taking orders for tonight. Please call back tomorrow.";
    expect(askFor(at('2026-11-09', '22:19'), lastOnly())).toBe(stopped);
    expect(askFor(at('2026-11-10', '00:30'), lastOnly())).toBe(stopped);
    // The status route, given the same options, reads the same sentence.
    const s = storeStatus({}, at('2026-11-09', '22:19'), TZ, { lastOrder: real().lastOrder });
    expect(storeMessage(s)).toBe(stopped);
  });

  it('the real menu (hours since Q-27): every refusal names the next opening', () => {
    // Monday 2026-11-09: open 11:00 to 22:00, last orders 21:50. Friday the 13th: until 23:00, 22:50.
    const says = (day: string, time: string) => {
      const iso = at(day, time);
      const ask = askFor(iso, real());
      // The status route reads the same sentence.
      const status = storeStatus(real().hours, iso, TZ, { lastOrder: real().lastOrder });
      expect(storeMessage(status), `${day} ${time}`).toBe(ask);
      return ask;
    };
    expect(says('2026-11-09', '10:30')).toBe("We're closed right now. We open today at 11:00 AM.");
    expect(says('2026-11-09', '21:55')).toBe(
      "We've stopped taking orders for tonight. We open tomorrow at 11:00 AM.",
    );
    expect(says('2026-11-09', '22:19')).toBe(
      "We're closed right now. We open tomorrow at 11:00 AM.",
    );
    expect(says('2026-11-10', '00:30')).toBe("We're closed right now. We open today at 11:00 AM.");
    expect(says('2026-11-13', '22:55')).toBe(
      "We've stopped taking orders for tonight. We open tomorrow at 11:00 AM.",
    );
    expect(says('2026-11-13', '23:10')).toBe(
      "We're closed right now. We open tomorrow at 11:00 AM.",
    );
  });

  it('with hours: the next opening; closed by hours: unchanged', () => {
    const menu = { ...real(), hours: HOURS, lastOrder: LAST };
    expect(askFor(at('2026-11-11', '21:55'), menu)).toBe(
      "We've stopped taking orders for tonight. We open tomorrow at 11:00 AM.",
    );
    expect(askFor(at('2026-11-09', '22:19'), menu)).toBe(
      "We're closed right now. We open Wednesday at 11:00 AM.",
    );
  });

  it.each([
    [
      'last-order times only',
      lastOnly,
      "We've stopped taking delivery orders for tonight. Please call back tomorrow.",
    ],
    [
      'the real menu',
      real,
      "We've stopped taking delivery orders for tonight. We open tomorrow at 11:00 AM.",
    ],
  ] as const)(
    'a delivery refused at 21:30 is never told "We\'re open." (%s)',
    (_name, make, delivery) => {
      const menu = make();
      const errors = refusal(at('2026-11-09', '21:30'), menu, 'DELIVERY');
      const ask = (when: Record<string, unknown>) =>
        clarifyForAgent(errors, cart, menu, {
          at: at('2026-11-09', '21:30'),
          timeZone: TZ,
          ...when,
        }).find((c) => c.code === 'STORE_CLOSED')?.ask;
      expect(ask({ fulfillmentType: 'DELIVERY' })).toBe(delivery);
      // The order type not passed: pickup is open then, so the delivery reading is the true one.
      expect(ask({})).toBe(delivery);
    },
  );

  it('a refusal priced at another moment falls back to the engine sentence, not "open"', () => {
    const fallback = (menu: MenuDocument) =>
      clarifyForAgent(refusal(at('2026-11-09', '22:19'), menu), cart, menu, {
        at: at('2026-11-09', '18:00'),
        timeZone: TZ,
      }).find((c) => c.code === 'STORE_CLOSED')?.ask;
    expect(fallback(lastOnly())).toBe('We stop taking orders at 9:50 pm.');
    // The real menu is closed by its hours at 22:19 as well: the engine says that first.
    expect(fallback(real())).toBe('The store is open 11:00–22:00; it is 22:19 now.');
  });
});
