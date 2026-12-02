import {
  groupApplies,
  SECTION_PORTIONS,
  type Cart,
  type CartLine,
  type CartModifier,
  type CartSection,
  type MenuItem,
  type MenuModifierGroup,
  type MenuVariant,
  type Portion,
  type PricingContext,
  type SectionStyle,
  variantAvailable,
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
  /** Groups not asked in this section (`requiresModifierIds` not met): no defaults. */
  inapplicableGroupIds: ReadonlySet<string>;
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
  /** Whole-item groups not asked on this line (`requiresModifierIds` not met): no defaults. */
  inapplicableGroupIds: ReadonlySet<string>;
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

  // Audit 2026-11-19, A1-05: lines are keyed by id (coupons, combos, the kitchen). A repeated
  // id merged two lines and credited a percent coupon twice. An id given by position
  // (`line-2`) counts too.
  const firstAt = new Map<string, number>();
  cart.lines.forEach((line, i) => {
    const id = lineIdOf(line, i);
    const first = firstAt.get(id);
    if (first === undefined) firstAt.set(id, i);
    else
      errors.add(
        'LINE_ID_DUPLICATE',
        `Line ${String(i + 1)} has the same id "${id}" as line ${String(first + 1)}; every line needs its own id`,
        { path: `lines.${String(i)}.lineId`, lineId: id },
      );
  });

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
    // Q-80: a size sold out today ("no more Large dough") is refused by name.
    if (!variantAvailable(variant)) {
      errors.add('VARIANT_UNAVAILABLE', `${variant.name} ${item.name} is sold out right now`, {
        path: `${path}.variantId`,
        lineId,
        suggestions: item.variants.filter(variantAvailable).map((v) => v.id),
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
      // The line's own picks, by group, so a section's conditions see the whole pizza (the
      // line chose Pan: the crust group's default regular crust is not on it anywhere).
      const linePicks: SelectionsByGroup = new Map();
      line.modifiers.forEach((m, j) => {
        const g = index.groupOfModifierForItem(item, m.modifierId);
        if (g === undefined) return;
        linePicks.set(g.id, [
          ...(linePicks.get(g.id) ?? []),
          { modifier: m, path: `${path}.modifiers.${j}` },
        ]);
      });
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
          linePicks,
        );
        if (r !== undefined) resolvedParts.push(r);
      });
      if (resolvedParts.length !== parts.length) return;
      sections = { style, parts: resolvedParts, sharedGroupIds };
      includedForWhole = new Set(resolvedParts.flatMap((p) => [...recipeOf(p.item)]));
    }

    const { selectionsByGroup, inapplicableGroupIds } = validateSelections(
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
        ...(sections === undefined
          ? {}
          : {
              sectionRecipes: sections.parts.map((p) => ({
                portion: p.portion,
                included: recipeOf(p.item),
              })),
            }),
      },
      index,
      errors,
    );
    if (errors.errors.length > errorsBefore) return;
    if (line.sections !== undefined) {
      refuseLineToppingInSection(line, path, lineId, index, errors);
      if (errors.errors.length > errorsBefore) return;
    }

    resolved.push({
      lineId,
      index: i,
      line,
      item,
      variant,
      selectionsByGroup,
      inapplicableGroupIds,
      ...(sections === undefined ? {} : { sections }),
    });
  });

  return resolved;
}

/** Halves, thirds and quarters: parts of one family never overlap each other. */
const PORTION_FAMILY: Record<Portion, string> = {
  WHOLE: 'WHOLE',
  LEFT: 'HALVES',
  RIGHT: 'HALVES',
  T1: 'THIRDS',
  T2: 'THIRDS',
  T3: 'THIRDS',
  Q1: 'QUARTERS',
  Q2: 'QUARTERS',
  Q3: 'QUARTERS',
  Q4: 'QUARTERS',
};

/**
 * Could two portions cover the same part of the pizza? The whole covers every part; parts
 * of different families (a half and a quarter) have no agreed geometry, so they may.
 */
export function portionsOverlap(a: Portion, b: Portion): boolean {
  return a === b || a === 'WHOLE' || b === 'WHOLE' || PORTION_FAMILY[a] !== PORTION_FAMILY[b];
}

/**
 * R-19 across scopes: a topping the split line already has on the whole pizza (or on an
 * overlapping part) cannot be picked again in a section; it would be charged twice.
 */
