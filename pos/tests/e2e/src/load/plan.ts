/**
 * The Friday-rush script, made from one seed (pos-testing skill, "Friday-rush simulation").
 * Pure: the same seed gives the same orders, carts, payments, faults and their shop times,
 * so a failure is replayed with `--seed`. The runner (rush.ts) plays it against the hub.
 *
 * Shop time: a Friday from 15:30 in the shop's zone (America/Los_Angeles), for `minutes`
 * (90 by default). The lunch specials are sold until 16:00 (the menu's rule), so the lunch
 * orders come first; the dinner rush builds after. Times here are minutes from 15:30.
 */

export const RUSH_START_TIME = '15:30';
export const SOLD_OUT_ITEM = 'wings_10';

/** Seeded random numbers (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Terminal = 'T1' | 'T2' | 'T3';
export type OrderType = 'PICKUP' | 'DELIVERY' | 'DINE_IN';
export type Source = 'STAFF' | 'WEB' | 'AI';

/** How the order is paid (ADR-0014: the POS records Cash or Credit; nothing is charged). */
export type Payment =
  | 'CASH_CHANGE'
  | 'CASH_EXACT'
  | 'CREDIT'
  /** Part on a card, the rest in cash. */
  | 'SPLIT_CREDIT_CASH'
  /** Two cards. */
  | 'SPLIT_TWO_CREDIT'
  /** Cash pressed by mistake, undone (manager PIN), then recorded as Credit. */
  | 'UNDO_THEN_CREDIT'
  /** Credit recorded; after the order is done a manager corrects it to Cash. */
  | 'CREDIT_CORRECTED_TO_CASH'
  /** Paid, completed, then a manager records part of the money given back. */
  | 'PAID_THEN_PART_REFUND'
  /** Paid, completed, then all of it given back. */
  | 'PAID_THEN_FULL_REFUND'
  /** Delivery: the driver collects cash at the door. */
  | 'DRIVER_CASH'
  /** Nothing is paid (a cancelled order, a pre-order for tomorrow left for tomorrow). */
  | 'NONE';

export type Special =
  | 'DRAFT_DISCARDED'
  | 'CANCEL_BEFORE_PAY'
  | 'CANCEL_AFTER_PAY'
  | 'EDIT_AFTER_SEND'
  | 'VOID_AFTER_SEND'
  | 'TWO_TERMINALS'
  | 'DUPLICATE_CREATE'
  | 'DUPLICATE_SUBMIT'
  | 'DUPLICATE_TENDER'
  | 'OUTSIDE_AREA'
  | 'SOLD_OUT_AT_SEND'
  | 'SOLD_OUT_AT_ORDER'
  | 'FAILED_DELIVERY'
  | 'KITCHEN_RECALL'
  | 'DUPLICATE_BUMP'
  /** Rung up seconds after the hub crashed: its commands get no answer and are sent again. */
  | 'DURING_RESTART';

export type LineKind =
  | 'CHEESE_LARGE'
  | 'HALF_AND_HALF'
  | 'SECTIONS'
  | 'SPECIALTY_NO_ONION'
  | 'MEDIUM_EXTRA_CHEESE'
  | 'XL_TWO_TOPPINGS'
  | 'WINGS'
  | 'BREADSTICKS'
  | 'GARLIC_BREAD'
  | 'SALAD'
  | 'SODA'
  | 'TWO_LITER';

export interface OrderScript {
  n: number;
  /** Shop minutes after the start when the customer orders. */
  at: number;
  source: Source;
  terminal: Terminal;
  type: OrderType;
  channel: 'COUNTER' | 'PHONE' | 'WEB' | 'AI_PHONE';
  customer: number;
  lines: LineKind[];
  lunch: boolean;
  coupon: 'LG2OFF' | 'XL3OFF' | 'MED1OFF' | undefined;
  /** Paid when ordering (phone prepay), or when the customer collects or finishes eating. */
  payWhen: 'AT_ORDER' | 'LATER';
  payment: Payment;
  /** Minutes after ordering it is wanted (a scheduled order), or 'TOMORROW'. */
  scheduled: number | 'TOMORROW' | undefined;
  specials: Special[];
  /** Minutes the customer takes to come for it once it is ready, or to finish eating. */
  linger: number;
}

