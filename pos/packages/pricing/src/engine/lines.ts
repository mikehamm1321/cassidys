import type { CartModifier, PriceComponent, PricedLine } from '@cassidys/contracts';
import { add, cents, multiplyByQuantity, sum, type Cents } from '@cassidys/domain';
import type { MenuIndex } from './menu-index';
import {
  ACTION_PRINT_PREFIX,
  PORTION_LABEL,
  PORTION_TWELFTHS,
  actionEffect,
  portionPrice,
} from './portions';
import { tierRank, type ResolvedLine } from './validate';

/**
 * Stages 2–4 of BLUEPRINT §9.2 for one line: base variant price, modifier
 * prices (portions §9.3, actions §9.3), extended = unit × quantity. Group
 * defaults the customer did not touch are applied here (they print on the
 * ticket and may cost money, e.g. deep dish). Discounts and tax are filled
 * in by later stages. Specialty recipes (M2-T06) and half-and-half (M2-T07)
 * extend this.
 */
export function priceLine(resolved: ResolvedLine, index: MenuIndex): PricedLine {
  const { item, variant, line, lineId } = resolved;
  const policies = index.menu.policies;
  const components: PriceComponent[] = [];
  const kitchenModifiers: PricedLine['kitchen']['modifiers'] = [];
  let toppingTwelfths = 0;
  /** Specialty recipe toppings: already in the base price (BLUEPRINT §9.4). */
  const included = new Set(item.recipe?.includedModifierIds ?? []);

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
    const explicit = selections.filter((s) => s.modifier.action !== 'REMOVE');

    // Defaults apply only when the customer chose nothing in a choice group.
    if (explicit.length === 0) {
      for (const modifierId of group.defaultModifierIds) {
        if (removed.has(modifierId)) continue;
        const modifier = index.modifiers.get(modifierId);
        if (modifier === undefined) continue;
        const priceCents = index.modifierPrice(modifier, variant.sizeKey);
        components.push({
          kind: 'MODIFIER',
          label: `${modifier.name} (default)`,
          cents: priceCents,
          modifierId: modifier.id,
          portion: 'WHOLE',
          action: 'ADD',
        });
        kitchenModifiers.push({
          label: modifier.printLabel ?? modifier.name,
          portion: 'WHOLE',
          action: 'ADD',
        });
        if (modifier.countsAsTopping) toppingTwelfths += PORTION_TWELFTHS.WHOLE;
      }
    }

    for (const { modifier: sel } of explicit) {
      const modifier = index.modifiers.get(sel.modifierId);
      if (modifier === undefined) continue;
      const isIncluded = included.has(modifier.id);
      // Adding a topping the recipe already has changes nothing.
      if (sel.action === 'ADD' && isIncluded) continue;

      if (sel.action === 'SUBSTITUTE') {
        const old =
          sel.replacesModifierId === undefined
            ? undefined
            : index.modifiers.get(sel.replacesModifierId);
        if (old === undefined) continue; // validated earlier; defensive
        const newPrice = index.modifierPrice(modifier, variant.sizeKey);
        const oldPrice = index.modifierPrice(old, variant.sizeKey);
        const higher = tierRank(modifier.tier) > tierRank(old.tier);
        let charge = 0;
        if (higher) {
          charge =
            policies.substitutionHigherTier === 'CHARGE_DIFFERENCE'
              ? Math.max(0, newPrice - oldPrice)
              : newPrice;
        } else if (policies.substitutionEqualOrLowerTier === 'FULL_PRICE') {
          charge = newPrice;
        }
        components.push({
          kind: 'SUBSTITUTION',
          label: `Substitute ${modifier.name} for ${old.name}`,
          cents: charge,
          modifierId: modifier.id,
          portion: 'WHOLE',
          action: 'SUBSTITUTE',
        });
        kitchenModifiers.push({
          label: `NO ${(old.printLabel ?? old.name).toUpperCase()}`,
          portion: 'WHOLE',
          action: 'REMOVE',
        });
        kitchenModifiers.push({
          label: `${ACTION_PRINT_PREFIX.SUBSTITUTE}${modifier.printLabel ?? modifier.name}`,
          portion: 'WHOLE',
          action: 'SUBSTITUTE',
        });
        continue;
      }

      const priced = priceSelection(
        sel,
        index.modifierPrice(modifier, variant.sizeKey),
        policies,
        isIncluded,
      );
      for (let q = 0; q < sel.quantity; q++) {
        components.push({
          kind: 'MODIFIER',
          label: `${priced.labelPrefix}${modifier.name}${portionSuffix(sel)}`,
          cents: priced.cents,
          modifierId: modifier.id,
          portion: sel.portion,
          action: sel.action,
        });
        if (modifier.countsAsTopping) {
          toppingTwelfths += priced.countedPortions * PORTION_TWELFTHS[sel.portion];
        }
      }
      kitchenModifiers.push({
        label: `${ACTION_PRINT_PREFIX[sel.action]}${modifier.printLabel ?? modifier.name}`,
        portion: sel.portion,
        action: sel.action,
      });
    }

    for (const modifierId of removed) {
      const modifier = index.modifiers.get(modifierId);
      if (modifier === undefined) continue;
      // Removing a group default is free; removing a recipe topping may credit (Q-04).
      components.push({
        kind: 'MODIFIER',
        label: `No ${modifier.name}`,
        cents: included.has(modifierId) ? -policies.removalCreditCents : 0,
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
    toppingCount: toppingTwelfths / 12,
    kitchen: {
      name: `${variant.name} ${item.name}`,
      modifiers: kitchenModifiers,
      ...(line.note === undefined ? {} : { note: line.note }),
    },
  };
}

interface PricedSelection {
  cents: number;
  countedPortions: number;
  labelPrefix: string;
}

/** Price one explicit selection: action semantics × portion price. */
function priceSelection(
  sel: CartModifier,
  wholePriceCents: number,
  policies: MenuIndex['menu']['policies'],
  included = false,
): PricedSelection {
  const effect = actionEffect(sel.action, included, policies);
  const onePortion = portionPrice(wholePriceCents, sel.portion, policies);
  return {
    cents: multiplyByQuantity(onePortion, effect.chargedPortions),
    countedPortions: effect.countedPortions,
    labelPrefix: effect.labelPrefix,
  };
}

function portionSuffix(sel: CartModifier): string {
  const label = PORTION_LABEL[sel.portion];
  return label === '' ? '' : ` (${label})`;
}

export function subtotalOf(lines: readonly PricedLine[]): Cents {
  return lines.reduce<Cents>((acc, l) => add(acc, cents(l.extendedCents)), cents(0));
}
