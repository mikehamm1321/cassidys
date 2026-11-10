import { useMemo, useState } from 'react';
import type { CartLine, MenuItem, MenuModifierGroup, MenuVariant } from '@cassidys/contracts';
import { newLineId } from './lineId';
import type { MenuView } from './menuView';

/**
 * The choices for one non-pizza item (size, wings style, sandwich side and cheese, drink
 * flavour), shared by the options sheet and the SP-1 options grid. Defaults start chosen;
 * a group's maximum is kept (one answer swaps, more stop at the limit).
 */
export function useItemOptions(view: MenuView, item: MenuItem) {
  const variants = useMemo(
    () => [...item.variants].sort((a, b) => a.sortOrder - b.sortOrder),
    [item],
  );
  const [variant, setVariant] = useState<MenuVariant>(() => {
    const first = variants[0];
    if (first === undefined) throw new Error(`${item.name} has no sizes`);
    return first;
  });
  const groups = useMemo(() => view.groups(item), [view, item]);
  const [chosen, setChosen] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(groups.map((g) => [g.id, [...g.defaultModifierIds]])),
  );

  const toggle = (group: MenuModifierGroup, modifierId: string) => {
    setChosen((prev) => {
      const current = prev[group.id] ?? [];
      if (current.includes(modifierId)) {
        return { ...prev, [group.id]: current.filter((id) => id !== modifierId) };
      }
      if (group.maxSelect === 1) return { ...prev, [group.id]: [modifierId] };
      if (group.maxSelect !== null && current.length >= group.maxSelect) return prev;
      return { ...prev, [group.id]: [...current, modifierId] };
    });
  };

  /** Forced groups (must pick at least one) still unanswered, in menu order. */
  const missing = groups.filter((g) => (chosen[g.id]?.length ?? 0) < g.minSelect);

  /** The modifiers a group offers in the chosen size, active ones only. */
  const choicesOf = (group: MenuModifierGroup) =>
    group.modifierIds
      .map((id) => view.modifier(id))
      .filter((m): m is NonNullable<typeof m> => m?.active === true)
      .filter((m) => m.sizeKeys === undefined || m.sizeKeys.includes(variant.sizeKey));

  const line = (quantity: number): CartLine => ({
    lineId: newLineId(),
    itemId: item.id,
    variantId: variant.id,
    quantity,
    modifiers: groups.flatMap((g) =>
      (chosen[g.id] ?? [])
        // Defaults the hub applies on its own are not sent, so the ticket stays tidy.
        .filter(
          (id) =>
            !(
              g.defaultModifierIds.includes(id) &&
              (chosen[g.id]?.length ?? 0) === g.defaultModifierIds.length &&
              g.defaultModifierIds.every((d) => chosen[g.id]?.includes(d))
            ),
        )
        .map((modifierId) => ({
          modifierId,
          action: 'ADD' as const,
          portion: 'WHOLE' as const,
          quantity: 1,
        })),
    ),
  });

  return { variants, variant, setVariant, groups, chosen, toggle, missing, choicesOf, line };
}
