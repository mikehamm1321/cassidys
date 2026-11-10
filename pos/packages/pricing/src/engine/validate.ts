import {
  SECTION_PORTIONS,
  type Cart,
  type CartLine,
  type CartModifier,
  type CartSection,
  type MenuItem,
  type MenuVariant,
  type Portion,
  type PricingContext,
  type SectionStyle,
} from '@cassidys/contracts';
import { similarNames, type ErrorCollector } from './errors';
import type { MenuIndex } from './menu-index';

export interface Selection {
  modifier: CartModifier;
  path: string;
}
export type SelectionsByGroup = Map<string, Selection[]>;

/** One section of a split pizza, resolved (ADR-0011). */
export interface ResolvedSection {
  portion: Portion;
  item: MenuItem;
  variant: MenuVariant;
  selectionsByGroup: SelectionsByGroup;
}

/** A cart line that passed validation, with its resolved menu records. */
export interface ResolvedLine {
  lineId: string;
  index: number;
  line: CartLine;
  item: MenuItem;
  variant: MenuVariant;
  /** Explicit whole-item modifier selections grouped by the group they belong to. */
  selectionsByGroup: SelectionsByGroup;
  sections?: {
    style: SectionStyle;
    parts: ResolvedSection[];
    /** Whole-pizza groups of a split line: the line item's, less specialty-only ones. */
    sharedGroupIds: ReadonlySet<string>;
  };
}

export function tierRank(tier: 'A' | 'B' | 'C'): number {
  return tier === 'A' ? 1 : tier === 'B' ? 2 : 3;
}

export function lineIdOf(line: CartLine, index: number): string {
  return line.lineId ?? `line-${index + 1}`;
}

function recipeOf(item: MenuItem): Set<string> {
  return new Set(item.recipe?.includedModifierIds ?? []);
}

/**
 * Stage 1 of BLUEPRINT §9.2: structure, availability, channel, selection
 * rules. Collects every error instead of stopping at the first so a terminal
 * (or the AI agent) can report all of them in one round. Combo membership
 * is validated separately in combos.ts once every line has resolved.
 */
