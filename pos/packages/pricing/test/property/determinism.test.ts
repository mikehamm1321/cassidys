/**
 * Property: the engine is pure and order-independent (BLUEPRINT §9.1 "same
 * input → same output"; M2-T14 "order-independence of modifier input").
 */
import * as fc from 'fast-check';
import type { Cart, CartLine, PricingContext, QuoteOk } from '@cassidys/contracts';
import { describe, expect, it } from 'vitest';
import { price } from '../../src/index';
import {
  INSTANTS,
  arbCart,
  arbContext,
  arbFixture,
  arbPermutation,
  context,
  deepClone,
  expectOk,
  orderIndependentView,
  placeholderFixtures,
  type Fixture,
} from './arbitraries';

const RUNS = { numRuns: 1_000 } as const;
const HALF_RUNS = { numRuns: 500 } as const;
const fixtures = placeholderFixtures();

interface QuoteInput {
  fx: Fixture;
  ctx: PricingContext;
  cart: Cart;
}

const arbQuoteInput: fc.Arbitrary<QuoteInput> = arbFixture(fixtures).chain((fx: Fixture) =>
  arbContext(fx, { delivery: true }).chain((ctx) =>
    arbCart(fx, ctx).map((cart) => ({ fx, ctx, cart })),
  ),
);

/** The shrunk counterexample of the sorted-lines property, so that `it.fails` does not depend on the seed. */
function pennyTieExample(): QuoteInput & { shuffled: Cart } {
  const fx = fixtures.find((f) => f.name === 'placeholder');
  if (fx === undefined) throw new Error('placeholder fixture missing');
  const veggie = (lineId: string): CartLine => ({
    lineId,
    itemId: 'pizza_veggie',
    variantId: 'medium',
    quantity: 4,
    modifiers: [],
  });
  const cart: Cart = {
    lines: [veggie('l1'), veggie('l2')],
    couponCodes: [],
    declinedComplimentary: [],
    manualDiscount: { kind: 'AMOUNT', cents: 1, reason: 'penny tie' },
  };
  return {
    fx,
    ctx: context({ at: INSTANTS.MON_EVENING, channel: 'WEB', fulfillmentType: 'DINE_IN' }),
    cart,
    shuffled: { ...cart, lines: [veggie('l2'), veggie('l1')] },
  };
}

/** The same cart with every line's modifier lists (whole and sections) permuted. */
function arbModifierShuffled(cart: Cart): fc.Arbitrary<Cart> {
  const perLine = cart.lines.map((line) =>
    fc
      .tuple(
        arbPermutation(line.modifiers),
        fc.tuple(...(line.sections?.parts.map((p) => arbPermutation(p.modifiers)) ?? [])),
      )
      .map(([modifiers, partMods]): CartLine => {
        const shuffled: CartLine = { ...line, modifiers };
        if (line.sections !== undefined) {
          shuffled.sections = {
            ...line.sections,
            parts: line.sections.parts.map((p, k) => ({
              ...p,
              modifiers: partMods[k] ?? p.modifiers,
            })),
          };
        }
        return shuffled;
      }),
  );
  return (perLine.length === 0 ? fc.constant<CartLine[]>([]) : fc.tuple(...perLine)).map(
    (lines) => ({ ...cart, lines }),
  );
}

function renameLineIds(cart: Cart): { cart: Cart; back: Map<string, string> } {
  const back = new Map<string, string>();
  const lines = cart.lines.map((l) => {
    // Order-preserving rename: ties between otherwise identical lines break by
    // lineId, so a rename that reorders ids may move a penny between twins.
    const fresh = `renamed_${l.lineId ?? ''}`;
    back.set(fresh, l.lineId ?? '');
    return { ...l, lineId: fresh };
  });
  return { cart: { ...cart, lines }, back };
}

