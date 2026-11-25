import type {
  CartModifier,
  MenuItem,
  MenuModifierGroup,
  MenuPolicies,
  Portion,
  PriceComponent,
  PricedLine,
  SectionStyle,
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
import {
  sectionOwnGroupIds,
  tierRank,
  type ResolvedLine,
  type ResolvedSection,
  type SelectionsByGroup,
} from './validate';

const FRACTION_SYMBOL: Record<SectionStyle, string> = { HALVES: '½', THIRDS: '⅓', QUARTERS: '¼' };

/** Accumulates the pieces of one priced line. */
interface LineAccumulator {
  components: PriceComponent[];
  kitchen: PricedLine['kitchen']['modifiers'];
  toppingTwelfths: number;
  /** Names of toppings left off because they are sold out today (Q-80), in order, once. */
  soldOut: string[];
}

const newAcc = (): LineAccumulator => ({
  components: [],
  kitchen: [],
  toppingTwelfths: 0,
  soldOut: [],
});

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
  /** Receives one plain sentence per sold-out topping left off this line (Q-80). */
  warnings?: string[],
): PricedLine {
  const { item, variant, line, lineId } = resolved;
  const acc = newAcc();
  // Toppings the line itself takes off or swaps away: never also left off as sold out.
  const lineHandled = handledIds(resolved.selectionsByGroup);

  let itemName = item.name;
  // "2 Liter Soda", not "Regular 2 Liter Soda": the size word says nothing when the item
  // comes in one unsized variant. Real sizes stay ("Large Strawberry Pizza").
  const sizeless = item.variants.length === 1 && variant.sizeKey === 'regular';
  let kitchenName = sizeless ? item.name : `${variant.name} ${item.name}`;
  let priceRuleName: string | undefined;
  let baseNote: string | undefined;

  if (resolved.sections === undefined) {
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
        // A group not asked on this line (requiresModifierIds) brings no defaults.
        groups: index.groupsForItem(item).filter((g) => !resolved.inapplicableGroupIds.has(g.id)),
      },
      index,
      acc,
      lineHandled,
    );
  } else {
    const { style, parts } = resolved.sections;
    const policies = index.menu.policies;
    const frac = FRACTION_SYMBOL[style];
    itemName = parts.map((p) => `${frac} ${p.item.name}`).join(' / ');
    kitchenName = `${variant.name} ${itemName}`;
    const shared = resolved.sections.sharedGroupIds;
    const wholeGroups = index
      .groupsForItem(item)
      .filter(
        (g) => !g.portionable && shared.has(g.id) && !resolved.inapplicableGroupIds.has(g.id),
      );
    const wholeScope = (): void => {
      // Whole-pizza choices (crust, sauce, bake…) come from the line item's
      // non-portionable groups, with defaults.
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
        lineHandled,
      );
    };
    const toppingGroupsOf = (it: MenuItem): MenuModifierGroup[] =>
      index.groupsForItem(it).filter((g) => g.portionable);
    // A section pizza's own groups (Pesto Chicken's Bacon / No bacon on a plain split
    // pizza, validate.ts sectionOwnGroupIds) are priced in that section at its portion,
    // with their defaults; its other topping groups are the line's, without defaults.
    const ownGroupsOf = (part: ResolvedSection): MenuModifierGroup[] => {
      const own = sectionOwnGroupIds(part.item, index);
      return index
        .groupsForItem(part.item)
        .filter((g) => own.has(g.id) && !part.inapplicableGroupIds.has(g.id));
    };
    const sharedToppingGroupsOf = (part: ResolvedSection): MenuModifierGroup[] => {
      const own = sectionOwnGroupIds(part.item, index);
      return toppingGroupsOf(part.item).filter((g) => !own.has(g.id));
    };
    const priceOwnGroups = (part: ResolvedSection, into: LineAccumulator): void => {
      priceScope(
        {
          item: part.item,
          sizeKey: part.variant.sizeKey,
          included: recipeOf(part.item),
          selectionsByGroup: part.selectionsByGroup,
          forcePortion: part.portion,
          applyDefaults: true,
          groups: ownGroupsOf(part),
        },
        index,
        into,
        lineHandled,
      );
    };

    if (policies.splitPricing === 'MAX_SECTION') {
      // ADR-0011: each section is priced as a whole pizza of this size plus its
      // own toppings at the partial price; the pizza costs the dearest section.
      // Toppings on the whole pizza add the full price on top.
      // How many of each section's components are its topping choices (the rest are the
      // section pizza's own groups, such as Pesto Chicken's bacon answer).
      const toppingCounts: number[] = [];
      const sectionAccs = parts.map((part) => {
        const a = newAcc();
        priceScope(
          {
            item: part.item,
            sizeKey: part.variant.sizeKey,
            included: recipeOf(part.item),
            selectionsByGroup: part.selectionsByGroup,
            forcePortion: part.portion,
            applyDefaults: false,
            groups: sharedToppingGroupsOf(part),
          },
          index,
          a,
          lineHandled,
        );
        toppingCounts.push(a.components.length);
        priceOwnGroups(part, a);
        return a;
      });
      // Owner's note 8 (2026-11-25): a topping the customer adds to a specialty section
      // always costs its partial price, whichever section is the dearest. Those charges sit
      // outside the comparison, so adding one more can never make the pizza cheaper. A
      // cheese or build-your-own section's toppings are its build: they compete as before.
      // A swap's upcharge (kind SUBSTITUTION) competes as part of its section, as before.
      const added = sectionAccs.map((a, i) => {
        const part = parts[i];
        const specialty = part !== undefined && recipeOf(part.item).size > 0;
        return a.components.map(
          (c, j) =>
            specialty &&
            j < (toppingCounts[i] ?? 0) &&
            c.kind === 'MODIFIER' &&
            c.action !== 'REMOVE' &&
            c.cents > 0,
        );
      });
      const bases = parts.map((p) => sectionBase(p, overrides));
      // The comparison value: base plus every charge that is not an added specialty topping.
      const totals = parts.map((_, i) =>
        add(
          bases[i] ?? cents(0),
          sum(
            (sectionAccs[i]?.components ?? [])
              .filter((_c, j) => added[i]?.[j] !== true)
              .map((c) => cents(c.cents)),
          ),
        ),
      );
      let winner = 0;
      totals.forEach((t, i) => {
        if (t > (totals[winner] ?? 0)) winner = i;
      });
      const top = parts[winner];
      if (top !== undefined) {
        const sameItem = parts.every((p) => p.item.id === top.item.id);
        const tie = totals.every((t) => t === totals[0]);
        // "priced as the ½ Combination", or "priced as the left half" when every section is the same pizza.
        const winnerLabel = sameItem ? PORTION_LABEL[top.portion] : `${frac} ${top.item.name}`;
        const plain = sameItem && tie;
        acc.components.push({
          kind: 'BASE',
          label: `${itemName} (${variant.name}${plain ? '' : `, priced as the ${winnerLabel}`})`,
          cents: bases[winner] ?? 0,
        });
        priceRuleName = overrides.get(overrideKey(top.item.id, top.variant.id))?.ruleName;
        if (!plain) baseNote = `priced as the most expensive section (${winnerLabel})`;
      }
      wholeScope();
      sectionAccs.forEach((a, i) => {
        a.components.forEach((c, j) => {
          acc.components.push(
            i === winner || added[i]?.[j] === true
              ? c
              : { ...c, cents: 0, label: `${c.label} (covered by the split price)` },
          );
        });
        acc.kitchen.push(...a.kitchen);
        acc.toppingTwelfths += a.toppingTwelfths;
        for (const name of a.soldOut) if (!acc.soldOut.includes(name)) acc.soldOut.push(name);
      });
      const toppingGroups = toppingGroupsOf(item).filter((g) => shared.has(g.id));
      priceScope(
        {
          item,
          sizeKey: variant.sizeKey,
          included: new Set(),
          selectionsByGroup: pick(resolved.selectionsByGroup, toppingGroups),
          forcePortion: undefined,
          applyDefaults: false,
          groups: toppingGroups,
        },
        index,
        acc,
        lineHandled,
      );
    } else {
      // Earlier options (HIGHER_HALF / AVERAGE / SUM_OF_HALVES), kept for other
      // operators: whole toppings are split into the sections so each prices
      // them against its own recipe at the partial price.
      baseNote = splitNote(parts, policies, overrides);
      acc.components.push(splitBase(parts, frac, variant.name, policies, overrides));
      wholeScope();
      for (const part of parts) {
        const toppingGroups = sharedToppingGroupsOf(part);
        const wholeToppings = pick(resolved.selectionsByGroup, toppingGroups);
        const merged: SelectionsByGroup = new Map();
        for (const g of toppingGroups) {
          const combined = [
            ...(wholeToppings.get(g.id) ?? []),
            ...(part.selectionsByGroup.get(g.id) ?? []),
          ];
          if (combined.length > 0) merged.set(g.id, combined);
        }
        priceScope(
          {
            item: part.item,
            sizeKey: part.variant.sizeKey,
            included: recipeOf(part.item),
            selectionsByGroup: merged,
            forcePortion: part.portion,
            applyDefaults: false,
            groups: toppingGroups,
          },
          index,
          acc,
          lineHandled,
        );
        priceOwnGroups(part, acc);
      }
    }
  }

  for (const name of acc.soldOut)
    warnings?.push(`No ${name} today: it is sold out, so it is left off the ${kitchenName}`);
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

