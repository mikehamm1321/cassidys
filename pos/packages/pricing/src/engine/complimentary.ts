import type { Cart, ComplimentaryLine, ItemSelector, MenuDocument } from '@cassidys/contracts';
import type { ResolvedLine } from './validate';

/**
 * Free items that come with the order (owner rule: free ranch). Not money, so
 * it runs after pricing and never changes totals; the ticket prints the count
 * and the explanation says why. A declined rule reports quantity 0.
 */
export function computeComplimentary(
  cart: Cart,
  resolved: readonly ResolvedLine[],
  menu: MenuDocument,
): ComplimentaryLine[] {
  const out: ComplimentaryLine[] = [];
  for (const rule of menu.complimentary) {
    const declined = cart.declinedComplimentary.includes(rule.id);
    let quantity = 0;
    const reasons: string[] = [];
    for (const grant of rule.grants) {
      const matching = resolved.filter((r) => selectorMatches(grant.selector, r));
      if (matching.length === 0) continue;
      if (grant.kind === 'PER_ORDER') {
        quantity += grant.quantity;
        reasons.push(`${String(grant.quantity)} with ${describe(matching)}`);
      } else {
        for (const r of matching) {
          const units = r.line.quantity;
          quantity += grant.quantity * units;
          reasons.push(
            `${String(grant.quantity * units)} with ${units > 1 ? `${String(units)} × ` : ''}${r.variant.name} ${r.item.name}`,
          );
        }
      }
    }
    if (quantity === 0) continue;
    out.push({
      ruleId: rule.id,
      label: rule.label,
      ...(rule.itemId === undefined ? {} : { itemId: rule.itemId }),
      quantity: declined ? 0 : quantity,
      declined,
      reasons: declined ? [`declined (${reasons.join('; ')})`] : reasons,
    });
  }
  return out;
}

function selectorMatches(sel: ItemSelector, r: ResolvedLine): boolean {
  const ids = [r.item.id, ...(r.sections?.parts.map((p) => p.item.id) ?? [])];
  const categories = [
    r.item.categoryId,
    ...(r.sections?.parts.map((p) => p.item.categoryId) ?? []),
  ];
  const itemOk =
    (sel.itemIds.length === 0 && sel.categoryIds.length === 0) ||
    ids.some((id) => sel.itemIds.includes(id)) ||
    categories.some((c) => sel.categoryIds.includes(c));
  const sizeOk = sel.sizeKeys.length === 0 || sel.sizeKeys.includes(r.variant.sizeKey);
  return itemOk && sizeOk;
}

function describe(lines: readonly ResolvedLine[]): string {
  const first = lines[0];
  if (first === undefined) return 'the order';
  const kind = first.item.kind === 'PIZZA' ? 'the pizza' : first.item.name.toLowerCase();
  return lines.length > 1 && first.item.kind === 'PIZZA' ? 'the pizzas' : kind;
}
