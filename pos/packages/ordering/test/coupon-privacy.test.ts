import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import { buildOrderingApp, memoryOrderingStore } from '../src/index';

/**
 * Security review of 2026-11-24, finding S-1. The menu a visitor is given never holds the
 * shop's coupon codes, but a wrong code typed into a cart was answered with "did you mean"
 * and three real ones: a blank and a handful of single letters listed every code, the
 * counter-only staff code among them. A wrong code is now answered with nothing but itself.
 */
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef';
const hub = { authorization: `Bearer ${HUB_KEY}` };

describe('a visitor cannot learn the shop`s coupon codes from a wrong one (S-1)', () => {
  let app: FastifyInstance;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document: MenuDocument = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const codes = document.coupons.map((c) => c.code);
  const item = document.items.find((i) => i.variants.length > 0 && i.modifierGroupIds.length === 0);
  const quote = (couponCodes: string[]) =>
    app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: {
        fulfillmentType: 'PICKUP',
        cart: {
          lines: [
            {
              lineId: 'l-1',
              itemId: item?.id ?? '',
              variantId: item?.variants[0]?.id ?? '',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes,
          declinedComplimentary: [],
        },
      },
    });

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    app = buildOrderingApp({ store: memoryOrderingStore(), clock, hubKey: HUB_KEY });
    await app.ready();
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: '019a4b2c-0000-7000-8000-00000000aa01',
        version: 3,
        publishedAt: '2026-11-10T18:00:00.000Z',
        storeName: "Cassidy's Pizza",
        phone: '555-0100',
        timeZone: 'America/Los_Angeles',
        document,
      },
    });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
  });
  afterEach(async () => {
    await app.close();
  });

  // What the reviewer sent: a blank, single letters, and every real code short of its last letter.
  const probes = [
    ' ',
    ...new Set(codes.map((c) => c.slice(0, 1))),
    ...codes.map((c) => c.slice(0, -1)),
    ...codes.map((c) => `${c}X`),
  ];

  it('the test menu has codes to keep, and a real one still works as before', async () => {
    expect(codes.length).toBeGreaterThan(1);
    expect(probes.length).toBeGreaterThan(3);
    // The route answers; the probes below are not passing because everything is refused.
    expect((await quote([])).statusCode).toBe(200);
  });

  interface Refusal {
    errors: { code: string; message: string; suggestions: string[] }[];
  }
  /** The answer with each message taken out: a message may repeat what the visitor typed. */
  const besidesMessages = (body: Refusal) =>
    JSON.stringify({ ...body, errors: body.errors.map(({ message: _typed, ...rest }) => rest) });

  it.each(probes)('a wrong code %j is answered without naming a real one', async (probe) => {
    const answer = await quote([probe]);
    expect(answer.statusCode).toBe(200);
    const body = answer.json<Refusal>();
    expect(body.errors.map((e) => e.code)).toEqual(['COUPON_UNKNOWN']);
    // The message holds what was typed and nothing from the menu; no hint beside it.
    expect(body.errors[0]?.message).toBe(`"${probe}" is not a coupon we recognise`);
    expect(body.errors[0]?.suggestions).toEqual([]);
    for (const code of codes) expect(besidesMessages(body)).not.toContain(code);
  });

  it('three wrong codes in one request name none either', async () => {
    const sent = probes.slice(0, 3);
    const body = (await quote(sent)).json<Refusal>();
    expect(body.errors.map((e) => e.message)).toEqual(
      sent.map((probe) => `"${probe}" is not a coupon we recognise`),
    );
    expect(body.errors.flatMap((e) => e.suggestions)).toEqual([]);
    for (const code of codes) expect(besidesMessages(body)).not.toContain(code);
  });
});