function mapLineIdsBack(q: QuoteOk, back: Map<string, string>): QuoteOk {
  const id = (x: string): string => back.get(x) ?? x;
  return {
    ...q,
    lines: q.lines.map((l) => ({ ...l, lineId: id(l.lineId) })),
    adjustments: q.adjustments.map((a) => ({ ...a, lineIds: a.lineIds.map(id) })),
    suggestions: q.suggestions.map((s) => ({ ...s, lineIds: s.lineIds.map(id) })),
  };
}

describe('determinism', () => {
  it('pricing the same input twice gives deep-equal results', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const first = price(cart, fx.menu, ctx);
        const second = price(cart, fx.menu, ctx);
        expect(second).toEqual(first);
      }),
      RUNS,
    );
  });

  it('never mutates the cart, the menu or the context', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const before = {
          cart: JSON.stringify(cart),
          menu: JSON.stringify(fx.menu),
          ctx: JSON.stringify(ctx),
        };
        price(cart, fx.menu, ctx);
        expect(JSON.stringify(cart)).toBe(before.cart);
        expect(JSON.stringify(fx.menu)).toBe(before.menu);
        expect(JSON.stringify(ctx)).toBe(before.ctx);
      }),
      HALF_RUNS,
    );
  });

  it('shuffling the modifiers of a line changes neither unitCents nor toppingCount', () => {
    fc.assert(
      fc.property(
        arbQuoteInput.chain((input) =>
          arbModifierShuffled(input.cart).map((shuffled) => ({ ...input, shuffled })),
        ),
        ({ fx, ctx, cart, shuffled }) => {
          const a = price(cart, fx.menu, ctx);
          const b = price(shuffled, fx.menu, ctx);
          expect(b.ok).toBe(a.ok);
          if (!a.ok || !b.ok) return;
          expect(b.lines.map((l) => [l.lineId, l.unitCents, l.toppingCount])).toEqual(
            a.lines.map((l) => [l.lineId, l.unitCents, l.toppingCount]),
          );
          expect(b.totalCents).toBe(a.totalCents);
        },
      ),
      RUNS,
    );
  });

  it('shuffling the lines changes no subtotal, discount, fee or adjustment amount; tax can move only by allocation pennies', () => {
    fc.assert(
      fc.property(
        arbQuoteInput.chain((input) =>
          arbPermutation(input.cart.lines).map((lines) => ({
            ...input,
            shuffled: { ...input.cart, lines },
          })),
        ),
        ({ fx, ctx, cart, shuffled }) => {
          const a = price(cart, fx.menu, ctx);
          const b = price(shuffled, fx.menu, ctx);
          expect(b.ok).toBe(a.ok);
          if (!a.ok || !b.ok) return;
          const amounts = (q: QuoteOk): unknown => ({
            subtotal: q.subtotalCents,
            discount: q.discountCents,
            fee: q.feeCents,
            fees: q.fees,
            adjustments: q.adjustments
              .map((x) => ({ id: x.id, kind: x.kind, cents: x.cents }))
              .sort((x, y) => x.id.localeCompare(y.id)),
          });
          expect(amounts(b)).toEqual(amounts(a));
          // Allocation ties are broken by lineId (not position), so tax and
          // total are equal too.
          expect(b.taxCents).toBe(a.taxCents);
          expect(b.totalCents).toBe(a.totalCents);
        },
      ),
      RUNS,
    );
  });

  // M2-T14 found that per-line discount placement depended on cart order
  // (largest-remainder pennies and BOGO / FREE_ITEM unit pairing broke ties by
  // position). Ties now break by lineId, so the sorted quotes are deep-equal.
  it('shuffling the lines changes nothing but line order (sorted lines deep-equal)', () => {
    fc.assert(
      fc.property(
        arbQuoteInput.chain((input) =>
          arbPermutation(input.cart.lines).map((lines) => ({
            ...input,
            shuffled: { ...input.cart, lines },
          })),
        ),
        ({ fx, ctx, cart, shuffled }) => {
          const a = price(cart, fx.menu, ctx);
          const b = price(shuffled, fx.menu, ctx);
          expect(b.ok).toBe(a.ok);
          if (!a.ok || !b.ok) return;
          expect(orderIndependentView(b)).toEqual(orderIndependentView(a));
        },
      ),
      { ...RUNS, examples: [[pennyTieExample()]] },
    );
  });

  it('shuffling the lines changes nothing but line order and where discounts are placed', () => {
    fc.assert(
      fc.property(
        arbQuoteInput.chain((input) =>
          arbPermutation(input.cart.lines).map((lines) => ({
            ...input,
            shuffled: { ...input.cart, lines },
          })),
        ),
        ({ fx, ctx, cart, shuffled }) => {
          const a = price(cart, fx.menu, ctx);
          const b = price(shuffled, fx.menu, ctx);
          expect(b.ok).toBe(a.ok);
          if (!a.ok || !b.ok) return;
          // Everything except where discounts landed (per-line discount/taxable,
          // the lineIds an adjustment names, and the tax it changes) is identical.
          const strip = (q: QuoteOk): unknown => {
            const {
              taxes: _taxes,
              taxCents: _tax,
              totalCents: _total,
              ...view
            } = orderIndependentView(q);
            return {
              ...view,
              lines: view.lines.map(({ discountCents: _d, taxableCents: _t, ...rest }) => rest),
              adjustments: view.adjustments.map(({ lineIds: _l, ...rest }) => rest),
            };
          };
          expect(strip(b)).toEqual(strip(a));
          // Placement is pinned by the deep-equal property above; this one keeps
          // the weaker invariant readable on its own.
          expect(b.lines.reduce((s, l) => s + l.discountCents, 0)).toBe(
            a.lines.reduce((s, l) => s + l.discountCents, 0),
          );
        },
      ),
      RUNS,
    );
  });

  // M2-T14 found that a positional tie-break could move a penny between lines
  // in different tax categories (small cheese $10.99 + can of soda $1.49, $6.24
  // off: exact shares 549.5 / 74.5), so tax and total depended on line order.
  it('a tie-broken allocation penny never changes the total when the lines are reordered (concrete case)', () => {
    const fx = fixtures.find((f) => f.name === 'taxed');
    if (fx === undefined) throw new Error('taxed fixture missing');
    const ctx = context();
    const pizza: CartLine = {
      lineId: 'pizza',
      itemId: 'pizza_cheese',
      variantId: 'small',
      quantity: 1,
      modifiers: [],
    };
    const soda: CartLine = {
      lineId: 'soda',
      itemId: 'soda_can',
      variantId: 'regular',
      quantity: 1,
      modifiers: [],
    };
    const manualDiscount = { kind: 'AMOUNT', cents: 624, reason: 'tie probe' } as const;
    const a = expectOk(
      price(
        { lines: [pizza, soda], couponCodes: [], declinedComplimentary: [], manualDiscount },
        fx.menu,
        ctx,
      ),
    );
    const b = expectOk(
      price(
        { lines: [soda, pizza], couponCodes: [], declinedComplimentary: [], manualDiscount },
        fx.menu,
        ctx,
      ),
    );
    expect(b.subtotalCents).toBe(a.subtotalCents);
    expect(b.discountCents).toBe(a.discountCents);
    expect(b.taxCents).toBe(a.taxCents);
    expect(b.totalCents).toBe(a.totalCents);
  });

  it('renaming lineIds changes nothing but the ids', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const renamed = renameLineIds(deepClone(cart));
        const a = price(cart, fx.menu, ctx);
        const b = price(renamed.cart, fx.menu, ctx);
        expect(b.ok).toBe(a.ok);
        if (!a.ok || !b.ok) return;
        expect(mapLineIdsBack(b, renamed.back)).toEqual(a);
      }),
      RUNS,
    );
  });

  it('deep-cloned inputs price identically (no dependence on object identity)', () => {
    fc.assert(
      fc.property(arbQuoteInput, ({ fx, ctx, cart }) => {
        const a = price(cart, fx.menu, ctx);
        const b = price(deepClone(cart), deepClone(fx.menu), deepClone(ctx));
        expect(b).toEqual(a);
      }),
      HALF_RUNS,
    );
  });
});