function sectionBase(part: ResolvedSection, overrides: PriceOverrides): Cents {
  return cents(
    overrides.get(overrideKey(part.item.id, part.variant.id))?.priceCents ??
      part.variant.priceCents,
  );
}

/** One-line reason for a split pizza's base price under the earlier options, for order review. */
function splitNote(
  parts: readonly ResolvedSection[],
  policies: MenuPolicies,
  overrides: PriceOverrides,
): string | undefined {
  const bases = parts.map((p) => sectionBase(p, overrides));
  switch (policies.splitPricing) {
    case 'HIGHER_HALF':
      return bases.every((b) => b === bases[0]) ? undefined : 'priced as the higher half';
    case 'AVERAGE':
      return 'priced as the average of the two halves';
    case 'SUM_OF_HALVES':
      return 'priced as the sum of the two halves';
    case 'MAX_SECTION':
      return undefined;
  }
}

/** Base price of a split pizza under the earlier options (HIGHER_HALF / AVERAGE / SUM_OF_HALVES). */
function splitBase(
  parts: readonly ResolvedSection[],
  frac: string,
  sizeName: string,
  policies: MenuPolicies,
  overrides: PriceOverrides,
): PriceComponent {
  const bases = parts.map((p) => sectionBase(p, overrides));
  const total = sum(bases);
  const same = bases.every((b) => b === bases[0]);
  const name = `${parts.map((p) => `${frac} ${p.item.name}`).join(' / ')} (${sizeName}`;
  switch (policies.splitPricing) {
    case 'AVERAGE':
      return {
        kind: 'BASE',
        label: `${name}, average of halves)`,
        cents: applyFactor(total, 1, parts.length),
      };
    case 'SUM_OF_HALVES':
      return {
        kind: 'BASE',
        label: `${name}, sum of halves)`,
        // One rounding for the set (not one per section), so ½A + ½A prices as A.
        cents: applyFactor(
          total,
          policies.halfPortionFactor.numerator,
          policies.halfPortionFactor.denominator,
          'HALF_UP',
        ),
      };
    case 'HIGHER_HALF':
    case 'MAX_SECTION':
      return {
        kind: 'BASE',
        label: `${name}${same ? '' : ', priced as the higher half'})`,
        cents: cents(Math.max(...bases)),
      };
  }
}

