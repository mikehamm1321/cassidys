import type {
  CartModifier,
  MenuItem,
  MenuModifierGroup,
  MenuPolicies,
  Portion,
  PriceComponent,
  PricedLine,
} from '@cassidys/contracts';
import {
  add,
  applyFactor,
  cents,
  multiplyByQuantity,
  negate,
  sum,
  type Cents,
} from '@cassidys/domain';
import type { MenuIndex } from './menu-index';
import {
  ACTION_PRINT_PREFIX,
  PORTION_LABEL,
  PORTION_TWELFTHS,
  actionEffect,
  portionPrice,
} from './portions';
import { overrideKey, type PriceOverrides } from './rules';
import { tierRank, type ResolvedHalf, type ResolvedLine, type SelectionsByGroup } from './validate';

/** Accumulates the pieces of one priced line. */
interface LineAccumulator {
  components: PriceComponent[];
  kitchen: PricedLine['kitchen']['modifiers'];
  toppingTwelfths: number;
}

/**
 * Stages 2–4 of BLUEPRINT §9.2 for one line: base price, modifier prices
 * (portions §9.3, actions §9.3, recipes §9.4, half-and-half §9.5), extended =
 * unit × quantity. Group defaults the customer did not touch are applied here
 * (they print on the ticket and may cost money, e.g. deep dish). Discounts
 * and tax are filled in by later stages.
 */
export function priceLine(
  resolved: ResolvedLine,
  index: MenuIndex,
  overrides: PriceOverrides = new Map(),
): PricedLine {
  const { item, variant, line, lineId } = resolved;
  const acc: LineAccumulator = { components: [], kitchen: [], toppingTwelfths: 0 };

  let itemName = item.name;
  let kitchenName = `${variant.name} ${item.name}`;
  let priceRuleName: string | undefined;
  let baseNote: string | undefined;

  if (resolved.halves === undefined) {
    const override = overrides.get(overrideKey(item.id, variant.id));
    priceRuleName = override?.ruleName;
    acc.components.push({
      kind: 'BASE',
      label: `${item.name} (${variant.name})${override === undefined ? '' : `, ${override.ruleName}`}`,
      cents: override?.priceCents ?? variant.priceCents,
    });
    priceScope(
      {
        item,
        sizeKey: variant.sizeKey,
        included: recipeOf(item),
        selectionsByGroup: resolved.selectionsByGroup,
        forcePortion: undefined,
        applyDefaults: true,
        groups: index.groupsForItem(item),
      },
      index,
      acc,
    );
  } else {
    const { LEFT, RIGHT } = resolved.halves;
    itemName = `½ ${LEFT.item.name} / ½ ${RIGHT.item.name}`;
    kitchenName = `${variant.name} ${itemName}`;
    baseNote = halfAndHalfNote(LEFT, RIGHT, index.menu.policies, overrides);
    acc.components.push(halfAndHalfBase(LEFT, RIGHT, variant.name, index.menu.policies, overrides));

    // Whole-pizza choices (crust, sauce, bake…) come from the line item's non-portionable
    // groups, with defaults. Whole toppings are split into the two halves so each half
    // prices them against its own recipe (BLUEPRINT §9.5: extras are per half).
    const wholeGroups = index.groupsForItem(item).filter((g) => !g.portionable);
    priceScope(
      {
        item,
        sizeKey: variant.sizeKey,
        included: new Set(),
        selectionsByGroup: pick(resolved.selectionsByGroup, wholeGroups),
        forcePortion: undefined,
        applyDefaults: true,
        groups: wholeGroups,
      },
      index,
      acc,
    );
    for (const half of [LEFT, RIGHT]) {
      const toppingGroups = index.groupsForItem(half.item).filter((g) => g.portionable);
      const wholeToppings = pick(resolved.selectionsByGroup, toppingGroups);
      const merged: SelectionsByGroup = new Map();
      for (const g of toppingGroups) {
        const combined = [
          ...(wholeToppings.get(g.id) ?? []),
          ...(half.selectionsByGroup.get(g.id) ?? []),
        ];
        if (combined.length > 0) merged.set(g.id, combined);
      }
      priceScope(
        {
          item: half.item,
          sizeKey: half.variant.sizeKey,
          included: recipeOf(half.item),
          selectionsByGroup: merged,
          forcePortion: half.side,
          applyDefaults: false,
          groups: toppingGroups,
        },
        index,
        acc,
      );
    }
  }

  const unit: Cents = sum(acc.components.map((c) => cents(c.cents)));
  const extended = multiplyByQuantity(unit, line.quantity);
  return {
    lineId,
    itemId: item.id,
    itemName,
    variantId: variant.id,
    variantName: variant.name,
    sizeKey: variant.sizeKey,
    quantity: line.quantity,
    taxCategoryId: item.taxCategoryId,
    components: acc.components,
    unitCents: unit,
    extendedCents: extended,
    discountCents: 0,
    taxableCents: extended,
    toppingCount: acc.toppingTwelfths / 12,
    ...(priceRuleName === undefined ? {} : { priceRuleName }),
    ...(baseNote === undefined ? {} : { baseNote }),
    kitchen: {
      name: kitchenName,
      modifiers: acc.kitchen,
      ...(line.note === undefined ? {} : { note: line.note }),
    },
  };
}