export function validateCart(
  cart: Cart,
  ctx: PricingContext,
  index: MenuIndex,
  errors: ErrorCollector,
): ResolvedLine[] {
  const resolved: ResolvedLine[] = [];
  if (index.items.size === 0) {
    errors.add('MENU_EMPTY', 'The published menu has no items');
    return resolved;
  }

  cart.lines.forEach((line, i) => {
    const lineId = lineIdOf(line, i);
    const path = `lines.${i}`;
    const item = resolveItem(line.itemId, `${path}.itemId`, lineId, ctx, index, errors);
    if (item === undefined) return;
    const variant = index.variants.get(item.id)?.get(line.variantId);
    if (variant === undefined) {
      errors.add('VARIANT_UNKNOWN', `${item.name} does not come in "${line.variantId}"`, {
        path: `${path}.variantId`,
        lineId,
        suggestions: item.variants.map((v) => v.id),
      });
      return;
    }
    if (!Number.isInteger(line.quantity) || line.quantity < 1) {
      errors.add('QUANTITY_INVALID', 'Quantity must be a whole number of at least 1', {
        path: `${path}.quantity`,
        lineId,
      });
      return;
    }
    const errorsBefore = errors.errors.length;

    // Split pizzas (ADR-0011): every section is a pizza in the line's size.
    let sections: ResolvedLine['sections'];
    let includedForWhole = recipeOf(item);
    let sharedGroupIds: ReadonlySet<string> | undefined;
    if (line.sections !== undefined) {
      const { style, parts } = line.sections;
      const sectionsPath = `${path}.sections`;
      if (item.kind !== 'PIZZA') {
        errors.add('SECTIONS_INVALID', `${item.name} cannot be split`, {
          path: sectionsPath,
          lineId,
        });
        return;
      }
      if (!variant.allowsSections) {
        errors.add(
          'SECTIONS_INVALID',
          `${variant.name} ${item.name} is sold whole only; it cannot be split`,
          { path: sectionsPath, lineId },
        );
        return;
      }
      if (!index.menu.policies.sectionStyles.includes(style)) {
        errors.add(
          'SECTIONS_INVALID',
          `${style.toLowerCase()} are not offered (allowed: ${index.menu.policies.sectionStyles.join(', ').toLowerCase()})`,
          { path: `${sectionsPath}.style`, lineId },
        );
        return;
      }
      const expected = SECTION_PORTIONS[style];
      const given = parts.map((p) => p.portion);
      const sameSet =
        given.length === expected.length &&
        new Set(given).size === given.length &&
        given.every((p) => expected.includes(p));
      if (!sameSet) {
        errors.add(
          'SECTIONS_INVALID',
          `A pizza split in ${style.toLowerCase()} needs exactly the sections ${expected.join(', ')}`,
          { path: `${sectionsPath}.parts`, lineId, suggestions: [...expected] },
        );
        return;
      }
      sharedGroupIds = splitLineGroupIds(item, index);
      const resolvedParts: ResolvedSection[] = [];
      parts.forEach((part, k) => {
        const r = resolveSection(
          part,
          variant,
          `${sectionsPath}.parts.${k}`,
          lineId,
          ctx,
          index,
          errors,
        );
        if (r !== undefined) resolvedParts.push(r);
      });
      if (resolvedParts.length !== parts.length) return;
      sections = { style, parts: resolvedParts, sharedGroupIds };
      includedForWhole = new Set(resolvedParts.flatMap((p) => [...recipeOf(p.item)]));
    }

    const selectionsByGroup = validateSelections(
      {
        item,
        sizeKey: variant.sizeKey,
        sizeName: variant.name,
        included: includedForWhole,
        selections: line.modifiers,
        basePath: `${path}.modifiers`,
        lineId,
        forcePortion: undefined,
        enforceRequired: true,
        ...(sharedGroupIds === undefined ? {} : { lineGroupIds: sharedGroupIds }),
      },
      index,
      errors,
    );
    if (errors.errors.length > errorsBefore) return;

    resolved.push({
      lineId,
      index: i,
      line,
      item,
      variant,
      selectionsByGroup,
      ...(sections === undefined ? {} : { sections }),
    });
  });

  return resolved;
}

function resolveItem(
  itemId: string,
  path: string,
  lineId: string,
  ctx: PricingContext,
  index: MenuIndex,
  errors: ErrorCollector,
): MenuItem | undefined {
  const item = index.items.get(itemId);
  if (item === undefined) {
    errors.add('ITEM_UNKNOWN', `"${itemId}" is not on the menu`, {
      path,
      lineId,
      suggestions: similarNames(itemId, index.items.keys()),
    });
    return undefined;
  }
  if (!item.active || !item.available) {
    errors.add('ITEM_UNAVAILABLE', `${item.name} is not available right now`, { path, lineId });
    return undefined;
  }
  if (item.channels !== undefined && !item.channels.includes(ctx.channel)) {
    errors.add('ITEM_NOT_ON_CHANNEL', `${item.name} cannot be ordered via ${ctx.channel}`, {
      path,
      lineId,
    });
    return undefined;
  }
  return item;
}

const specialtyOnlyCache = new WeakMap<MenuIndex, ReadonlySet<string>>();

/**
 * Groups only specialty pizzas carry: on some pizza with a recipe and on no pizza without
 * one (Pesto Chicken's forced Bacon / No bacon). On a split pizza such a group is never a
 * whole-pizza choice; it is answered in the section of each pizza that has it (owner,
 * 2026-11-09: "The pesto needs to ask even if it's a half pizza"). Crust, sauce and topping
 * groups are on plain pizzas too (a gluten-free pizza's crust group included), so they keep
 * the line's rules.
 */
export function specialtyOnlyGroupIds(index: MenuIndex): ReadonlySet<string> {
  const cached = specialtyOnlyCache.get(index);
  if (cached !== undefined) return cached;
  const result = specialtyOnly([...index.items.values()]);
  specialtyOnlyCache.set(index, result);
  return result;
}

