import type { Fee, PricedLine, TaxLine } from '@cassidys/contracts';
import { add, cents, percentOf, type Cents } from '@cassidys/domain';
import type { MenuIndex } from './menu-index';

/**
 * Stage 8 of BLUEPRINT §9.2 (§9.8): tax per category on the post-discount
 * taxable base, rounded half-up once per category per order. Taxable fees
 * join their category's base. Tips never come through here.
 */
export function computeTaxes(
  lines: readonly PricedLine[],
  fees: readonly Fee[],
  index: MenuIndex,
): { taxes: TaxLine[]; taxCents: Cents } {
  const base = new Map<string, Cents>();
  const bump = (categoryId: string, amount: number): void => {
    base.set(categoryId, add(base.get(categoryId) ?? cents(0), cents(amount)));
  };
  for (const line of lines) bump(line.taxCategoryId, line.taxableCents);
  for (const fee of fees) {
    if (fee.taxable && fee.taxCategoryId !== undefined) bump(fee.taxCategoryId, fee.cents);
  }

  const taxes: TaxLine[] = [];
  let total: Cents = cents(0);
  for (const [categoryId, taxable] of [...base.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const category = index.taxCategories.get(categoryId);
    const rateBps = category?.rateBps ?? 0;
    const tax = taxable > 0 ? percentOf(taxable, rateBps, 'HALF_UP') : cents(0);
    taxes.push({ taxCategoryId: categoryId, rateBps, taxableCents: taxable, taxCents: tax });
    total = add(total, tax);
  }
  return { taxes, taxCents: total };
}