function recipeOf(item: MenuItem): Set<string> {
  return new Set(item.recipe?.includedModifierIds ?? []);
}

function pick(map: SelectionsByGroup, groups: MenuModifierGroup[]): SelectionsByGroup {
  const out: SelectionsByGroup = new Map();
  for (const g of groups) {
    const list = map.get(g.id);
    if (list !== undefined) out.set(g.id, list);
  }
  return out;
}

/** One-line reason for the half-and-half base price, for order review and the AI agent. */
function halfAndHalfNote(
  left: ResolvedHalf,
  right: ResolvedHalf,
  policies: MenuPolicies,
  overrides: PriceOverrides,
): string | undefined {
  const basePrice = (h: ResolvedHalf): number =>
    overrides.get(overrideKey(h.item.id, h.variant.id))?.priceCents ?? h.variant.priceCents;
  switch (policies.halfAndHalfPricing) {
    case 'HIGHER_HALF':
      return basePrice(left) === basePrice(right) ? undefined : 'priced as the higher half';
    case 'AVERAGE':
      return 'priced as the average of the two halves';
    case 'SUM_OF_HALVES':
      return 'priced as the sum of the two halves';
  }
}

/** Base price of a half-and-half pizza per policies.halfAndHalfPricing (Q-03). */
function halfAndHalfBase(
  left: ResolvedHalf,
  right: ResolvedHalf,
  sizeName: string,
  policies: MenuPolicies,
  overrides: PriceOverrides,
): PriceComponent {
  const basePrice = (h: ResolvedHalf): Cents =>
    cents(overrides.get(overrideKey(h.item.id, h.variant.id))?.priceCents ?? h.variant.priceCents);
  const l = basePrice(left);
  const r = basePrice(right);
  const name = `½ ${left.item.name} / ½ ${right.item.name} (${sizeName}`;
  switch (policies.halfAndHalfPricing) {
    case 'HIGHER_HALF':
      return {
        kind: 'BASE',
        label: `${name}${l === r ? '' : ', priced as the higher half'})`,
        cents: Math.max(l, r),
      };
    case 'AVERAGE':
      return {
        kind: 'BASE',
        label: `${name}, average of halves)`,
        cents: applyFactor(add(l, r), 1, 2),
      };
    case 'SUM_OF_HALVES':
      return {
        kind: 'BASE',
        label: `${name}, sum of halves)`,
        // One rounding for the pair (not one per half), so ½A + ½A prices as A.
        cents: applyFactor(
          add(l, r),
          policies.halfPortionFactor.numerator,
          policies.halfPortionFactor.denominator,
          'HALF_UP',
        ),
      };
  }
}

interface PriceScope {
  item: MenuItem;
  sizeKey: string;
  included: Set<string>;
  selectionsByGroup: SelectionsByGroup;
  /** Inside a half, every selection is priced as that portion. */
  forcePortion: Portion | undefined;
  applyDefaults: boolean;
  groups: MenuModifierGroup[];
}