/**
 * The rule itself, over a menu's items. It fails safe to the old behaviour (every group a
 * whole-pizza choice) when the menu cannot show which groups are specialty-only: no plain
 * pizza to compare with, or a group every specialty carries (that is a pizza group the
 * plain pizza is missing, such as crust, not one specialty's own choice). Mirrored by the
 * POS builder's `sectionOwnGroupsFor`; change both together.
 */
export function specialtyOnly(items: readonly MenuItem[]): ReadonlySet<string> {
  const pizzas = items.filter((i) => i.kind === 'PIZZA');
  const hasRecipe = (i: MenuItem) => (i.recipe?.includedModifierIds.length ?? 0) > 0;
  const plain = pizzas.filter((i) => !hasRecipe(i));
  const specialties = pizzas.filter(hasRecipe);
  if (plain.length === 0 || specialties.length < 2) return new Set();
  const onPlain = new Set(plain.flatMap((i) => i.modifierGroupIds));
  return new Set(
    specialties
      .flatMap((i) => i.modifierGroupIds)
      .filter(
        (id) => !onPlain.has(id) && !specialties.every((i) => i.modifierGroupIds.includes(id)),
      ),
  );
}

/** The whole-pizza groups of a split line: the line item's, less the specialty-only ones. */
export function splitLineGroupIds(lineItem: MenuItem, index: MenuIndex): ReadonlySet<string> {
  const only = specialtyOnlyGroupIds(index);
  return new Set(lineItem.modifierGroupIds.filter((id) => !only.has(id)));
}

/** A section pizza's own groups: its specialty-only groups, answered in that section. */
export function sectionOwnGroupIds(sectionItem: MenuItem, index: MenuIndex): ReadonlySet<string> {
  const only = specialtyOnlyGroupIds(index);
  return new Set(sectionItem.modifierGroupIds.filter((id) => only.has(id)));
}

function resolveSection(
  part: CartSection,
  lineVariant: MenuVariant,
  path: string,
  lineId: string,
  ctx: PricingContext,
  index: MenuIndex,
  errors: ErrorCollector,
): ResolvedSection | undefined {
  const item = resolveItem(part.itemId, `${path}.itemId`, lineId, ctx, index, errors);
  if (item === undefined) return undefined;
  if (item.kind !== 'PIZZA') {
    errors.add('SECTIONS_INVALID', `${item.name} is not a pizza, so it cannot be a section`, {
      path: `${path}.itemId`,
      lineId,
    });
    return undefined;
  }
  const variant = item.variants.find((v) => v.sizeKey === lineVariant.sizeKey);
  if (variant === undefined) {
    errors.add(
      'SECTIONS_INVALID',
      `${item.name} does not come in ${lineVariant.name}, so it cannot be part of one`,
      { path: `${path}.itemId`, lineId, suggestions: item.variants.map((v) => v.sizeKey) },
    );
    return undefined;
  }
  const before = errors.errors.length;
  const selectionsByGroup = validateSelections(
    {
      item,
      sizeKey: variant.sizeKey,
      sizeName: lineVariant.name,
      included: recipeOf(item),
      selections: part.modifiers,
      basePath: `${path}.modifiers`,
      lineId,
      forcePortion: part.portion,
      enforceRequired: false,
      ownGroupIds: sectionOwnGroupIds(item, index),
    },
    index,
    errors,
  );
  if (errors.errors.length > before) return undefined;
  return { portion: part.portion, item, variant, selectionsByGroup };
}

interface SelectionScope {
  item: MenuItem;
  /** Size of the pizza (or section) the selections go on. */
  sizeKey: string;
  sizeName: string;
  /** Toppings already part of the item (specialty recipe; union of the sections for a whole). */
  included: Set<string>;
  selections: CartModifier[];
  basePath: string;
  lineId: string;
  /** Inside a section: every selection is that section; explicit portions are not allowed. */
  forcePortion: Portion | undefined;
  /** Required-group checks apply to the whole item, not to a section... */
  enforceRequired: boolean;
  /**
   * ...except a section pizza's own groups (`sectionOwnGroupIds`): those are allowed in
   * the section whatever their portionability, and their required checks apply there.
   */
  ownGroupIds?: ReadonlySet<string>;
  /** On a split line: only these groups are whole-pizza choices (`splitLineGroupIds`). */
  lineGroupIds?: ReadonlySet<string>;
}

