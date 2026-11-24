import type {
  Adjustment,
  Cart,
  MenuDocument,
  PricingContext,
  QuoteResult,
} from '@cassidys/contracts';
import { add, cents, formatCents, subtract, type Cents } from '@cassidys/domain';
import { priceCombos, suggestCombos, validateCombos } from './combos';
import { computeComplimentary } from './complimentary';
import { applyCoupons } from './coupons';
import { ErrorCollector } from './errors';
import { priceLine, subtotalOf } from './lines';
import { lastOrderMessage, pastLastOrder, refusesWhenClosed } from './last-order';
import { indexMenu } from './menu-index';
import { activePriceOverrides, computeFees, describeHours, isStoreOpen } from './rules';
import { computeTaxes } from './tax';
import { localParts } from './time';
import { validateCart } from './validate';

/**
 * The pricing engine entry point (ADR-0004, BLUEPRINT §9).
 * Pure and deterministic: same (cart, menu, context) → same result. No IO,
 * no clock (time comes in as `ctx.at`), no randomness.
 *
 * Order of operations (§9.2):
 *  1. validate (structure, availability, hours, channel, selection rules)
 *  2. base variant price, with active time-based price rules
 *  3. modifiers: portions, actions, specialties, split pizzas (sections)
 *  4. extended = unit × quantity
 *  5. combos
 *  6. discounts: automatic deals, coupon codes, manual (stacking per Q-05)
 *  7. fees: delivery by zone (waivable), service fee
 *  8. tax per category, half-up, on the post-discount taxable base
 *  9. tips are not pricing
 */
export function price(cart: Cart, menu: MenuDocument, ctx: PricingContext): QuoteResult {
  const index = indexMenu(menu);
  const errors = new ErrorCollector();
  const local = localParts(ctx.at, ctx.timeZone);

  // Opening hours and last-order times refuse online and phone-agent orders only. The counter
  // and a staff-keyed phone order are never blocked: a manager may take a late order or key
  // one in before opening, and the order screen warns instead (owner, 2026-11-14 for last
  // orders; the same for the hours since Q-27, 2026-11-23).
  if (refusesWhenClosed(ctx.channel)) {
    if (!isStoreOpen(menu.hours, local)) {
      errors.add(
        'STORE_CLOSED',
        `The store is ${describeHours(menu.hours, local.day)}; it is ${local.time} now`,
        { path: 'context.at' },
      );
    }
    const passed = pastLastOrder(menu.lastOrder, local, ctx.fulfillmentType);
    if (passed !== undefined)
      errors.add('STORE_CLOSED', lastOrderMessage(passed), { path: 'context.at' });
  }

  const resolved = validateCart(cart, ctx, index, errors);
  const comboGroups = validateCombos(resolved, ctx, index, errors);
  if (errors.hasErrors) return { ok: false, errors: errors.errors };

  const overrides = activePriceOverrides(menu, ctx, local);
  const adjustments: Adjustment[] = [];
  const warnings: string[] = [];
  // Sold-out toppings left off a pizza come first: staff must tell the customer (Q-80).
  const lines = resolved.map((r) => priceLine(r, index, overrides, warnings));
  const subtotal = subtotalOf(lines);

  const combos = priceCombos(comboGroups, lines);
  adjustments.push(...combos.adjustments);
  warnings.push(...combos.warnings);

  const coupons = applyCoupons(cart, resolved, lines, index, ctx, errors);
  adjustments.push(...coupons.adjustments);
  warnings.push(...coupons.warnings);

  const fees = computeFees(menu, ctx, lines, adjustments, coupons.waiveDeliveryFee, errors);
  // Length check, not the getter: TS narrowed hasErrors to false after the early return above.
  if (errors.errors.length > 0) return { ok: false, errors: errors.errors };

  const discount: Cents = adjustments.reduce<Cents>(
    (acc, a) => (a.cents < 0 ? add(acc, cents(-a.cents)) : acc),
    cents(0),
  );
  const feeTotal: Cents = fees.reduce<Cents>((acc, f) => add(acc, cents(f.cents)), cents(0));
  const { taxes, taxCents } = computeTaxes(lines, fees, index);
  const total = add(add(subtract(subtotal, discount), feeTotal), taxCents);

  const explanation: string[] = [];
  for (const line of lines) {
    const qty = line.quantity > 1 ? `${line.quantity} × ` : '';
    const rule = line.priceRuleName === undefined ? '' : ` (${line.priceRuleName})`;
    explanation.push(
      `${qty}${line.variantName} ${line.itemName} ${formatCents(cents(line.extendedCents))}${rule}`,
    );
    if (line.baseNote !== undefined) explanation.push(`  ${line.baseNote}`);
    for (const c of line.components) {
      if (c.kind === 'BASE') continue;
      const sign = c.cents > 0 ? '+' : c.cents < 0 ? '−' : '';
      const amount =
        c.cents === 0 ? 'no charge' : `${sign}${formatCents(cents(Math.abs(c.cents)))}`;
      explanation.push(`  ${c.label} ${amount}`);
    }
  }
  for (const a of adjustments) {
    const amount =
      a.cents === 0 ? '' : ` ${a.cents < 0 ? '−' : '+'}${formatCents(cents(Math.abs(a.cents)))}`;
    explanation.push(`${a.label}${amount}`);
  }
  explanation.push(`Subtotal ${formatCents(subtract(subtotal, discount))}`);
  for (const f of fees) {
    explanation.push(`${f.label} ${formatCents(cents(f.cents))}`);
  }
  for (const t of taxes) {
    if (t.rateBps > 0) {
      const name = index.taxCategories.get(t.taxCategoryId)?.name ?? t.taxCategoryId;
      explanation.push(
        `Tax (${name} ${(t.rateBps / 100).toFixed(2)}%) ${formatCents(cents(t.taxCents))}`,
      );
    }
  }
  explanation.push(`Total ${formatCents(total)}`);

  // Owner, 2026-11-24: free items are named on the driver's receipt only. The explanation
  // (read to callers by the phone agent) says nothing about them; the count, the reasons and
  // which line earned each stay in `complimentary`.
  const complimentary = computeComplimentary(cart, resolved, menu, ctx.fulfillmentType);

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
    complimentary,
    suggestions: suggestCombos(resolved, lines, index, ctx),
    warnings,
  };
}
