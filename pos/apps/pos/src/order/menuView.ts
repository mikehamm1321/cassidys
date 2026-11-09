import type { MenuDocument, MenuItem, MenuModifier, MenuModifierGroup } from '@cassidys/contracts';
import { cents, formatCents } from '@cassidys/domain';

/** Cents → "$12.34" for display (the hub does the arithmetic). */
export const money = (amount: number): string => formatCents(cents(amount));

/** Read-only lookups over the published menu for the order screen. */
export interface MenuView {
  menu: MenuDocument;
  categories: MenuDocument['categories'];
  itemsIn(categoryId: string): MenuItem[];
  item(id: string): MenuItem | undefined;
  groups(item: MenuItem): MenuModifierGroup[];
  modifier(id: string): MenuModifier | undefined;
  /** Add-on price for a size, display only (the hub prices; ADR-0004). */
  modifierPrice(modifier: MenuModifier, sizeKey: string): number;
}

/**
 * `onePizzaGroup`: SP-1 has one Pizza group (POS_LAYOUT.md); categories that sell only
 * pizzas then show as one tab, "Pizza", holding all of their pizzas in menu order.
 */
export function menuView(menu: MenuDocument, options: { onePizzaGroup?: boolean } = {}): MenuView {
  const items = new Map(menu.items.map((i) => [i.id, i]));
  const groups = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  const modifiers = new Map(menu.modifiers.map((m) => [m.id, m]));
  const bySort = <T extends { sortOrder: number; name: string }>(a: T, b: T): number =>
    a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
  const active = menu.categories
    .filter((c) => c.active && menu.items.some((i) => i.active && i.categoryId === c.id))
    .sort(bySort);
  const itemsOf = (categoryId: string) =>
    menu.items.filter((i) => i.active && i.categoryId === categoryId).sort(bySort);
  const pizzaOnly = options.onePizzaGroup
    ? active.filter((c) => itemsOf(c.id).every((i) => i.kind === 'PIZZA'))
    : [];
  const merged = pizzaOnly.length > 1 ? pizzaOnly[0] : undefined;
  const categories =
    merged === undefined
      ? active
      : active
          .filter((c) => c === merged || !pizzaOnly.includes(c))
          .map((c) => (c === merged ? { ...c, name: 'Pizza' } : c));
  return {
    menu,
    categories,
    itemsIn: (categoryId) =>
      categoryId === merged?.id ? pizzaOnly.flatMap((c) => itemsOf(c.id)) : itemsOf(categoryId),
    item: (id) => items.get(id),
    groups: (item) =>
      item.modifierGroupIds
        .map((id) => groups.get(id))
        .filter((g): g is MenuModifierGroup => g !== undefined)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    modifier: (id) => modifiers.get(id),
    modifierPrice: (modifier, sizeKey) =>
      modifier.pricesBySize[sizeKey] ?? modifier.defaultPriceCents,
  };
}

/** "$7.19 – $26.69" across sizes, or the single price. */
export function priceRange(item: MenuItem): string {
  const prices = item.variants.map((v) => v.priceCents);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  return min === max ? money(min) : `${money(min)} – ${money(max)}`;
}