/** Per-selection and per-group rules for one scope (the whole item or one section). */
function validateSelections(
  scope: SelectionScope,
  index: MenuIndex,
  errors: ErrorCollector,
): SelectionsByGroup {
  const { item, included, lineId } = scope;
  const policies = index.menu.policies;
  const selectionsByGroup: SelectionsByGroup = new Map();
  // R-04: one topping and portion once per scope (more of it is Extra or Double).
  const seen = new Set<string>();

  scope.selections.forEach((sel, j) => {
    const selPath = `${scope.basePath}.${j}`;
    const modifier = index.modifiers.get(sel.modifierId);
    if (modifier === undefined) {
      errors.add('MODIFIER_UNKNOWN', `"${sel.modifierId}" is not a known option`, {
        path: `${selPath}.modifierId`,
        lineId,
        suggestions: similarNames(sel.modifierId, index.modifiers.keys()),
      });
      return;
    }
    const group = index.groupOfModifierForItem(item, modifier.id);
    if (group === undefined) {
      errors.add('MODIFIER_NOT_ALLOWED', `${modifier.name} is not an option for ${item.name}`, {
        path: `${selPath}.modifierId`,
        lineId,
      });
      return;
    }
    if (scope.lineGroupIds !== undefined && !scope.lineGroupIds.has(group.id)) {
      errors.add(
        'MODIFIER_NOT_ALLOWED',
        `${modifier.name} is not a choice for the whole split pizza; put it in its section`,
        { path: `${selPath}.modifierId`, lineId },
      );
      return;
    }
    if (!modifier.active || !modifier.available) {
      errors.add('MODIFIER_UNAVAILABLE', `${modifier.name} is not available right now`, {
        path: `${selPath}.modifierId`,
        lineId,
      });
      return;
    }
    const once = `${modifier.id}|${sel.portion}`;
    if (seen.has(once)) {
      errors.add(
        'INVALID_ACTION',
        `${modifier.name} is already on this pizza${sel.portion === 'WHOLE' ? '' : ` (${sel.portion})`}; for more, choose Extra or Double`,
        { path: `${selPath}.modifierId`, lineId },
      );
      return;
    }
    seen.add(once);
    // Some options exist only in some sizes (Cassidy's: strawberries are Large only).
    if (modifier.sizeKeys !== undefined && !modifier.sizeKeys.includes(scope.sizeKey)) {
      errors.add(
        'MODIFIER_NOT_ALLOWED',
        `${modifier.name} is not available on a ${scope.sizeName} ${item.name}`,
        { path: `${selPath}.modifierId`, lineId, suggestions: modifier.sizeKeys },
      );
      return;
    }

    if (scope.forcePortion !== undefined) {
      if (sel.portion !== 'WHOLE') {
        errors.add(
          'INVALID_PORTION',
          'Inside a section, toppings cover that section; leave portion out',
          {
            path: `${selPath}.portion`,
            lineId,
          },
        );
        return;
      }
      const own = scope.ownGroupIds?.has(group.id) === true;
      // A section's own choice (bacon or no bacon) is answered, not swapped for a topping.
      if (own && !group.portionable && sel.action === 'SUBSTITUTE') {
        errors.add('INVALID_ACTION', `${modifier.name} is a choice, not a topping to swap in`, {
          path: `${selPath}.action`,
          lineId,
        });
        return;
      }
      if (!own && (!group.portionable || !modifier.allowsPortions)) {
        errors.add(
          'INVALID_PORTION',
          `${modifier.name} applies to the whole pizza; put it on the line, not a section`,
          { path: `${selPath}.modifierId`, lineId },
        );
        return;
      }
    } else if (sel.portion !== 'WHOLE') {
      if (!policies.portionModes.includes(sel.portion)) {
        errors.add(
          'INVALID_PORTION',
          `${sel.portion} portions are not offered (allowed: ${policies.portionModes.join(', ')})`,
          { path: `${selPath}.portion`, lineId },
        );
        return;
      }
      if (!group.portionable || !modifier.allowsPortions) {
        errors.add('INVALID_PORTION', `${modifier.name} can only go on the whole ${item.name}`, {
          path: `${selPath}.portion`,
          lineId,
        });
        return;
      }
    }

    if ((sel.action === 'EXTRA' || sel.action === 'DOUBLE') && !modifier.allowsExtra) {
      errors.add(
        'INVALID_ACTION',
        `${modifier.name} cannot be ordered ${sel.action.toLowerCase()}`,
        {
          path: `${selPath}.action`,
          lineId,
        },
      );
      return;
    }

    if (sel.action === 'SUBSTITUTE') {
      if (sel.portion !== 'WHOLE') {
        errors.add('INVALID_PORTION', 'Substitutions apply to the whole pizza', {
          path: `${selPath}.portion`,
          lineId,
        });
        return;
      }
      if (sel.replacesModifierId === undefined) {
        errors.add(
          'INVALID_ACTION',
          `Say which topping ${modifier.name} replaces (replacesModifierId)`,
          { path: `${selPath}.replacesModifierId`, lineId, suggestions: [...included] },
        );
        return;
      }
      const old = index.modifiers.get(sel.replacesModifierId);
      if (old === undefined || !included.has(old.id)) {
        errors.add(
          'INVALID_ACTION',
          `${old?.name ?? sel.replacesModifierId} is not part of ${item.name}, so it cannot be substituted`,
          { path: `${selPath}.replacesModifierId`, lineId, suggestions: [...included] },
        );
        return;
      }
      if (included.has(modifier.id)) {
        errors.add('INVALID_ACTION', `${modifier.name} is already on ${item.name}`, {
          path: `${selPath}.modifierId`,
          lineId,
        });
        return;
      }
      if (
        tierRank(modifier.tier) > tierRank(old.tier) &&
        policies.substitutionHigherTier === 'NOT_ALLOWED'
      ) {
        errors.add(
          'INVALID_ACTION',
          `${modifier.name} cannot replace ${old.name} on ${item.name} (higher tier); add it instead`,
          { path: `${selPath}.modifierId`, lineId },
        );
        return;
      }
    }

    if (
      sel.action === 'REMOVE' &&
      !group.defaultModifierIds.includes(modifier.id) &&
      !included.has(modifier.id)
    ) {
      errors.add(
        'INVALID_ACTION',
        `${modifier.name} is not on ${item.name} by default, so there is nothing to remove`,
        { path: `${selPath}.action`, lineId },
      );
      return;
    }

    const list = selectionsByGroup.get(group.id) ?? [];
    list.push({ modifier: sel, path: selPath });
    selectionsByGroup.set(group.id, list);
  });

  // Selection rules per group: defaults fill a required group when nothing was chosen.
  for (const group of index.groupsForItem(item)) {
    if (scope.lineGroupIds !== undefined && !scope.lineGroupIds.has(group.id)) continue;
    const selections = selectionsByGroup.get(group.id) ?? [];
    const adds = selections.filter((s) => s.modifier.action !== 'REMOVE');
    const removed = new Set(
      selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
    );
    const distinctAdds = new Set(adds.map((s) => s.modifier.modifierId)).size;
    const effectiveCount =
      distinctAdds > 0
        ? distinctAdds
        : group.defaultModifierIds.filter((d) => !removed.has(d)).length;
    const enforce = scope.enforceRequired || scope.ownGroupIds?.has(group.id) === true;
    if (enforce && effectiveCount < group.minSelect) {
      errors.add(
        'REQUIRED_GROUP_MISSING',
        `${item.name} needs ${group.minSelect === 1 ? 'a' : group.minSelect} ${group.name.toLowerCase()} choice`,
        {
          path: scope.basePath.replace(/\.modifiers$/, ''),
          lineId,
          groupId: group.id,
          suggestions: group.modifierIds,
        },
      );
    }
    if (group.maxSelect !== null && distinctAdds > group.maxSelect) {
      errors.add(
        'MAX_SELECTIONS_EXCEEDED',
        `${group.name} allows at most ${group.maxSelect} for ${item.name}`,
        { path: scope.basePath.replace(/\.modifiers$/, ''), lineId, groupId: group.id },
      );
    }
  }

  return selectionsByGroup;
}
