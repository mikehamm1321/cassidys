import type { Cart, MenuDocument, PricingContext, QuoteResult, Fee } from '@cassidys/contracts';
import { add, cents, formatCents, subtract, type Cents } from '@cassidys/domain';
import { ErrorCollector } from './errors';
import { priceLine, subtotalOf } from './lines';
import { indexMenu } from './menu-index';
import { computeTaxes } from './tax';
import { validateCart } from './validate';

/**
 * The pricing engine entry point (ADR-0004, BLUEPRINT §9).
 * Pure and deterministic: same (cart, menu, context) → same result. No IO,
 * no clock (time comes in as `ctx.at`), no randomness.
 *
 * Order of operations (§9.2) — stages not yet implemented are marked:
 *  1. validate            ✓ (M2-T03)
 *  2. base variant price  ✓            — time-based price rules: M2-T10
 *  3. modifiers           ✓ WHOLE/ADD/REMOVE — portions M2-T04, actions M2-T05,
 *                           specialties M2-T06, half-and-half M2-T07
 *  4. extended = unit × quantity ✓
 *  5. combos              M2-T08
 *  6. discounts/coupons   M2-T09
 *  7. fees                M2-T11
 *  8. tax                 ✓ per category, half-up
 *  9. tips are not pricing
 */
export function price(cart: Cart, menu: MenuDocument, ctx: PricingContext): QuoteResult {
  const index = indexMenu(menu);
  const errors = new ErrorCollector();

  const resolved = validateCart(cart, ctx, index, errors);
  if (errors.hasErrors) return { ok: false, errors: errors.errors };

  const lines = resolved.map((r) => priceLine(r, index));
  const subtotal = subtotalOf(lines);
  const discount: Cents = cents(0);
  const fees: Fee[] = [];
  const feeTotal: Cents = cents(0);
  const { taxes, taxCents } = computeTaxes(lines, fees, index);
  const total = add(add(subtract(subtotal, discount), feeTotal), taxCents);

  const explanation: string[] = [];
  for (const line of lines) {
    const qty = line.quantity > 1 ? `${line.quantity} × ` : '';
    explanation.push(
      `${qty}${line.variantName} ${line.itemName} ${formatCents(cents(line.extendedCents))}`,
    );
    for (const c of line.components) {
      if (c.kind === 'BASE') continue;
      const sign = c.cents > 0 ? '+' : c.cents < 0 ? '−' : '';
      const amount =
        c.cents === 0 ? 'no charge' : `${sign}${formatCents(cents(Math.abs(c.cents)))}`;
      explanation.push(`  ${c.label} ${amount}`);
    }
  }
  explanation.push(`Subtotal ${formatCents(subtotal)}`);
  for (const t of taxes) {
    if (t.rateBps > 0) {
      const name = index.taxCategories.get(t.taxCategoryId)?.name ?? t.taxCategoryId;
      explanation.push(
        `Tax (${name} ${(t.rateBps / 100).toFixed(2)}%) ${formatCents(cents(t.taxCents))}`,
      );
    }
  }
  explanation.push(`Total ${formatCents(total)}`);

  return {
    ok: true,
    lines,
    adjustments: [],
    fees,
    taxes,
    subtotalCents: subtotal,
    discountCents: discount,
    feeCents: feeTotal,
    taxCents,
    totalCents: total,
    explanation,
    suggestions: [],
    warnings:
      menu.status === 'placeholder'
        ? ['Menu prices are placeholders (not yet verified by the owner)']
        : [],
  };
}
