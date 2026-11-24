import type { MenuDocument } from '@cassidys/contracts';
import { SECTION_LABELS, type Issue } from './issues';

/**
 * Problems the shared schema accepts but that must not go live. They hold up Publish, not
 * Save, so a draft can be saved part way through (for example between adding a size and
 * pricing its toppings).
 */
export function publishIssues(doc: MenuDocument): Issue[] {
  return sizePriceIssues(doc);
}

/**
 * Audit A9-03: the pricing engine charges a topping's default price for a size it has no
 * price for, and Cassidy's defaults are $0.00, so a newly added size would sell every topping
 * free. One issue per size where a topping in the item's groups has prices for other sizes
 * but none for this one (toppings not offered on the size are skipped).
 */
export function sizePriceIssues(doc: MenuDocument): Issue[] {
  const modifiers = new Map(doc.modifiers.map((m) => [m.id, m]));
  const out: Issue[] = [];
  doc.items.forEach((item, i) => {
    const ids = new Set(
      doc.modifierGroups
        .filter((g) => item.modifierGroupIds.includes(g.id))
        .flatMap((g) => g.modifierIds),
    );
    item.variants.forEach((variant, j) => {
      let missing = 0;
      for (const id of ids) {
        const m = modifiers.get(id);
        if (m === undefined) continue;
        if (m.sizeKeys !== undefined && !m.sizeKeys.includes(variant.sizeKey)) continue;
        if (Object.keys(m.pricesBySize).length === 0) continue;
        if (!Object.hasOwn(m.pricesBySize, variant.sizeKey)) missing += 1;
      }
      if (missing === 0) return;
      const toppings = missing === 1 ? '1 topping has' : `${missing} toppings have`;
      out.push({
        path: `items.${i}.variants.${j}.sizeKey`,
        message:
          `${item.name} › ${variant.name}: ${toppings} no price for this size, so they would ` +
          `ring up at their default price ($0.00 unless set). Enter their prices in the ` +
          `"${variant.sizeKey}" column under ${SECTION_LABELS.modifiers}.`,
      });
    });
  });
  return out;
}