function refuseLineToppingInSection(
  line: CartLine,
  path: string,
  lineId: string,
  index: MenuIndex,
  errors: ErrorCollector,
): void {
  line.sections?.parts.forEach((part, k) => {
    part.modifiers.forEach((m, j) => {
      const onLine = line.modifiers.find(
        (l) => l.modifierId === m.modifierId && portionsOverlap(l.portion, part.portion),
      );
      if (onLine === undefined) return;
      const name = index.modifiers.get(m.modifierId)?.name ?? m.modifierId;
      const where = onLine.portion === 'WHOLE' ? 'the whole pizza' : `the ${onLine.portion} part`;
      errors.add(
        'INVALID_ACTION',
        `${name} is already on ${where}; for more, choose Extra or Double there`,
        { path: `${path}.sections.parts.${k}.modifiers.${j}.modifierId`, lineId },
      );
    });
  });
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
  // A1-07: a hidden category hides its items everywhere, so a cached cart cannot order them.
  const categoryHidden = index.categories.get(item.categoryId)?.active === false;
  if (!item.active || !item.available || categoryHidden) {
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
  linePicks: SelectionsByGroup,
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
  if (!variantAvailable(variant)) {
    errors.add(
      'VARIANT_UNAVAILABLE',
      `${variant.name} ${item.name} is sold out right now, so it cannot be part of one`,
      { path: `${path}.itemId`, lineId },
    );
    return undefined;
  }
  const before = errors.errors.length;
  const { selectionsByGroup, inapplicableGroupIds } = validateSelections(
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
      linePicks,
    },
    index,
    errors,
  );
  if (errors.errors.length > before) return undefined;
  return { portion: part.portion, item, variant, selectionsByGroup, inapplicableGroupIds };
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
  /** Inside a section: the line's own picks, for deciding which conditional groups apply. */
  linePicks?: SelectionsByGroup;
  /** The whole-pizza scope of a split line: each section's portion and recipe. */
  sectionRecipes?: readonly { portion: Portion; included: ReadonlySet<string> }[];
}

