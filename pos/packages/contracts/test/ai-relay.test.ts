import { describe, expect, it } from 'vitest';
import {
  AI_RELAY_HOLD_MAX_SECONDS,
  AiOrderForHubSchema,
  AiRelayPullQuerySchema,
  AiRelayResultSchema,
} from '../src';

const order = {
  id: '0190a1e2-15d2-7f77-938b-a2f205b29536',
  externalOrderId: 'call-4144ca468db94a56',
  receivedAt: '2026-11-16T18:30:00.000Z',
  caller: { name: 'Dana', phone: '+18315550100' },
  fulfillment: { type: 'PICKUP' },
  cart: { lines: [{ itemId: 'pizza_cheese', variantId: 'large' }] },
  menuVersionId: '0190a1e2-2fd4-7391-a897-5d3bbc6d7a90',
  quotedTotalCents: 2402,
};

describe('AI relay contracts (M7-T13)', () => {
  it('a phone order travels to the hub with the cart rules of the AI route', () => {
    expect(AiOrderForHubSchema.safeParse(order).success).toBe(true);
    // No price and no discount can ride along, on the cart or on the order.
    const priced = { ...order, cart: { lines: [{ ...order.cart.lines[0], priceCents: 1 }] } };
    expect(AiOrderForHubSchema.safeParse(priced).success).toBe(false);
    expect(AiOrderForHubSchema.safeParse({ ...order, discount: 100 }).success).toBe(false);
    const empty = { ...order, cart: { lines: [] } };
    expect(AiOrderForHubSchema.safeParse(empty).success).toBe(false);
  });

  it('the hub may hold its pull, but not for ever', () => {
    expect(AiRelayPullQuerySchema.parse({}).hold).toBe(0);
    expect(AiRelayPullQuerySchema.parse({ hold: '20' }).hold).toBe(20);
    const tooLong = { hold: String(AI_RELAY_HOLD_MAX_SECONDS + 1) };
    expect(AiRelayPullQuerySchema.safeParse(tooLong).success).toBe(false);
  });

  it('a refusal says why in a code and plain words; a placed order carries the hub answer', () => {
    const refused = { outcome: 'REFUSED', code: 'PRICE_CHANGED', message: 'The price changed.' };
    expect(AiRelayResultSchema.safeParse(refused).success).toBe(true);
    expect(AiRelayResultSchema.safeParse({ ...refused, code: 'BECAUSE' }).success).toBe(false);
    expect(AiRelayResultSchema.safeParse({ ...refused, message: '' }).success).toBe(false);
    // PLACED without the hub's order answer is not a result.
    expect(AiRelayResultSchema.safeParse({ outcome: 'PLACED' }).success).toBe(false);
  });
});
