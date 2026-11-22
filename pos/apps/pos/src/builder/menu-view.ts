import type {
  MenuDocument,
  MenuItem,
  MenuModifier,
  MenuModifierGroup,
  MenuVariant,
} from '@cassidys/contracts';

/**
 * Read-only lookups over the published menu for one builder session. Built
 * once per (menu, item); everything the reducer and the screen need to answer
 * "what can this pizza be?" lives here, so neither has to walk the document.
 */
export interface MenuView {
  readonly menu: MenuDocument;
  /** The pizza tapped on the item grid: the whole pizza, or the first section. */
  readonly tappedItemId: string;
  /** The build-your-own pizza: a split line's `itemId`, and what a plain section is. */
  readonly baseItem: MenuItem;
  readonly itemsById: ReadonlyMap<string, MenuItem>;
  readonly groupsById: ReadonlyMap<string, MenuModifierGroup>;
  readonly modifiersById: ReadonlyMap<string, MenuModifier>;
  /** Pizzas with a recipe, in menu order; a section may be any of these that comes in the size. */
  readonly specialties: readonly MenuItem[];
  /** Sizes offered, from the base pizza's variants, in sort order. */
  readonly sizes: readonly { sizeKey: string; name: string }[];
  /** `portionModes` lets a whole-pizza topping sit on one half. */
  readonly halvesAllowed: boolean;
}

export function buildMenuView(menu: MenuDocument, item: MenuItem): MenuView {
  const itemsById = new Map(menu.items.map((i) => [i.id, i]));
  const groupsById = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  const modifiersById = new Map(menu.modifiers.map((m) => [m.id, m]));
  const baseItem = findBaseItem(menu, item);
  const specialties = menu.items.filter(
    (i) => i.kind === 'PIZZA' && i.recipe !== undefined && i.active && i.available,
  );
  const sizes = [...baseItem.variants]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((v) => ({ sizeKey: v.sizeKey, name: v.name }));
  const modes = menu.policies.portionModes;
  return {
    menu,
    tappedItemId: item.id,
    baseItem,
    itemsById,
    groupsById,
    modifiersById,
    specialties,
    sizes,
    halvesAllowed: modes.includes('LEFT') && modes.includes('RIGHT'),
  };
}

/** The pizza without a recipe that shares this item's option groups (Cassidy's: `pizza_cheese`). */
function findBaseItem(menu: MenuDocument, item: MenuItem): MenuItem {
  if (item.recipe === undefined) return item;
  const candidates = menu.items.filter(
    (i) => i.kind === 'PIZZA' && i.recipe === undefined && i.active,
  );
  const sameGroups = candidates.find(
    (c) =>
      c.modifierGroupIds.length === item.modifierGroupIds.length &&
      c.modifierGroupIds.every((g) => item.modifierGroupIds.includes(g)),
  );
  return sameGroups ?? candidates[0] ?? item;
}

export function itemOf(view: MenuView, itemId: string): MenuItem {
  return view.itemsById.get(itemId) ?? view.baseItem;
}

export function variantFor(item: MenuItem, sizeKey: string): MenuVariant | undefined {
  return item.variants.find((v) => v.sizeKey === sizeKey);
}

export function hasSize(item: MenuItem, sizeKey: string): boolean {
  return variantFor(item, sizeKey) !== undefined;
}

/** Q-80: the item comes in this size and it is not sold out today (absent flag = in stock). */
export function sizeInStock(item: MenuItem, sizeKey: string): boolean {
  const variant = variantFor(item, sizeKey);
  return variant !== undefined && variant.available !== false;
}

/** The item comes in this size, but it is sold out today. */
export function sizeSoldOut(item: MenuItem, sizeKey: string): boolean {
  return variantFor(item, sizeKey)?.available === false;
}

/** Included toppings of a pizza (empty for build-your-own). */
export function recipeOf(view: MenuView, itemId: string): ReadonlySet<string> {
  return new Set(itemOf(view, itemId).recipe?.includedModifierIds ?? []);
}

