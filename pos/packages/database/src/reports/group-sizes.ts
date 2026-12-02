import { PAN_CRUST_MODIFIER_ID, type MenuDocument, type PriceComponent } from '@cassidys/contracts';

/**
 * RPT-S1 (owner, 2026-12-01): how a line is listed inside its menu group, the one rule the
 * menu group sizes, the topping and choice breakdowns and their CSV files share
 * (`SummaryGroupSize` in the contracts says what the rows mean):
 * - a pizza by its size, the order line's size id, so every Large pizza is one row, with
 *   "Pan" after it when the line has the pan crust ("Large Pan", as SelbySoft's sizes);
 * - anything else by its item, with the size in brackets when the item comes in more than
 *   one size in that menu ("Garlic Twists (Large)"), else just its name ("Bread Sticks").
 * An item missing from the menu the order was priced on is listed by the line's own name.
 */
export interface GroupSize {
  key: string;
  name: string;
}

type MenuItems = Pick<MenuDocument, 'items'>['items'];
type MenuCategories = Pick<MenuDocument, 'categories'>['categories'];

export function groupSizeOf(
  items: MenuItems,
  line: { itemId: string; itemName: string; variantId: string; variantName: string },
  pan: boolean,
): GroupSize {
  const item = items.find((i) => i.id === line.itemId);
  if (item?.kind === 'PIZZA') {
    // The shared size key (a size id is unique only within its item), so every Large pizza
    // is one row whatever its own id; the line's size id when the menu no longer has it.
    const size = item.variants.find((v) => v.id === line.variantId)?.sizeKey ?? line.variantId;
    return pan
      ? { key: `size:${size}:pan`, name: `${line.variantName} Pan` }
      : { key: `size:${size}`, name: line.variantName };
  }
  const name = item?.name ?? line.itemName;
  return (item?.variants.length ?? 1) > 1
    ? { key: `item:${line.itemId}:${line.variantId}`, name: `${name} (${line.variantName})` }
    : { key: `item:${line.itemId}`, name };
}

/** The line has the pan crust (not taken off): the recipe portions' own test. */
export function hasPanCrust(
  components: readonly Pick<PriceComponent, 'modifierId' | 'action'>[],
): boolean {
  return components.some((c) => c.modifierId === PAN_CRUST_MODIFIER_ID && c.action !== 'REMOVE');
}

/** The line's menu group, as the summary finds it: "Other" for an item missing from the menu. */
export function groupOf(
  menu: { items: MenuItems; categories: MenuCategories },
  itemId: string,
): { categoryId: string | null; name: string } {
  const item = menu.items.find((i) => i.id === itemId);
  const category =
    item === undefined ? undefined : menu.categories.find((c) => c.id === item.categoryId);
  return category === undefined
    ? { categoryId: null, name: 'Other' }
    : { categoryId: category.id, name: category.name };
}

/**
 * Times and money by menu group, then by size inside it, with the newest menu's names (a
 * renamed group or size shows its current name). Used by the topping and choice tallies.
 */
export class GroupSizeBreakdown {
  private readonly groups = new Map<
    string,
    {
      categoryId: string | null;
      name: string;
      version: number;
      times: number;
      charged: number;
      sizes: Map<string, { name: string; version: number; times: number; charged: number }>;
    }
  >();

  add(
    group: { categoryId: string | null; name: string },
    size: GroupSize,
    version: number,
    times: number,
    charged: number,
  ): void {
    if (times === 0 && charged === 0) return;
    const gKey = group.categoryId ?? '';
    let g = this.groups.get(gKey);
    if (g === undefined) {
      g = { ...group, version, times: 0, charged: 0, sizes: new Map() };
      this.groups.set(gKey, g);
    } else if (version > g.version) {
      g.name = group.name;
      g.version = version;
    }
    g.times += times;
    g.charged += charged;
    let s = g.sizes.get(size.key);
    if (s === undefined) {
      s = { name: size.name, version, times: 0, charged: 0 };
      g.sizes.set(size.key, s);
    } else if (version > s.version) {
      s.name = size.name;
      s.version = version;
    }
    s.times += times;
    s.charged += charged;
  }

  /** Most times first, then most charged, then by name. */
  rows(): {
    categoryId: string | null;
    name: string;
    timesTwelfths: number;
    chargedCents: number;
    sizes: { key: string; name: string; timesTwelfths: number; chargedCents: number }[];
  }[] {
    const order = (
      a: { timesTwelfths: number; chargedCents: number; name: string },
      b: { timesTwelfths: number; chargedCents: number; name: string },
    ) =>
      b.timesTwelfths - a.timesTwelfths ||
      b.chargedCents - a.chargedCents ||
      a.name.localeCompare(b.name);
    return [...this.groups.values()]
      .map((g) => ({
        categoryId: g.categoryId,
        name: g.name,
        timesTwelfths: g.times,
        chargedCents: g.charged,
        sizes: [...g.sizes.entries()]
          .map(([key, s]) => ({
            key,
            name: s.name,
            timesTwelfths: s.times,
            chargedCents: s.charged,
          }))
          .sort(order),
      }))
      .sort(order);
  }
}
