import type {
  Adjustment,
  Cart,
  Fee,
  MenuDocument,
  PricingContext,
  QuoteResult,
} from '@cassidys/contracts';
import { add, cents, formatCents, subtract, type Cents } from '@cassidys/domain';
import { priceCombos, suggestCombos, validateCombos } from './combos';
import { applyCoupons } from './coupons';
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
 *  1. validate            ✓
 *  2. base variant price  ✓            — time-based price rules: M2-T10
 *  3. modifiers           ✓ portions, actions, specialties, half-and-half
 *  4. extended = unit × quantity ✓
 *  5. combos              ✓
 *  6. discounts/coupons   ✓ automatic deals, codes, manual (stacking per Q-05)
 *  7. fees                M2-T11
 *  8. tax                 ✓ per category, half-up, on post-discount taxable
 *  9. tips are not pricing
 */
export function price(cart: Cart, menu: MenuDocument, ctx: PricingContext): QuoteResult {
  const index = indexMenu(menu);
  const errors = new ErrorCollector();

  const resolved = validateCart(cart, ctx, index, errors);
  const comboGroups = validateCombos(resolved, ctx, index, errors);
  if (errors.hasErrors) return { ok: false, errors: errors.errors };

  const lines = resolved.map((r) => priceLine(r, index));
  const subtotal = subtotalOf(lines);

  const adjustments: Adjustment[] = [];
  const warnings: string[] = [];
  const combos = priceCombos(comboGroups, lines, index);
  adjustments.push(...combos.adjustments);
  warnings.push(...combos.warnings);

  const coupons = applyCoupons(cart, resolved, lines, index, ctx, errors);
  // Length check, not the getter: TS narrowed hasErrors to false after the early return above.
  if (errors.errors.length > 0) return { ok: false, errors: errors.errors };
  adjustments.push(...coupons.adjustments);
  warnings.push(...coupons.warnings);

  const discount: Cents = adjustments.reduce<Cents>(
    (acc, a) => (a.cents < 0 ? add(acc, cents(-a.cents)) : acc),
    cents(0),
  );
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
  for (const a of adjustments) {
    const sign = a.cents < 0 ? '−' : '+';
    explanation.push(`${a.label} ${sign}${formatCents(cents(Math.abs(a.cents)))}`);
  }
  explanation.push(`Subtotal ${formatCents(subtract(subtotal, discount))}`);
  for (const t of taxes) {
    if (t.rateBps > 0) {
      const name = index.taxCategories.get(t.taxCategoryId)?.name ?? t.taxCategoryId;
      explanation.push(
        `Tax (${name} ${(t.rateBps / 100).toFixed(2)}%) ${formatCents(cents(t.taxCents))}`,
      );
    }
  }
  explanation.push(`Total ${formatCents(total)}`);

  if (menu.status === 'placeholder') {
    warnings.push('Menu prices are placeholders (not yet verified by the owner)');
  }

  return {
    ok: true,
    lines,
    adjustments,
    fees,
    taxes,
    subtotalCents: subtotal,
    discountCents: discount,
    feeCents: feeTotal,
    taxCents,
    totalCents: total,
    explanation,
    suggestions: suggestCombos(resolved, lines, index, ctx),
    warnings,
  };
}