export interface FaultPlan {
  printerDown: [number, number];
  printerDropAt: number;
  soldOutAt: number;
  backInStockAt: number;
  internetCut: [number, number];
  hubCrashAt: number;
  noSales: { at: number; who: 'CASHIER' | 'MANAGER' }[];
}

export interface RushPlan {
  seed: number;
  minutes: number;
  orders: OrderScript[];
  faults: FaultPlan;
}

export interface PlanOptions {
  orders?: number;
  minutes?: number;
  web?: number;
  ai?: number;
}

/** Fixed counts of the special cases (the rest of the mix is drawn at random). */
export const SPECIAL_COUNTS: Partial<Record<Special, number>> = {
  DRAFT_DISCARDED: 1,
  CANCEL_BEFORE_PAY: 3,
  CANCEL_AFTER_PAY: 2,
  EDIT_AFTER_SEND: 10,
  VOID_AFTER_SEND: 3,
  TWO_TERMINALS: 2,
  DUPLICATE_CREATE: 2,
  DUPLICATE_SUBMIT: 2,
  DUPLICATE_TENDER: 3,
  OUTSIDE_AREA: 1,
  SOLD_OUT_AT_SEND: 1,
  SOLD_OUT_AT_ORDER: 2,
  FAILED_DELIVERY: 1,
  KITCHEN_RECALL: 1,
  DUPLICATE_BUMP: 2,
  DURING_RESTART: 2,
};
export const PAYMENT_COUNTS: Partial<Record<Payment, number>> = {
  SPLIT_CREDIT_CASH: 5,
  SPLIT_TWO_CREDIT: 3,
  UNDO_THEN_CREDIT: 3,
  CREDIT_CORRECTED_TO_CASH: 3,
  PAID_THEN_PART_REFUND: 2,
  PAID_THEN_FULL_REFUND: 1,
};
export const SCHEDULED_LATER = 6;
export const SCHEDULED_TOMORROW = 2;
export const LUNCH_ORDERS = 8;
export const COUPON_ORDERS = 12;

const TERMINALS: Terminal[] = ['T1', 'T2', 'T3'];
/** Customers 0..59 live inside the circle, 60..98 are counter regulars, 99 is far away. */
export const OUTSIDE_CUSTOMER = 99;
const DELIVERY_CUSTOMERS = 60;

