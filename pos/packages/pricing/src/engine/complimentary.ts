import type {
  Cart,
  ComplimentaryLine,
  FulfillmentType,
  ItemSelector,
  MenuDocument,
} from '@cassidys/contracts';
import type { ResolvedLine } from './validate';

type Grant = MenuDocument['complimentary'][number]['grants'][number];

/**
 * Free items that come with the order (owner rule: free ranch). Not money, so
 * it runs after pricing and never changes totals; the ticket prints the count
 * and the explanation says why. A declined rule reports quantity 0.
 *
 * A grant limited to order types (owner, 2026-11-23: no free ranch with a pizza on a
 * delivery) is skipped on any other type, so it adds no count and no reason; a rule left
 * with nothing earned is not listed at all. The type is the quote's (`ctx.fulfillmentType`,
 * the order's own type on the hub), so an order changed from pickup to delivery, or back,
 * has the right count on its next quote.
 */
export function computeComplimentary(
  cart: Cart,
  resolved: readonly ResolvedLine[],
  menu: MenuDocument,
  fulfillmentType: FulfillmentType,
): ComplimentaryLine[] {
  const out: ComplimentaryLine[] = [];
  for (const rule of menu.complimentary) {
    const declined = cart.declinedComplimentary.includes(rule.id);
    let quantity = 0;
    const reasons: string[] = [];
    for (const grant of rule.grants) {
      if (!givenOn(grant, fulfillmentType)) continue;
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

/** No list means every order type (every menu saved before the list existed). */
function givenOn(grant: Grant, fulfillmentType: FulfillmentType): boolean {
  return grant.fulfillmentTypes === undefined || grant.fulfillmentTypes.includes(fulfillmentType);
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