/** Per-selection and per-group rules for one scope (the whole item or one section). */
function validateSelections(
  scope: SelectionScope,
  index: MenuIndex,
  errors: ErrorCollector,
): { selectionsByGroup: SelectionsByGroup; inapplicableGroupIds: ReadonlySet<string> } {
  const { item, included, lineId } = scope;
  const policies = index.menu.policies;
  const selectionsByGroup: SelectionsByGroup = new Map();
  // R-04 / R-19: one topping covers each part of the scope once (more of it is Extra or Double).
  const seen = new Map<string, Portion[]>();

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
    // Taking a sold-out topping off is always allowed (Q-80): it is what staff will say.
    if (!modifier.active || (!modifier.available && sel.action !== 'REMOVE')) {
      errors.add('MODIFIER_UNAVAILABLE', `${modifier.name} is not available right now`, {
        path: `${selPath}.modifierId`,
        lineId,
      });
      return;
    }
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
      // A1-02: under MAX_SECTION the whole scope of a split pizza is priced with no recipe,
      // so a swap there would be a full-price add with no "NO <old>" for the kitchen.
      if (scope.sectionRecipes !== undefined && policies.splitPricing === 'MAX_SECTION') {
        const name = old?.name ?? sel.replacesModifierId;
        const holders = scope.sectionRecipes
          .filter((r) => r.included.has(sel.replacesModifierId ?? ''))
          .map((r) => r.portion);
        errors.add(
          'INVALID_ACTION',
          `On a split pizza, swap ${name} for ${modifier.name} on the section that has ${name}, not on the whole pizza`,
          { path: `${selPath}.modifierId`, lineId, suggestions: holders },
        );
        return;
      }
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

    // Checked last, so a selection that is wrong on its own reports that first.
    const earlier = seen.get(modifier.id) ?? [];
    const clash = earlier.find((p) => portionsOverlap(p, sel.portion));
    if (clash !== undefined) {
      errors.add(
        'INVALID_ACTION',
        `${modifier.name} is already on this pizza${clash === 'WHOLE' ? '' : ` (${clash})`}; for more, choose Extra or Double`,
        { path: `${selPath}.modifierId`, lineId },
      );
      return;
    }
    seen.set(modifier.id, [...earlier, sel.portion]);

    const list = selectionsByGroup.get(group.id) ?? [];
    list.push({ modifier: sel, path: selPath });
    selectionsByGroup.set(group.id, list);
  });

  // Conditional groups (`requiresModifierIds`): asked only when the scope has one of the
  // trigger choices. A group that is not asked is not required and refuses picks.
  const scopeGroups = index
    .groupsForItem(item)
    .filter((g) => scope.lineGroupIds === undefined || scope.lineGroupIds.has(g.id));
  const inapplicableGroupIds = inapplicableGroups(scopeGroups, selectionsByGroup, scope.linePicks);
  for (const groupId of inapplicableGroupIds) {
    const group = index.groups.get(groupId);
    // Every action counts, REMOVE included: a group that is not asked takes no answer at all.
    for (const s of selectionsByGroup.get(groupId) ?? []) {
      if (group === undefined) continue;
      const name = index.modifiers.get(s.modifier.modifierId)?.name ?? s.modifier.modifierId;
      const triggers = (group.requiresModifierIds ?? []).map(
        (id) => index.modifiers.get(id)?.name ?? id,
      );
      errors.add(
        'GROUP_NOT_APPLICABLE',
        `${name} goes with ${triggers.join(' or ')} only; choose that first or take ${name} off`,
        {
          path: `${s.path}.modifierId`,
          lineId,
          groupId: group.id,
          suggestions: [...(group.requiresModifierIds ?? [])],
        },
      );
    }
  }

  // Selection rules per group: defaults fill a required group when nothing was chosen.
  for (const group of scopeGroups) {
    if (inapplicableGroupIds.has(group.id)) continue;
    const selections = selectionsByGroup.get(group.id) ?? [];
    const adds = selections.filter((s) => s.modifier.action !== 'REMOVE');
    const removed = new Set(
      selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
    );
    const distinctAdds = new Set(adds.map((s) => s.modifier.modifierId)).size;
    // Q-80: a default sold out today is left off, so it never fills the minimum.
    const outDefaults = group.defaultModifierIds.filter(
      (d) => !removed.has(d) && index.modifiers.get(d)?.available === false,
    );
    const effectiveCount =
      distinctAdds > 0
        ? distinctAdds
        : group.defaultModifierIds.filter((d) => !removed.has(d) && !outDefaults.includes(d))
            .length;
    const enforce = scope.enforceRequired || scope.ownGroupIds?.has(group.id) === true;
    if (enforce && effectiveCount < group.minSelect) {
      const out = distinctAdds > 0 ? [] : outDefaults.map((d) => index.modifiers.get(d)?.name ?? d);
      errors.add(
        'REQUIRED_GROUP_MISSING',
        `${item.name} needs ${group.minSelect === 1 ? 'a' : group.minSelect} ${group.name.toLowerCase()} choice${out.length === 0 ? '' : ` (${out.join(', ')} ${out.length === 1 ? 'is' : 'are'} sold out today)`}`,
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

  return { selectionsByGroup, inapplicableGroupIds };
}

/**
 * The groups of one scope whose `requiresModifierIds` condition is not met (`groupApplies`).
 * What counts as chosen: every explicit pick in the scope, plus the defaults still in force
 * of groups that have no condition themselves (a default side of salad asks the dressing).
 * Defaults of conditional groups do not count, so two conditions can never feed each other.
 */
export function inapplicableGroups(
  groups: readonly MenuModifierGroup[],
  selectionsByGroup: SelectionsByGroup,
  /** A section's line: its picks count too, and a group the line answered has no default. */
  outer?: SelectionsByGroup,
): ReadonlySet<string> {
  if (groups.every((g) => g.requiresModifierIds === undefined)) return new Set();
  const chosen = new Set<string>();
  for (const list of outer?.values() ?? [])
    for (const s of list) if (s.modifier.action !== 'REMOVE') chosen.add(s.modifier.modifierId);
  for (const group of groups) {
    const selections = [
      ...(selectionsByGroup.get(group.id) ?? []),
      ...(outer?.get(group.id) ?? []),
    ];
    const adds = selections.filter((s) => s.modifier.action !== 'REMOVE');
    for (const s of adds) chosen.add(s.modifier.modifierId);
    if (adds.length === 0 && group.requiresModifierIds === undefined) {
      const removed = new Set(
        selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
      );
      for (const d of group.defaultModifierIds) if (!removed.has(d)) chosen.add(d);
    }
  }
  return new Set(groups.filter((g) => !groupApplies(g, chosen)).map((g) => g.id));
}