export function groupsFor(view: MenuView, itemId: string): MenuModifierGroup[] {
  return itemOf(view, itemId)
    .modifierGroupIds.map((id) => view.groupsById.get(id))
    .filter((g): g is MenuModifierGroup => g !== undefined)
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** Crust, sauce, cheese…: chosen once for the whole pizza. */
export function wholeGroupsFor(view: MenuView, itemId: string): MenuModifierGroup[] {
  return groupsFor(view, itemId).filter((g) => !g.portionable);
}

/**
 * A pizza's specialty-only groups: on no pizza without a recipe (Pesto Chicken's forced
 * Bacon / No bacon). On a split pizza they are answered on that section and sent in it; the
 * hub enforces them there. The same rule as pricing `specialtyOnly` (change both together),
 * failing safe to none when there is no plain pizza to compare with or a group is on every
 * specialty (a pizza group the plain pizza is missing, not one specialty's own choice).
 */
export function sectionOwnGroupsFor(view: MenuView, itemId: string): MenuModifierGroup[] {
  const pizzas = view.menu.items.filter((i) => i.kind === 'PIZZA');
  const hasRecipe = (i: MenuItem) => (i.recipe?.includedModifierIds.length ?? 0) > 0;
  const plain = pizzas.filter((i) => !hasRecipe(i));
  const specialties = pizzas.filter(hasRecipe);
  if (plain.length === 0 || specialties.length < 2) return [];
  const onPlain = new Set(plain.flatMap((i) => i.modifierGroupIds));
  return groupsFor(view, itemId).filter(
    (g) => !onPlain.has(g.id) && !specialties.every((i) => i.modifierGroupIds.includes(g.id)),
  );
}

/**
 * The item's crust choice, when it has one: a whole-pizza, pick-one group named crust
 * with its default first ("Regular crust", then "Pan crust"). The order screen shows
 * each size once per crust ("Large", "Large Pan"), as SP-1 does (POS_LAYOUT.md).
 */
export function crustChoiceFor(
  view: MenuView,
  itemId: string,
): { group: MenuModifierGroup; crusts: MenuModifier[] } | undefined {
  const group = wholeGroupsFor(view, itemId).find(
    (g) => /crust/i.test(g.name) && g.maxSelect === 1 && g.modifierIds.length >= 2,
  );
  if (group === undefined) return undefined;
  const crusts = group.modifierIds
    .map((id) => view.modifiersById.get(id))
    .filter((m): m is MenuModifier => m?.active === true)
    .sort(
      (a, b) =>
        Number(group.defaultModifierIds.includes(b.id)) -
        Number(group.defaultModifierIds.includes(a.id)),
    );
  return crusts.length >= 2 ? { group, crusts } : undefined;
}

/** "Pan crust" → "Pan": the short word a size tile carries ("Large Pan"). */
export function crustWord(crust: MenuModifier): string {
  return crust.name.replace(/\s*crust\s*/i, '').trim() || crust.name;
}

/** Toppings: may go on a section or part of the pizza. */
export function toppingGroupsFor(view: MenuView, itemId: string): MenuModifierGroup[] {
  return groupsFor(view, itemId).filter((g) => g.portionable);
}

/** Modifiers of a group that are sold right now in this size, in group order. */
export function modifiersIn(
  view: MenuView,
  group: MenuModifierGroup,
  sizeKey: string,
): MenuModifier[] {
  return group.modifierIds
    .map((id) => view.modifiersById.get(id))
    .filter((m): m is MenuModifier => m !== undefined && m.active && offeredInSize(m, sizeKey));
}

export function offeredInSize(modifier: MenuModifier, sizeKey: string): boolean {
  return modifier.sizeKeys === undefined || modifier.sizeKeys.includes(sizeKey);
}

/** Display-only add-on for a size (the engine prices for real). */
export function addOnCents(modifier: MenuModifier, sizeKey: string): number {
  return modifier.pricesBySize[sizeKey] ?? modifier.defaultPriceCents;
}

export function modifierName(view: MenuView, modifierId: string): string {
  return view.modifiersById.get(modifierId)?.name ?? modifierId;
}

export function itemName(view: MenuView, itemId: string): string {
  return view.itemsById.get(itemId)?.name ?? itemId;
}

/** Every modifier id reachable from an item's groups; the engine rejects anything else. */
export function allowedModifierIds(view: MenuView, itemId: string): ReadonlySet<string> {
  return new Set(groupsFor(view, itemId).flatMap((g) => g.modifierIds));
}
