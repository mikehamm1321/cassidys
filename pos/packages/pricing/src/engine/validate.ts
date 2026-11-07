import type { Cart, CartLine, CartModifier, MenuItem, PricingContext } from '@cassidys/contracts';
import { similarNames, type ErrorCollector } from './errors';
import type { MenuIndex } from './menu-index';

/** A cart line that passed validation, with its resolved menu records. */
export interface ResolvedLine {
  lineId: string;
  index: number;
  line: CartLine;
  item: MenuItem;
  variant: MenuItem['variants'][number];
  /** Explicit modifier selections grouped by the group they belong to. */
  selectionsByGroup: Map<string, { modifier: CartModifier; path: string }[]>;
}

export function tierRank(tier: 'A' | 'B' | 'C'): number {
  return tier === 'A' ? 1 : tier === 'B' ? 2 : 3;
}

export function lineIdOf(line: CartLine, index: number): string {
  return line.lineId ?? `line-${index + 1}`;
}

/**
 * Stage 1 of BLUEPRINT §9.2: structure, availability, channel, selection
 * rules. Collects every error instead of stopping at the first so a terminal
 * (or the AI agent) can report all of them in one round.
 *
 * Portions other than WHOLE, actions other than ADD/REMOVE, half-and-half
 * and combos are validated structurally here and priced by later stages
 * (M2-T04…T08). Until those land they are rejected with a clear message.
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
    const item = index.items.get(line.itemId);
    if (item === undefined) {
      errors.add('ITEM_UNKNOWN', `"${line.itemId}" is not on the menu`, {
        path: `${path}.itemId`,
        lineId,
        suggestions: similarNames(line.itemId, index.items.keys()),
      });
      return;
    }
    if (!item.active || !item.available) {
      errors.add('ITEM_UNAVAILABLE', `${item.name} is not available right now`, {
        path: `${path}.itemId`,
        lineId,
      });
      return;
    }
    if (item.channels !== undefined && !item.channels.includes(ctx.channel)) {
      errors.add('ITEM_NOT_ON_CHANNEL', `${item.name} cannot be ordered via ${ctx.channel}`, {
        path: `${path}.itemId`,
        lineId,
      });
      return;
    }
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

    if (line.halves !== undefined) {
      errors.add('HALF_AND_HALF_INVALID', 'Half-and-half pizzas are not priced yet (M2-T07)', {
        path: `${path}.halves`,
        lineId,
      });
      return;
    }
    if (line.combo !== undefined) {
      errors.add('COMBO_INVALID', 'Combos are not priced yet (M2-T08)', {
        path: `${path}.combo`,
        lineId,
      });
      return;
    }

    const selectionsByGroup = new Map<string, { modifier: CartModifier; path: string }[]>();
    const errorsBefore = errors.errors.length;
    line.modifiers.forEach((sel, j) => {
      const selPath = `${path}.modifiers.${j}`;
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
      if (!modifier.active || !modifier.available) {
        errors.add('MODIFIER_UNAVAILABLE', `${modifier.name} is not available right now`, {
          path: `${selPath}.modifierId`,
          lineId,
        });
        return;
      }
      if (sel.portion !== 'WHOLE') {
        const policies = index.menu.policies;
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
      const included = new Set(item.recipe?.includedModifierIds ?? []);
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
          index.menu.policies.substitutionHigherTier === 'NOT_ALLOWED'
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
    if (errors.errors.length > errorsBefore) return;

    // Selection rules per group: defaults fill a required group when nothing was chosen.
    for (const group of index.groupsForItem(item)) {
      const selections = selectionsByGroup.get(group.id) ?? [];
      // Anything but REMOVE puts the topping on the item, so it counts as a selection.
      const adds = selections.filter((s) => s.modifier.action !== 'REMOVE');
      const removed = new Set(
        selections.filter((s) => s.modifier.action === 'REMOVE').map((s) => s.modifier.modifierId),
      );
      const distinctAdds = new Set(adds.map((s) => s.modifier.modifierId)).size;
      const effectiveCount =
        distinctAdds > 0
          ? distinctAdds
          : group.defaultModifierIds.filter((d) => !removed.has(d)).length;
      if (effectiveCount < group.minSelect) {
        errors.add(
          'REQUIRED_GROUP_MISSING',
          `${item.name} needs ${group.minSelect === 1 ? 'a' : group.minSelect} ${group.name.toLowerCase()} choice`,
          { path, lineId, suggestions: group.modifierIds },
        );
      }
      if (group.maxSelect !== null && distinctAdds > group.maxSelect) {
        errors.add(
          'MAX_SELECTIONS_EXCEEDED',
          `${group.name} allows at most ${group.maxSelect} for ${item.name}`,
          { path, lineId },
        );
      }
    }
    if (errors.errors.length > errorsBefore) return;

    resolved.push({ lineId, index: i, line, item, variant, selectionsByGroup });
  });

  return resolved;
}
