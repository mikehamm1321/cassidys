import type {
  MenuCombo,
  MenuCoupon,
  MenuDocument,
  MenuItem,
  MenuModifier,
  MenuModifierGroup,
  MenuVariant,
} from '@cassidys/contracts';

/**
 * Read-only lookup tables over a MenuDocument. Built once per quote; the
 * document itself is already validated by MenuDocumentSchema, so every
 * reference here resolves (a miss is a cart problem, not a menu problem).
 */
export interface MenuIndex {
  readonly menu: MenuDocument;
  readonly items: ReadonlyMap<string, MenuItem>;
  readonly variants: ReadonlyMap<string, ReadonlyMap<string, MenuVariant>>;
  readonly groups: ReadonlyMap<string, MenuModifierGroup>;
  readonly modifiers: ReadonlyMap<string, MenuModifier>;
  readonly categories: ReadonlyMap<string, MenuDocument['categories'][number]>;
  readonly taxCategories: ReadonlyMap<string, MenuDocument['taxCategories'][number]>;
  readonly couponsByCode: ReadonlyMap<string, MenuCoupon>;
  readonly combos: ReadonlyMap<string, MenuCombo>;
  /** modifierId → the group it belongs to, per item (a modifier may sit in several groups). */
  groupsForItem(item: MenuItem): MenuModifierGroup[];
  groupOfModifierForItem(item: MenuItem, modifierId: string): MenuModifierGroup | undefined;
  modifierPrice(modifier: MenuModifier, sizeKey: string): number;
}

export function indexMenu(menu: MenuDocument): MenuIndex {
  const items = new Map(menu.items.map((i) => [i.id, i]));
  const variants = new Map(
    menu.items.map((i) => [i.id, new Map(i.variants.map((v) => [v.id, v]))] as const),
  );
  const groups = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  const modifiers = new Map(menu.modifiers.map((m) => [m.id, m]));
  const categories = new Map(menu.categories.map((c) => [c.id, c]));
  const taxCategories = new Map(menu.taxCategories.map((t) => [t.id, t]));
  const couponsByCode = new Map(menu.coupons.map((c) => [c.code, c]));
  const combos = new Map(menu.combos.map((c) => [c.id, c]));
  const groupsByItem = new Map<string, MenuModifierGroup[]>();

  const groupsForItem = (item: MenuItem): MenuModifierGroup[] => {
    let list = groupsByItem.get(item.id);
    if (list === undefined) {
      list = item.modifierGroupIds
        .map((id) => groups.get(id))
        .filter((g): g is MenuModifierGroup => g !== undefined);
      groupsByItem.set(item.id, list);
    }
    return list;
  };

  return {
    menu,
    items,
    variants,
    groups,
    modifiers,
    categories,
    taxCategories,
    couponsByCode,
    combos,
    groupsForItem,
    groupOfModifierForItem(item, modifierId) {
      return groupsForItem(item).find((g) => g.modifierIds.includes(modifierId));
    },
    modifierPrice(modifier, sizeKey) {
      return modifier.pricesBySize[sizeKey] ?? modifier.defaultPriceCents;
    },
  };
}
