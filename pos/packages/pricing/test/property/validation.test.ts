/**
 * Property: validation is complete and precise. Every cart the arbitraries
 * build as valid prices ok; every cart with one rule broken fails with the
 * matching structured error pointing at the broken line (BLUEPRINT §9.1).
 */
import * as fc from 'fast-check';
import { CartSchema, type PricingError } from '@cassidys/contracts';
import { describe, expect, it } from 'vitest';
import { price } from '../../src/index';
import {
  INSTANTS,
  arbCart,
  arbContext,
  arbFixture,
  arbMutatedCart,
  context,
  expectOk,
  placeholderFixtures,
  type Fixture,
} from './arbitraries';

const RUNS = { numRuns: 1_000 } as const;
const fixtures = placeholderFixtures();

const PATH_PREFIX = /^(lines\.|couponCodes\.|context\.)/;

function expectWellFormed(errors: readonly PricingError[]): void {
  expect(errors.length).toBeGreaterThan(0);
  for (const e of errors) {
    expect(typeof e.code).toBe('string');
    expect(e.message.length).toBeGreaterThan(0);
    expect(e.path).toMatch(PATH_PREFIX);
    expect(Array.isArray(e.suggestions)).toBe(true);
  }
}

describe('validation', () => {
  it('every generated valid cart is schema-valid and prices ok:true (pickup / dine-in)', () => {
    fc.assert(
      fc.property(
        arbFixture(fixtures).chain((fx: Fixture) =>
          arbContext(fx).chain((ctx) => arbCart(fx, ctx).map((cart) => ({ fx, ctx, cart }))),
        ),
        ({ fx, ctx, cart }) => {
          expect(CartSchema.safeParse(cart).success).toBe(true);
          const q = expectOk(price(cart, fx.menu, ctx));
          expect(q.lines).toHaveLength(cart.lines.length);
          expect(q.lines.map((l) => l.lineId)).toEqual(cart.lines.map((l) => l.lineId));
        },
      ),
      RUNS,
    );
  });

  it('a cart with one rule broken fails with the matching code at the broken line', () => {
    fc.assert(
      fc.property(
        arbFixture(fixtures).chain((fx: Fixture) =>
          arbContext(fx).chain((ctx) => arbMutatedCart(fx, ctx).map((m) => ({ fx, ctx, m }))),
        ),
        ({ fx, ctx, m }) => {
          const r = price(m.cart, fx.menu, ctx);
          expect(r.ok).toBe(false);
          if (r.ok) return;
          expectWellFormed(r.errors);
          const matching = r.errors.filter(
            (e) => e.code === m.expectedCode && (e.path ?? '').startsWith(m.expectedPathPrefix),
          );
          expect(
            matching.length,
            `${m.kind}: expected ${m.expectedCode} at ${m.expectedPathPrefix}, got ${r.errors
              .map((e) => `${e.code}@${e.path ?? '?'}`)
              .join(', ')}`,
          ).toBeGreaterThan(0);
          const lineIndex = /^lines\.(\d+)/.exec(m.expectedPathPrefix)?.[1];
          if (lineIndex !== undefined) {
            const lineId = m.cart.lines[Number(lineIndex)]?.lineId;
            for (const e of matching) expect(e.lineId).toBe(lineId);
          }
        },
      ),
      RUNS,
    );
  });

  it('errors for the broken line do not stop the other lines from being checked (one mutation ⇒ errors only point at it)', () => {
    fc.assert(
      fc.property(
        arbFixture(fixtures).chain((fx: Fixture) =>
          arbContext(fx, { instants: [INSTANTS.SAT_EVENING] }).chain((ctx) =>
            arbMutatedCart(fx, ctx).map((m) => ({ fx, ctx, m })),
          ),
        ),
        ({ fx, ctx, m }) => {
          const r = price(m.cart, fx.menu, ctx);
          expect(r.ok).toBe(false);
          if (r.ok) return;
          for (const e of r.errors) {
            expect(e.path ?? '').toMatch(
              new RegExp(`^${m.expectedPathPrefix.replace('.', '\\.')}(\\.|$)`),
            );
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  const arbAnyContextQuote = arbFixture(fixtures).chain((fx: Fixture) =>
    arbContext(fx, { delivery: true }).chain((ctx) =>
      fc
        .oneof(
          arbCart(fx, ctx),
          arbMutatedCart(fx, ctx).map((m) => m.cart),
        )
        .map((cart) => ({ fx, ctx, cart })),
    ),
  );

  // M2-T14 found BELOW_DELIVERY_MINIMUM reported with `path: 'lines'`; it now
  // points at context.deliveryZoneId like the other delivery errors.
  it('when a quote fails under any context, every error path starts with "lines.", "couponCodes." or "context."', () => {
    const placeholder = fixtures.find((f) => f.name === 'placeholder');
    if (placeholder === undefined) throw new Error('placeholder fixture missing');
    // The shrunk counterexample (a soda delivered to the outer zone), so the expected failure does not depend on the seed.
    const belowMinimum = {
      fx: placeholder,
      ctx: context({ fulfillmentType: 'DELIVERY', deliveryZoneId: 'zone_b' }),
      cart: {
        lines: [
          { lineId: 'l1', itemId: 'soda_can', variantId: 'regular', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
    };
    fc.assert(
      fc.property(arbAnyContextQuote, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (r.ok) return;
        expectWellFormed(r.errors);
      }),
      { ...RUNS, examples: [[belowMinimum]] },
    );
  });

  it('when a quote fails under any context, every error has a code, a message and a path into the cart or context', () => {
    fc.assert(
      fc.property(arbAnyContextQuote, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (r.ok) return;
        expect(r.errors.length).toBeGreaterThan(0);
        for (const e of r.errors) {
          expect(e.message.length).toBeGreaterThan(0);
          expect(e.path).toMatch(PATH_PREFIX);
        }
      }),
      RUNS,
    );
  });
});