/** Price the selections (and defaults) of one scope into the accumulator. */
function priceScope(scope: PriceScope, index: MenuIndex, acc: LineAccumulator): void {
  const policies = index.menu.policies;
  const { sizeKey, included } = scope;
  const priceOf = (modifier: Parameters<MenuIndex['modifierPrice']>[0]): number =>
    index.modifierPrice(modifier, sizeKey);

  for (const group of scope.groups) {
    const selections = scope.selectionsByGroup.get(group.id) ?? [];
    const removed = new Set(
      selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
    );
    const explicit = selections.filter((s) => s.modifier.action !== 'REMOVE');

    if (scope.applyDefaults && explicit.length === 0) {
      for (const modifierId of group.defaultModifierIds) {
        if (removed.has(modifierId)) continue;
        const modifier = index.modifiers.get(modifierId);
        if (modifier === undefined) continue;
        acc.components.push({
          kind: 'INCLUDED',
          label: `${modifier.name} (default)`,
          cents: priceOf(modifier),
          modifierId: modifier.id,
          portion: 'WHOLE',
          action: 'ADD',
          ...(modifier.countsAsTopping ? { countedTwelfths: PORTION_TWELFTHS.WHOLE } : {}),
        });
        acc.kitchen.push({
          label: modifier.printLabel ?? modifier.name,
          portion: 'WHOLE',
          action: 'ADD',
        });
        if (modifier.countsAsTopping) acc.toppingTwelfths += PORTION_TWELFTHS.WHOLE;
      }
    }

    for (const { modifier: sel } of explicit) {
      const modifier = index.modifiers.get(sel.modifierId);
      if (modifier === undefined) continue;
      const portion: Portion = scope.forcePortion ?? sel.portion;
      const isIncluded = included.has(modifier.id);
      if (sel.action === 'ADD' && isIncluded) continue; // already on it

      if (sel.action === 'SUBSTITUTE') {
        const old =
          sel.replacesModifierId === undefined
            ? undefined
            : index.modifiers.get(sel.replacesModifierId);
        if (old === undefined) continue; // validated earlier; defensive
        if (!included.has(old.id)) {
          // This half does not have the replaced topping: it is simply an add here.
          pushSelection(
            acc,
            modifier,
            { ...sel, action: 'ADD' },
            portion,
            priceOf(modifier),
            false,
            policies,
          );
          continue;
        }
        const newPortion = portionPrice(priceOf(modifier), portion, policies);
        const oldPortion = portionPrice(priceOf(old), portion, policies);
        const higher = tierRank(modifier.tier) > tierRank(old.tier);
        let charge = 0;
        if (higher) {
          charge =
            policies.substitutionHigherTier === 'CHARGE_DIFFERENCE'
              ? Math.max(0, newPortion - oldPortion)
              : newPortion;
        } else if (policies.substitutionEqualOrLowerTier === 'FULL_PRICE') {
          charge = newPortion;
        }
        acc.components.push({
          kind: 'SUBSTITUTION',
          label: `Substitute ${modifier.name} for ${old.name}${portionSuffix(portion)}`,
          cents: charge,
          modifierId: modifier.id,
          portion,
          action: 'SUBSTITUTE',
        });
        acc.kitchen.push({
          label: `NO ${(old.printLabel ?? old.name).toUpperCase()}`,
          portion,
          action: 'REMOVE',
        });
        acc.kitchen.push({
          label: `${ACTION_PRINT_PREFIX.SUBSTITUTE}${modifier.printLabel ?? modifier.name}`,
          portion,
          action: 'SUBSTITUTE',
        });
        continue;
      }

      pushSelection(acc, modifier, sel, portion, priceOf(modifier), isIncluded, policies);
    }

    for (const { modifier: sel } of selections.filter((s) => s.modifier.action === 'REMOVE')) {
      const modifierId = sel.modifierId;
      const modifier = index.modifiers.get(modifierId);
      if (modifier === undefined) continue;
      const portion: Portion = scope.forcePortion ?? sel.portion;
      // Removing a group default is free; removing a recipe topping may credit (Q-04).
      const credit: Cents = included.has(modifierId)
        ? portionPrice(policies.removalCreditCents, portion, policies)
        : cents(0);
      acc.components.push({
        kind: 'MODIFIER',
        label: `No ${modifier.name}${portionSuffix(portion)}`,
        cents: negate(credit),
        modifierId,
        portion,
        action: 'REMOVE',
      });
      acc.kitchen.push({
        label: `NO ${(modifier.printLabel ?? modifier.name).toUpperCase()}`,
        portion,
        action: 'REMOVE',
      });
    }
  }
}

/** One explicit non-substitute selection: action semantics × portion price × quantity. */
function pushSelection(
  acc: LineAccumulator,
  modifier: Parameters<MenuIndex['modifierPrice']>[0],
  sel: CartModifier,
  portion: Portion,
  wholePriceCents: number,
  included: boolean,
  policies: MenuPolicies,
): void {
  const effect = actionEffect(sel.action, included, policies);
  const onePortion = portionPrice(wholePriceCents, portion, policies);
  const charge = multiplyByQuantity(onePortion, effect.chargedPortions);
  const countedTwelfths = modifier.countsAsTopping
    ? effect.countedPortions * PORTION_TWELFTHS[portion]
    : 0;
  for (let q = 0; q < sel.quantity; q++) {
    acc.components.push({
      kind: 'MODIFIER',
      label: `${effect.labelPrefix}${modifier.name}${portionSuffix(portion)}`,
      cents: charge,
      modifierId: modifier.id,
      portion,
      action: sel.action,
      ...(countedTwelfths > 0 ? { countedTwelfths } : {}),
    });
    acc.toppingTwelfths += countedTwelfths;
  }
  acc.kitchen.push({
    label: `${ACTION_PRINT_PREFIX[sel.action]}${modifier.printLabel ?? modifier.name}`,
    portion,
    action: sel.action,
  });
}

function portionSuffix(portion: Portion): string {
  const label = PORTION_LABEL[portion];
  return label === '' ? '' : ` (${label})`;
}

export function subtotalOf(lines: readonly PricedLine[]): Cents {
  return lines.reduce<Cents>((acc, l) => add(acc, cents(l.extendedCents)), cents(0));
}
