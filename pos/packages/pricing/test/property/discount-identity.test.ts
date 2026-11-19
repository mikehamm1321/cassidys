/**
 * Property (audit A9-01): whatever the discounts (an automatic deal, entered codes and a
 * staff discount together, percentages above 100% included, as an old published menu could
 * carry them), the quote's discount is exactly what the lines carry, and no line is
 * discounted below zero.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { placeholderMenuInput } from '@cassidys/testing';
import { price } from '../../src/index';
import { arbCart, arbContext, arbManualDiscount, fixture, sumBy } from './arbitraries';

const RUNS = { numRuns: 500 } as const;

/** Placeholder menu, every discount may stack, plus three always-on test coupons. */
function stackingMenu(): MenuDocument {
  const input = placeholderMenuInput();
  input.policies = { ...input.policies, couponStacking: 'ANY' };
  input.coupons = [
    ...(input.coupons ?? []),
    {
      id: 'prop_auto',
      code: 'PROP_AUTO',
      description: 'Automatic BOGO',
      type: 'BOGO',
      bogo: { buy: 1, get: 1, discountBps: 5000 },
      automatic: true,
      stackable: true,
    },
    {
      id: 'prop_pct',
      code: 'PROPPCT',
      description: 'Percent',
      type: 'PERCENT',
      percentBps: 1000,
      stackable: true,
    },
    {
      id: 'prop_bogo',
      code: 'PROPBOGO',
      description: 'BOGO code',
      type: 'BOGO',
      bogo: { buy: 1, get: 1, discountBps: 10000 },
      stackable: true,
    },
  ];
  return MenuDocumentSchema.parse(input);
}

/** The test coupons' percentages, up to 999.99% (what the admin allowed before the cap). */
const arbBps = fc.integer({ min: 1, max: 99_999 });

const base = fixture('stacking', stackingMenu());

const arbInput = fc.record({ autoBps: arbBps, pctBps: arbBps, bogoBps: arbBps }).chain((bps) => {
  const menu = structuredClone(base.menu);
  for (const c of menu.coupons) {
    if (c.id === 'prop_auto' && c.bogo !== undefined) c.bogo.discountBps = bps.autoBps;
    if (c.id === 'prop_pct') c.percentBps = bps.pctBps;
    if (c.id === 'prop_bogo' && c.bogo !== undefined) c.bogo.discountBps = bps.bogoBps;
  }
  const fx = fixture('stacking', menu);
  return arbContext(fx).chain((ctx) =>
    fc
      .tuple(
        arbCart(fx, ctx, { coupons: false, manualDiscount: false, minLines: 2 }),
        fc.subarray(['PROPPCT', 'PROPBOGO']),
        fc.option(arbManualDiscount, { nil: undefined }),
      )
      .map(([cart, couponCodes, manual]) => ({
        fx,
        ctx,
        cart: {
          ...cart,
          couponCodes,
          ...(manual === undefined ? {} : { manualDiscount: manual }),
        },
      })),
  );
});

describe('discount identity (A9-01)', () => {
  it('Σ line.discountCents = quote discountCents = Σ −adjustments; each line discount ≤ its extended', () => {
    let priced = 0;
    fc.assert(
      fc.property(arbInput, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (!r.ok) return; // e.g. a BOGO code with too few pizzas: not this property's concern
        priced++;
        const onLines = sumBy(r.lines, (l) => l.discountCents);
        expect(r.discountCents).toBe(onLines);
        expect(sumBy(r.adjustments, (a) => (a.cents < 0 ? -a.cents : 0))).toBe(onLines);
        for (const l of r.lines) {
          expect(l.discountCents).toBeGreaterThanOrEqual(0);
          expect(l.discountCents).toBeLessThanOrEqual(l.extendedCents);
        }
        // Each adjustment takes no more than its own lines cost.
        for (const a of r.adjustments) {
          const own = sumBy(
            r.lines.filter((l) => a.lineIds.includes(l.lineId)),
            (l) => l.extendedCents,
          );
          expect(-a.cents).toBeLessThanOrEqual(own);
        }
        expect(r.totalCents).toBeGreaterThanOrEqual(0);
      }),
      RUNS,
    );
    // Guard against a property that silently checks nothing.
    expect(priced).toBeGreaterThan(RUNS.numRuns / 4);
  });
});