export function makePlan(seed: number, options: PlanOptions = {}): RushPlan {
  const total = options.orders ?? 250;
  const minutes = options.minutes ?? 90;
  const webCount = options.web ?? 10;
  const aiCount = options.ai ?? 10;
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => {
    const v = xs[Math.floor(r() * xs.length)];
    if (v === undefined) throw new Error('empty choice');
    return v;
  };
  const scale = (m: number) => (m * minutes) / 90;
  const faults: FaultPlan = {
    printerDown: [scale(20), scale(23.5)],
    printerDropAt: scale(30),
    soldOutAt: scale(40),
    backInStockAt: scale(75),
    internetCut: [scale(45), scale(55)],
    hubCrashAt: scale(60),
    noSales: [
      { at: scale(12), who: 'CASHIER' },
      { at: scale(50), who: 'MANAGER' },
      { at: scale(80), who: 'MANAGER' },
    ],
  };
  const lastOrder = minutes - scale(8);
  const inCut = (t: number) => t >= faults.internetCut[0] - 1 && t <= faults.internetCut[1] + 1;

  // Arrival times: evenly spread with jitter, a little busier in the middle (the rush).
  const times = Array.from({ length: total }, (_, i) => {
    const u = (i + r()) / total;
    const warped = u - (0.1 * Math.sin(2 * Math.PI * u)) / (2 * Math.PI);
    return Math.round(warped * lastOrder * 100) / 100;
  }).sort((a, b) => a - b);

  // Which arrivals come from the website and the phone agent (never during the cut for the
  // agent, which reaches the hub over the internet; website orders wait it out).
  const indices = times.map((_, i) => i);
  const sources = new Map<number, Source>();
  const spread = (count: number, source: Source, allowed: (t: number) => boolean) => {
    for (let k = 0; k < count; k++) {
      const target = ((k + 0.5) / count) * lastOrder;
      const candidates = indices.filter(
        (i) => !sources.has(i) && allowed(times[i] ?? 0) && (times[i] ?? 0) >= scale(4),
      );
      const best = candidates.reduce((a, b) =>
        Math.abs((times[a] ?? 0) - target) <= Math.abs((times[b] ?? 0) - target) ? a : b,
      );
      sources.set(best, source);
    }
  };
  spread(webCount, 'WEB', () => true);
  spread(aiCount, 'AI', (t) => !inCut(t));

  let deliveryCustomer = 0;
  const seenDelivery = new Set<number>();
  const orders: OrderScript[] = times.map((at, n) => {
    const source = sources.get(n) ?? 'STAFF';
    const terminal = pick(TERMINALS);
    let type: OrderType;
    if (source !== 'STAFF') type = 'PICKUP';
    else {
      const x = r();
      type = x < 0.42 ? 'PICKUP' : x < 0.8 ? 'DELIVERY' : 'DINE_IN';
    }
    let customer: number;
    if (type === 'DELIVERY') {
      // During the internet cut only addresses the shop already looked up (last known).
      if (inCut(at) && seenDelivery.size > 0) customer = pick([...seenDelivery]);
      else {
        customer = deliveryCustomer % DELIVERY_CUSTOMERS;
        deliveryCustomer += 1;
      }
      seenDelivery.add(customer);
    } else customer = 60 + Math.floor(r() * 39);
    const channel =
      source === 'WEB'
        ? 'WEB'
        : source === 'AI'
          ? 'AI_PHONE'
          : type === 'DELIVERY' || r() < 0.3
            ? 'PHONE'
            : 'COUNTER';
    const lineCount = 1 + Math.floor(r() * 3);
    const lines: LineKind[] = [];
    const simple: LineKind[] = ['CHEESE_LARGE', 'BREADSTICKS', 'GARLIC_BREAD', 'SODA', 'TWO_LITER'];
    const all: LineKind[] = [
      'CHEESE_LARGE',
      'HALF_AND_HALF',
      'HALF_AND_HALF',
      'SECTIONS',
      'SPECIALTY_NO_ONION',
      'MEDIUM_EXTRA_CHEESE',
      'XL_TWO_TOPPINGS',
      'BREADSTICKS',
      'GARLIC_BREAD',
      'SALAD',
      'SODA',
      'TWO_LITER',
    ];
    for (let i = 0; i < lineCount; i++) lines.push(pick(source === 'STAFF' ? all : simple));
    // Wings until they sell out (and after they are back).
    if (
      source === 'STAFF' &&
      r() < 0.12 &&
      (at < faults.soldOutAt - 1 || at > faults.backInStockAt + 1)
    )
      lines.push('WINGS');
    const payWhen: OrderScript['payWhen'] =
      type === 'DELIVERY'
        ? r() < 0.4
          ? 'AT_ORDER'
          : 'LATER'
        : type === 'PICKUP' && channel === 'PHONE' && r() < 0.5
          ? 'AT_ORDER'
          : 'LATER';
    const payment: Payment =
      type === 'DELIVERY'
        ? payWhen === 'AT_ORDER'
          ? 'CREDIT'
          : 'DRIVER_CASH'
        : payWhen === 'AT_ORDER'
          ? 'CREDIT'
          : pick(['CASH_CHANGE', 'CASH_CHANGE', 'CREDIT', 'CREDIT', 'CREDIT', 'CASH_EXACT']);
    return {
      n,
      at,
      source,
      terminal,
      type,
      channel,
      customer,
      lines,
      lunch: false,
      coupon: undefined,
      payWhen,
      payment,
      scheduled: undefined,
      specials: [],
      linger: Math.round((1 + r() * 12) * 10) / 10,
    };
  });

  // Fixed counts, each given to orders drawn at random among those it suits.
  const staffOrders = (f: (o: OrderScript) => boolean) =>
    orders.filter(
      (o) => o.source === 'STAFF' && o.specials.length === 0 && o.scheduled === undefined && f(o),
    );
  const take = (count: number, f: (o: OrderScript) => boolean, apply: (o: OrderScript) => void) => {
    for (let k = 0; k < count; k++) {
      const pool = staffOrders(f);
      if (pool.length === 0) throw new Error('The plan has too few orders for its special cases');
      apply(pick(pool));
    }
  };
  const counterLater = (o: OrderScript) => o.type !== 'DELIVERY' && o.payWhen === 'LATER';
  const notNearFaults = (o: OrderScript) =>
    Math.abs(o.at - faults.hubCrashAt) > 3 && !inCut(o.at) && o.at < lastOrder - scale(10);

  const special = (
    s: Special,
    f: (o: OrderScript) => boolean,
    apply?: (o: OrderScript) => void,
  ) => {
    take(SPECIAL_COUNTS[s] ?? 0, f, (o) => {
      o.specials.push(s);
      apply?.(o);
    });
  };
  const plain = (o: OrderScript) => plainPayment(o.payment) && !o.lunch;
  // The ones tied to a narrow stretch of the evening first, while their orders are free.
  // Two customers walk up just after the hub crashed (3 and 6 shop seconds after it, inside
  // the runner's 1.5 s pause before the restart at any clock factor up to 30x).
  let restartOrder = 0;
  special(
    'DURING_RESTART',
    (o) => Math.abs(o.at - faults.hubCrashAt) < scale(6) && counterLater(o) && plain(o),
    (o) => {
      restartOrder += 1;
      o.at = faults.hubCrashAt + restartOrder * 0.05;
    },
  );
  special(
    'OUTSIDE_AREA',
    (o) => o.type === 'DELIVERY' && o.at < scale(30) && plain(o),
    (o) => {
      o.customer = OUTSIDE_CUSTOMER;
      o.payWhen = 'LATER';
      o.payment = 'CREDIT';
    },
  );
  special(
    'SOLD_OUT_AT_SEND',
    (o) =>
      o.at > faults.soldOutAt - scale(6) &&
      o.at < faults.soldOutAt - scale(0.5) &&
      counterLater(o) &&
      plain(o),
    (o) => {
      o.lines.push('WINGS');
    },
  );
  special(
    'SOLD_OUT_AT_ORDER',
    (o) =>
      o.at > faults.soldOutAt + scale(2) &&
      o.at < faults.backInStockAt - scale(2) &&
      counterLater(o) &&
      plain(o) &&
      notNearFaults(o),
    (o) => {
      o.lines.push('WINGS');
    },
  );
  take(
    LUNCH_ORDERS,
    (o) => !o.lunch && o.at < scale(22) && o.type !== 'DELIVERY',
    (o) => {
      o.lunch = true;
    },
  );
  take(
    COUPON_ORDERS,
    (o) => !o.lunch && o.coupon === undefined,
    (o) => {
      o.coupon = pick(['LG2OFF', 'XL3OFF', 'MED1OFF'] as const);
      o.lines.push(
        o.coupon === 'LG2OFF'
          ? 'CHEESE_LARGE'
          : o.coupon === 'XL3OFF'
            ? 'XL_TWO_TOPPINGS'
            : 'MEDIUM_EXTRA_CHEESE',
      );
    },
  );
  for (const [payment, count] of Object.entries(PAYMENT_COUNTS) as [Payment, number][])
    take(
      count,
      (o) => counterLater(o) && !o.lunch && o.payment !== 'NONE' && plainPayment(o.payment),
      (o) => {
        o.payment = payment;
      },
    );
  special(
    'DRAFT_DISCARDED',
    (o) => plain(o) && o.type !== 'DELIVERY',
    (o) => {
      o.payment = 'NONE';
    },
  );
  special(
    'CANCEL_BEFORE_PAY',
    (o) => plain(o) && counterLater(o) && notNearFaults(o),
    (o) => {
      o.payment = 'NONE';
    },
  );
  special(
    'CANCEL_AFTER_PAY',
    (o) => plain(o) && o.type === 'PICKUP' && notNearFaults(o),
    (o) => {
      o.payWhen = 'AT_ORDER';
      o.payment = 'CASH_CHANGE';
    },
  );
  // A sent order changed (Q-73) under the owner's note 11 (2026-11-25): no manager while no
  // payment is recorded on it, a manager's PIN once one is. Every second one is paid
  // when it is ordered, so the rush sees both rules. Changing when these orders pay draws no
  // random number and touches no later pool (each takes only orders with no special yet).
  let edits = 0;
  special(
    'EDIT_AFTER_SEND',
    (o) => counterLater(o) && notNearFaults(o),
    (o) => {
      edits += 1;
      if (edits % 2 === 0 && ['CASH_CHANGE', 'CASH_EXACT', 'CREDIT'].includes(o.payment))
        o.payWhen = 'AT_ORDER';
    },
  );
  special(
    'VOID_AFTER_SEND',
    (o) => counterLater(o) && notNearFaults(o),
    (o) => {
      o.lines.push('BREADSTICKS');
    },
  );
  special('TWO_TERMINALS', (o) => counterLater(o) && notNearFaults(o) && o.at > scale(30));
  special('DUPLICATE_CREATE', (o) => plain(o) && notNearFaults(o));
  special('DUPLICATE_SUBMIT', (o) => plain(o) && notNearFaults(o));
  special('DUPLICATE_TENDER', (o) => counterLater(o) && plain(o) && notNearFaults(o));
  special(
    'FAILED_DELIVERY',
    (o) => o.type === 'DELIVERY' && o.payment === 'DRIVER_CASH' && notNearFaults(o),
  );
  special('KITCHEN_RECALL', (o) => counterLater(o) && notNearFaults(o));
  special('DUPLICATE_BUMP', (o) => counterLater(o) && notNearFaults(o));

  // Scheduled for later tonight (the hub fires them on its own) and for tomorrow.
  let made = 0;
  for (const o of orders) {
    if (made >= SCHEDULED_LATER) break;
    if (o.source !== 'STAFF' || o.specials.length || o.lunch || o.at < scale(5) || o.at > scale(30))
      continue;
    if (!plainPayment(o.payment) || r() < 0.5) continue;
    o.scheduled = Math.round(scale(40 + r() * 15));
    made += 1;
  }
  let tomorrow = 0;
  for (const o of [...orders].reverse()) {
    if (tomorrow >= SCHEDULED_TOMORROW) break;
    if (
      o.source !== 'STAFF' ||
      o.specials.length ||
      o.lunch ||
      o.scheduled !== undefined ||
      o.type !== 'PICKUP'
    )
      continue;
    if (!plainPayment(o.payment) || o.at > lastOrder - scale(15)) continue;
    o.scheduled = 'TOMORROW';
    o.payWhen = tomorrow === 0 ? 'AT_ORDER' : 'LATER';
    o.payment = tomorrow === 0 ? 'CREDIT' : 'NONE';
    tomorrow += 1;
  }
  if (made < SCHEDULED_LATER || tomorrow < SCHEDULED_TOMORROW)
    throw new Error('The plan has too few orders for its scheduled orders');
  return { seed, minutes, orders, faults };
}

function plainPayment(p: Payment): boolean {
  return ['CASH_CHANGE', 'CASH_EXACT', 'CREDIT', 'DRIVER_CASH'].includes(p);
}

/** The plan's mix, for the report and for checking that a replay ran the same thing. */
export function planCounts(plan: RushPlan): Record<string, number> {
  const counts: Record<string, number> = {};
  const add = (k: string) => {
    counts[k] = (counts[k] ?? 0) + 1;
  };
  for (const o of plan.orders) {
    add(`orders`);
    add(`type ${o.type}`);
    add(`source ${o.source}`);
    add(`payment ${o.payment}`);
    if (o.lunch) add('lunch special');
    if (o.coupon) add('coupon');
    if (o.lines.includes('HALF_AND_HALF')) add('half-and-half pizza');
    if (o.lines.includes('SECTIONS')) add('two-specialty halves');
    if (o.scheduled === 'TOMORROW') add('scheduled tomorrow');
    else if (o.scheduled !== undefined) add('scheduled later tonight');
    for (const s of o.specials) add(`special ${s}`);
    if (o.specials.includes('EDIT_AFTER_SEND') && o.payWhen === 'AT_ORDER')
      add('special EDIT_AFTER_SEND paid first');
  }
  return counts;
}