interface PriceScope {
  item: MenuItem;
  sizeKey: string;
  included: Set<string>;
  selectionsByGroup: SelectionsByGroup;
  /** Inside a section, every selection is priced as that portion. */
  forcePortion: Portion | undefined;
  applyDefaults: boolean;
  groups: MenuModifierGroup[];
}

/** Price the selections (and defaults) of one scope into the accumulator. */
function priceScope(
  scope: PriceScope,
  index: MenuIndex,
  acc: LineAccumulator,
  lineHandled: ReadonlySet<string> = new Set(),
): void {
  const policies = index.menu.policies;
  const { sizeKey, included } = scope;
  const handled = new Set([...lineHandled, ...handledIds(scope.selectionsByGroup)]);
  const priceOf = (modifier: Parameters<MenuIndex['modifierPrice']>[0]): number =>
    index.modifierPrice(modifier, sizeKey);

  for (const group of scope.groups) {
    const selections = scope.selectionsByGroup.get(group.id) ?? [];
    const removed = new Set(
      selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
    );
    const explicit = selections.filter((s) => s.modifier.action !== 'REMOVE');

    if (scope.applyDefaults && explicit.length === 0) {
      // A default in a section (a section pizza's own group) sits on that section only.
      const portion: Portion = scope.forcePortion ?? 'WHOLE';
      for (const modifierId of group.defaultModifierIds) {
        if (removed.has(modifierId)) continue;
        const modifier = index.modifiers.get(modifierId);
        if (modifier === undefined) continue;
        if (!modifier.available) {
          leaveOff(acc, modifier, portion, cents(0));
          continue;
        }
        acc.components.push({
          kind: 'INCLUDED',
          label: `${modifier.name} (default)${portionSuffix(portion)}`,
          cents: portionPrice(priceOf(modifier), portion, policies),
          modifierId: modifier.id,
          portion,
          action: 'ADD',
          ...(modifier.countsAsTopping ? { countedTwelfths: PORTION_TWELFTHS[portion] } : {}),
        });
        if (group.printDefault !== false) {
          acc.kitchen.push({
            label: modifier.printLabel ?? modifier.name,
            portion,
            action: 'ADD',
          });
        }
        if (modifier.countsAsTopping) acc.toppingTwelfths += PORTION_TWELFTHS[portion];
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

      // Tapping the default of a group that does not print it (Regular crust) prints nothing.
      const silent =
        group.printDefault === false &&
        sel.action === 'ADD' &&
        group.defaultModifierIds.includes(modifier.id);
      pushSelection(acc, modifier, sel, portion, priceOf(modifier), isIncluded, policies, silent);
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

    // Q-80: a recipe topping sold out today comes off as if the customer had said "no"
    // (the same removal credit), and the ticket and quote say so.
    for (const modifierId of included) {
      if (handled.has(modifierId)) continue;
      if (index.groupOfModifierForItem(scope.item, modifierId)?.id !== group.id) continue;
      const modifier = index.modifiers.get(modifierId);
      if (modifier === undefined || modifier.available) continue;
      const portion: Portion = scope.forcePortion ?? 'WHOLE';
      leaveOff(
        acc,
        modifier,
        portion,
        portionPrice(policies.removalCreditCents, portion, policies),
      );
    }
  }
}

/** Modifier ids a scope takes off or swaps away. */
function handledIds(selections: SelectionsByGroup): Set<string> {
  const ids = new Set<string>();
  for (const list of selections.values())
    for (const { modifier: sel } of list) {
      if (sel.action === 'REMOVE') ids.add(sel.modifierId);
      if (sel.action === 'SUBSTITUTE' && sel.replacesModifierId !== undefined)
        ids.add(sel.replacesModifierId);
    }
  return ids;
}

/** A topping the pizza would have had, left off because it is sold out today (Q-80). */
function leaveOff(
  acc: LineAccumulator,
  modifier: Parameters<MenuIndex['modifierPrice']>[0],
  portion: Portion,
  credit: Cents,
): void {
  acc.components.push({
    kind: 'MODIFIER',
    label: `No ${modifier.name} (sold out)${portionSuffix(portion)}`,
    cents: negate(credit),
    modifierId: modifier.id,
    portion,
    action: 'REMOVE',
  });
  acc.kitchen.push({
    label: `NO ${(modifier.printLabel ?? modifier.name).toUpperCase()}`,
    portion,
    action: 'REMOVE',
  });
  if (!acc.soldOut.includes(modifier.name)) acc.soldOut.push(modifier.name);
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
  silent = false,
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
  if (silent) return;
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
