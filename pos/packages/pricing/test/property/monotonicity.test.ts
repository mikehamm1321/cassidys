/**
 * Property: prices move in the direction common sense says they must.
 * Quantity scales linearly, adding a topping never makes a pizza cheaper, a
 * discount never exceeds what it discounts, and taking coupons away never
 * lowers the bill.
 */
import * as fc from 'fast-check';
import type { Cart, CartModifier } from '@cassidys/contracts';
import { describe, expect, it } from 'vitest';
import { price } from '../../src/index';
import {
  arbCart,
  arbContext,
  arbFixture,
  arbLine,
  expectOk,
  placeholderFixtures,
  sumBy,
  withLineIds,
  type Fixture,
} from './arbitraries';

const RUNS = { numRuns: 1_000 } as const;
const fixtures = placeholderFixtures();

const arbFixtureAndContext = arbFixture(fixtures).chain((fx: Fixture) =>
  arbContext(fx).map((ctx) => ({ fx, ctx })),
);

describe('monotonicity', () => {
  it('quantity q: extendedCents = q × unitCents of the same line at quantity 1 (no coupons)', () => {
    fc.assert(
      fc.property(
        arbFixtureAndContext.chain(({ fx, ctx }) =>
          fc
            .tuple(arbLine(fx, ctx), fc.integer({ min: 1, max: 20 }))
            .map(([line, q]) => ({ fx, ctx, line, q })),
        ),
        ({ fx, ctx, line, q }) => {
          const one: Cart = {
            lines: withLineIds([{ ...line, quantity: 1 }]),
            couponCodes: [],
            declinedComplimentary: [],
          };
          const many: Cart = {
            lines: withLineIds([{ ...line, quantity: q }]),
            couponCodes: [],
            declinedComplimentary: [],
          };
          const a = expectOk(price(one, fx.menu, ctx));
          const b = expectOk(price(many, fx.menu, ctx));
          const unit = a.lines[0]?.unitCents ?? NaN;
          expect(b.lines[0]?.unitCents).toBe(unit);
          expect(b.lines[0]?.extendedCents).toBe(q * unit);
          expect(b.subtotalCents).toBe(q * a.subtotalCents);
        },
      ),
      RUNS,
    );
  });

  it('adding an ADD topping (whole) never lowers unitCents or toppingCount', () => {
    fc.assert(
      fc.property(
        arbFixtureAndContext.chain(({ fx, ctx }) =>
          arbLine(fx, ctx).chain((line) => {
            const item = fx.index.items.get(line.itemId);
            // Only groups without a maximum can always take one more pick.
            const open =
              item === undefined
                ? []
                : fx.index
                    .groupsForItem(item)
                    .filter((g) => g.maxSelect === null)
                    .flatMap((g) =>
                      g.modifierIds
                        .map((id) => fx.index.modifiers.get(id))
                        .filter((m) => m !== undefined && m.active && m.available),
                    )
                    // One topping covers each part once (R-04, R-19): add only one that is
                    // on no part of the pizza yet, sections included.
                    .filter(
                      (m) =>
                        ![
                          ...line.modifiers,
                          ...(line.sections?.parts.flatMap((p) => p.modifiers) ?? []),
                        ].some((s) => s.modifierId === m?.id),
                    );
            const pick = open.length === 0 ? fc.constant(undefined) : fc.constantFrom(...open);
            return pick.map((topping) => ({ fx, ctx, line, topping }));
          }),
        ),
        ({ fx, ctx, line, topping }) => {
          if (topping === undefined) return;
          const extra: CartModifier = {
            modifierId: topping.id,
            action: 'ADD',
            portion: 'WHOLE',
            quantity: 1,
          };
          const before: Cart = {
            lines: withLineIds([line]),
            couponCodes: [],
            declinedComplimentary: [],
          };
          const after: Cart = {
            lines: withLineIds([{ ...line, modifiers: [...line.modifiers, extra] }]),
            couponCodes: [],
            declinedComplimentary: [],
          };
          const a = expectOk(price(before, fx.menu, ctx));
          const b = expectOk(price(after, fx.menu, ctx));
          expect(b.lines[0]?.unitCents).toBeGreaterThanOrEqual(a.lines[0]?.unitCents ?? Infinity);
          expect(b.lines[0]?.toppingCount).toBeGreaterThanOrEqual(
            a.lines[0]?.toppingCount ?? Infinity,
          );
        },
      ),
      RUNS,
    );
  });

  it('no adjustment discounts more than the extended total of the lines it applies to; discount ≤ subtotal', () => {
    fc.assert(
      fc.property(
        arbFixtureAndContext.chain(({ fx, ctx }) =>
          arbCart(fx, ctx).map((cart) => ({ fx, ctx, cart })),
        ),
        ({ fx, ctx, cart }) => {
          const q = expectOk(price(cart, fx.menu, ctx));
          const extendedOf = new Map(q.lines.map((l) => [l.lineId, l.extendedCents]));
          for (const a of q.adjustments) {
            if (a.cents >= 0) continue;
            const eligible = sumBy(a.lineIds, (id) => extendedOf.get(id) ?? 0);
            expect(-a.cents).toBeLessThanOrEqual(eligible);
          }
          expect(q.discountCents).toBeLessThanOrEqual(q.subtotalCents);
          for (const l of q.lines) expect(l.discountCents).toBeLessThanOrEqual(l.extendedCents);
        },
      ),
      RUNS,
    );
  });

  it('removing all coupon codes and the manual discount never lowers the total', () => {
    fc.assert(
      fc.property(
        arbFixtureAndContext.chain(({ fx, ctx }) =>
          arbCart(fx, ctx).map((cart) => ({ fx, ctx, cart })),
        ),
        ({ fx, ctx, cart }) => {
          const withDiscounts = expectOk(price(cart, fx.menu, ctx));
          const noCoupons = expectOk(price({ ...cart, couponCodes: [] }, fx.menu, ctx));
          const bare: Cart = { lines: cart.lines, couponCodes: [], declinedComplimentary: [] };
          const nothing = expectOk(price(bare, fx.menu, ctx));
          expect(noCoupons.totalCents).toBeGreaterThanOrEqual(withDiscounts.totalCents);
          expect(nothing.totalCents).toBeGreaterThanOrEqual(noCoupons.totalCents);
          expect(nothing.subtotalCents).toBe(withDiscounts.subtotalCents);
        },
      ),
      RUNS,
    );
  });
});
