import type { PriceComponent, PricedLine } from '@cassidys/contracts';
import { add, cents, multiplyByQuantity, sum, type Cents } from '@cassidys/domain';
import type { MenuIndex } from './menu-index';
import type { ResolvedLine } from './validate';

/**
 * Stages 2–4 of BLUEPRINT §9.2 for one line: base variant price, modifier
 * prices, extended = unit × quantity. Group defaults that the customer did
 * not touch are applied here (they print on the ticket and may cost money,
 * e.g. deep dish). Discounts and tax are filled in by later stages.
 */
export function priceLine(resolved: ResolvedLine, index: MenuIndex): PricedLine {
  const { item, variant, line, lineId } = resolved;
  const components: PriceComponent[] = [];
  const kitchenModifiers: PricedLine['kitchen']['modifiers'] = [];

  components.push({
    kind: 'BASE',
    label: `${item.name} (${variant.name})`,
    cents: variant.priceCents,
  });

  for (const group of index.groupsForItem(item)) {
    const selections = resolved.selectionsByGroup.get(group.id) ?? [];
    const removed = new Set(
      selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
    );
    const adds = selections.filter((s) => s.modifier.action === 'ADD');

    // Explicit choices replace the defaults for choice groups (crust, sauce); for
    // open groups (toppings) there are usually no defaults.
    const chosenIds =
      adds.length > 0 ? adds.map((s) => s.modifier.modifierId) : group.defaultModifierIds;
    const explicit = adds.length > 0;

    for (const modifierId of chosenIds) {
      if (removed.has(modifierId)) continue;
      const modifier = index.modifiers.get(modifierId);
      if (modifier === undefined) continue; // schema guarantees presence; defensive
      const price = index.modifierPrice(modifier, variant.sizeKey);
      const selection = adds.find((s) => s.modifier.modifierId === modifierId);
      const quantity = selection?.modifier.quantity ?? 1;
      for (let q = 0; q < quantity; q++) {
        components.push({
          kind: 'MODIFIER',
          label: explicit ? modifier.name : `${modifier.name} (default)`,
          cents: price,
          modifierId: modifier.id,
          portion: 'WHOLE',
          action: 'ADD',
        });
      }
      kitchenModifiers.push({
        label: modifier.printLabel ?? modifier.name,
        portion: 'WHOLE',
        action: 'ADD',
      });
    }
    for (const modifierId of removed) {
      const modifier = index.modifiers.get(modifierId);
      if (modifier === undefined) continue;
      // Removing a default is free (removalCredit applies to specialty recipes, M2-T06).
      components.push({
        kind: 'MODIFIER',
        label: `No ${modifier.name}`,
        cents: 0,
        modifierId,
        portion: 'WHOLE',
        action: 'REMOVE',
      });
      kitchenModifiers.push({
        label: `NO ${(modifier.printLabel ?? modifier.name).toUpperCase()}`,
        portion: 'WHOLE',
        action: 'REMOVE',
      });
    }
  }

  const unit: Cents = sum(components.map((c) => cents(c.cents)));
  const extended = multiplyByQuantity(unit, line.quantity);
  return {
    lineId,
    itemId: item.id,
    itemName: item.name,
    variantId: variant.id,
    variantName: variant.name,
    sizeKey: variant.sizeKey,
    quantity: line.quantity,
    taxCategoryId: item.taxCategoryId,
    components,
    unitCents: unit,
    extendedCents: extended,
    discountCents: 0,
    taxableCents: extended,
    kitchen: {
      name: `${variant.name} ${item.name}`,
      modifiers: kitchenModifiers,
      ...(line.note === undefined ? {} : { note: line.note }),
    },
  };
}

export function subtotalOf(lines: readonly PricedLine[]): Cents {
  return lines.reduce<Cents>((acc, l) => add(acc, cents(l.extendedCents)), cents(0));
}
