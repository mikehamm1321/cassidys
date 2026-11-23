import { describe, expect, it } from 'vitest';
import type { AiOrderForHub, AiRelayResult, OrderSnapshot } from '@cassidys/contracts';
import { fakeClock } from '@cassidys/testing';
import {
  AI_RELAY_UNRECORDED_GRACE_MS,
  AiRelayIntake,
  type AiRelayClient,
  type AiRelayHub,
} from '../src/online/ai-intake';
import { AI_RELAY_ACTOR, aiAnswer } from '../src/orders/ai-create';

/**
 * Review of M7-T13 (2026-11-16), finding 1. The hub writes an order and then the record of
 * the call that asked for it, as two writes. A second hub process that starts between them
 * (it takes the lease over and looks for unanswered orders at once) saw a draft with no
 * record, took it back and answered REFUSED, while the first process answered PLACED from the
 * snapshot it had made: the caller could be told "sent to the team" about a cancelled order.
 */
const START = '2026-11-11T19:00:00.000Z';
const ORDER = {
  id: '0192f1a2-0000-7000-8000-000000000001',
  externalOrderId: 'call-1',
  receivedAt: START,
  caller: { name: 'Dana' },
  fulfillment: { type: 'PICKUP' },
  cart: {
    lines: [{ itemId: 'b', variantId: 'r', quantity: 1, modifiers: [] }],
    declinedComplimentary: [],
  },
  menuVersionId: '0192f1a2-0000-7000-8000-0000000000aa',
  quotedTotalCents: 1_000,
} as unknown as AiOrderForHub;
const snap = (over: Partial<OrderSnapshot> = {}) =>
  ({
    id: ORDER.id,
    locationId: 'loc',
    revision: 1,
    channel: 'AI_PHONE',
    fulfillment: { type: 'PICKUP' },
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    cart: { ...ORDER.cart, couponCodes: [] },
    menuVersionId: ORDER.menuVersionId,
    pricedAt: START,
    submittedAt: null,
    quote: {
      ok: true,
      lines: [],
      adjustments: [],
      fees: [],
      subtotalCents: 900,
      discountCents: 0,
      feeCents: 0,
      taxCents: 100,
      totalCents: 1_000,
    },
    createdBy: AI_RELAY_ACTOR,
    createdAt: START,
    updatedAt: START,
    ...over,
  }) as OrderSnapshot;

/** Two hub processes on one database, and a service that keeps the first result it is given. */
function twoHubs() {
  const clock = fakeClock(START);
  const db: {
    order?: OrderSnapshot;
    request?: { externalOrderId: string; quotedTotalCents: number };
  } = {};
  let cancelled = false;
  let release!: () => void;
  const recordGate = new Promise<void>((r) => (release = r));
  let wrote!: () => void;
  const orderWritten = new Promise<void>((r) => (wrote = r));
  const hub: AiRelayHub = {
    // The order first, then (once released) the record of the call: two writes.
    create: async (o, onWrite) => {
      onWrite();
      db.order = snap();
      wrote();
      await recordGate;
      db.request = { externalOrderId: o.externalOrderId, quotedTotalCents: o.quotedTotalCents };
      const made = snap();
      return { created: true, snapshot: made, response: aiAnswer(made, o.externalOrderId) };
    },
    get: () => Promise.resolve(db.order),
    request: () => Promise.resolve(db.request as never),
    takeBack: () => {
      db.order = snap({ fulfillmentStatus: 'CANCELLED', revision: 2 });
      cancelled = true;
      return Promise.resolve(db.order);
    },
    cancelledByRelay: () => Promise.resolve(cancelled),
    relayedSince: () => Promise.resolve(db.order === undefined ? [] : [db.order.id]),
  };
  const sent: string[] = [];
  let kept: AiRelayResult | undefined;
  const client = (name: string, pulls: unknown[][]): AiRelayClient => ({
    pull: () => Promise.resolve(pulls.shift() ?? []),
    claim: () => Promise.resolve('CLAIMED'),
    result: (_id, r) => {
      sent.push(`${name}:${r.outcome}`);
      kept ??= r;
      return Promise.resolve(JSON.stringify(kept) === JSON.stringify(r) ? 'OK' : 'SETTLED');
    },
  });
  const log = { info: () => undefined, warn: () => undefined };
  const make = (name: string, pulls: unknown[][]) =>
    new AiRelayIntake({
      client: client(name, pulls),
      hub,
      clock,
      log,
      holdSeconds: 0,
      now: () => clock.nowMs(),
    });
  return {
    a: make('A', [[ORDER]]),
    b: make('B', []),
    clock,
    db,
    sent,
    kept: () => kept,
    orderWritten,
    release,
    signal: new AbortController().signal,
  };
}
const settled = () => new Promise((r) => setTimeout(r, 20));

describe('two hub processes and one phone order in flight (M7-T13 review)', () => {
  it('leaves a draft alone while the record of its call may still be on its way', async () => {
    const t = twoHubs();
    const a = t.a.step(t.signal);
    await t.orderWritten;
    // B starts now: the order is there, the record of the call is not yet.
    await t.b.step(t.signal);
    expect(t.db.order?.fulfillmentStatus).toBe('DRAFT');
    expect(t.sent).toEqual([]);
    t.release();
    await a;
    // B looks again later and agrees with A.
    t.clock.advance(AI_RELAY_UNRECORDED_GRACE_MS + 30_000);
    await t.b.step(t.signal);
    await settled();
    expect(t.db.order?.fulfillmentStatus).toBe('DRAFT');
    expect(new Set(t.sent)).toEqual(new Set(['A:PLACED', 'B:PLACED']));
    expect(t.kept()?.outcome).toBe('PLACED');
  });

  it('takes back a draft whose record never came, and the first process then says so too', async () => {
    const t = twoHubs();
    const a = t.a.step(t.signal);
    await t.orderWritten;
    // A is stuck between its two writes for longer than the grace: B may clear the draft up.
    t.clock.advance(AI_RELAY_UNRECORDED_GRACE_MS + 1_000);
    await t.b.step(t.signal);
    await settled();
    expect(t.db.order?.fulfillmentStatus).toBe('CANCELLED');
    expect(t.sent).toEqual(['B:REFUSED']);
    // A comes back to life: it reads the order as it is now, and never says PLACED.
    t.release();
    await a;
    await settled();
    expect(t.sent).not.toContain('A:PLACED');
    expect(t.kept()?.outcome).toBe('REFUSED');
  });
});
