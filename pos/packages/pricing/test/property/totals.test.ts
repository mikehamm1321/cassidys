/**
 * Property: every ok quote is arithmetically coherent (BLUEPRINT §9.1, §9.2,
 * principle 3). Nothing here checks a specific price; it checks that the
 * pieces of a quote always add up to each other.
 */
import * as fc from 'fast-check';
import { cents, percentOf } from '@cassidys/domain';
import { describe, expect, it } from 'vitest';
import { price } from '../../src/index';
import {
  arbCart,
  arbContext,
  arbFixture,
  placeholderFixtures,
  sumBy,
  type Fixture,
} from './arbitraries';

const RUNS = { numRuns: 1_000 } as const;
const fixtures = placeholderFixtures();

/** A fixture, a context (pickup, dine-in or delivery) and a valid cart for it. */
const arbQuoteInput = arbFixture(fixtures).chain((fx: Fixture) =>
  arbContext(fx, { delivery: true }).chain((ctx) =>
    arbCart(fx, ctx).map((cart) => ({ fx, ctx, cart })),
  ),
);

describe('totals: sum of parts', () => {
  it('subtotal = Σ extended; extended = unit × quantity; unit = Σ components', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (!r.ok) return; // delivery minimums etc. are not this property's concern
        expect(r.subtotalCents).toBe(sumBy(r.lines, (l) => l.extendedCents));
        for (const line of r.lines) {
          expect(line.extendedCents).toBe(line.unitCents * line.quantity);
          expect(line.unitCents).toBe(sumBy(line.components, (c) => c.cents));
        }
      }),
      RUNS,
    );
  });

  it('discountCents = Σ line.discountCents = Σ −adjustment.cents over adjustments allocated to lines', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (!r.ok) return;
        const allocated = sumBy(r.lines, (l) => l.discountCents);
        const negativeWithLines = sumBy(
          r.adjustments.filter((a) => a.cents < 0 && a.lineIds.length > 0),
          (a) => -a.cents,
        );
        const negativeWithoutLines = r.adjustments.filter(
          (a) => a.cents < 0 && a.lineIds.length === 0,
        );
        expect(negativeWithoutLines).toEqual([]);
        expect(allocated).toBe(negativeWithLines);
        expect(r.discountCents).toBe(allocated);
        expect(r.discountCents).toBeLessThanOrEqual(r.subtotalCents);
      }),
      RUNS,
    );
  });

  it('taxable = extended − discount per line, never negative', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (!r.ok) return;
        for (const line of r.lines) {
          expect(line.taxableCents).toBe(line.extendedCents - line.discountCents);
          expect(line.taxableCents).toBeGreaterThanOrEqual(0);
          expect(line.discountCents).toBeGreaterThanOrEqual(0);
        }
      }),
      RUNS,
    );
  });

  it('tax per category = half-up(taxable × rate ÷ 10000) on the lines (and taxable fees) of that category; taxCents = Σ taxes', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (!r.ok) return;
        expect(r.taxCents).toBe(sumBy(r.taxes, (t) => t.taxCents));
        const seen = new Set<string>();
        for (const t of r.taxes) {
          expect(seen.has(t.taxCategoryId)).toBe(false); // one line per category
          seen.add(t.taxCategoryId);
          const category = fx.menu.taxCategories.find((c) => c.id === t.taxCategoryId);
          expect(category).toBeDefined();
          expect(t.rateBps).toBe(category?.rateBps);
          const base =
            sumBy(
              r.lines.filter((l) => l.taxCategoryId === t.taxCategoryId),
              (l) => l.taxableCents,
            ) +
            sumBy(
              r.fees.filter((f) => f.taxable && f.taxCategoryId === t.taxCategoryId),
              (f) => f.cents,
            );
          expect(t.taxableCents).toBe(base);
          expect(t.taxCents).toBe(base > 0 ? percentOf(cents(base), t.rateBps, 'HALF_UP') : 0);
        }
        // Every line's category got a tax line, even at 0 bps.
        for (const l of r.lines) expect(seen.has(l.taxCategoryId)).toBe(true);
      }),
      RUNS,
    );
  });

  it('feeCents = Σ fees; total = subtotal − discount + fees + tax; everything is an integer; total ≥ 0', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const r = price(cart, fx.menu, ctx);
        if (!r.ok) return;
        expect(r.feeCents).toBe(sumBy(r.fees, (f) => f.cents));
        expect(r.totalCents).toBe(r.subtotalCents - r.discountCents + r.feeCents + r.taxCents);
        expect(r.totalCents).toBeGreaterThanOrEqual(0);
        expect(r.feeCents).toBeGreaterThanOrEqual(0);
        expect(r.taxCents).toBeGreaterThanOrEqual(0);

        const numbers: number[] = [
          r.subtotalCents,
          r.discountCents,
          r.feeCents,
          r.taxCents,
          r.totalCents,
          ...r.lines.flatMap((l) => [
            l.unitCents,
            l.extendedCents,
            l.discountCents,
            l.taxableCents,
            l.quantity,
            ...l.components.map((c) => c.cents),
          ]),
          ...r.adjustments.map((a) => a.cents),
          ...r.fees.map((f) => f.cents),
          ...r.taxes.flatMap((t) => [t.taxableCents, t.taxCents, t.rateBps]),
        ];
        for (const n of numbers) expect(Number.isSafeInteger(n)).toBe(true);
      }),
      RUNS,
    );
  });
});
