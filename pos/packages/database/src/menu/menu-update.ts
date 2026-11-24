import {
  FulfillmentTypeSchema,
  type FulfillmentType,
  type ItemSelector,
  type MenuDocument,
  type MenuItem,
  type MenuModifier,
  type MenuModifierGroup,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import {
  assertNoReturningItemIds,
  enqueueMenuChanged,
  MenuDraftConflictError,
  MenuIdReuseError,
  MenuStore,
  menuChecksum,
  validateMenuDocument,
} from './store';

/**
 * Wave 17 (owner, 2026-11-13): bring a running hub's menu up to the poster's toppings and
 * the sandwich sequence without `db:seed` (which replaces the whole draft) and without
 * touching anything else the owner edited in the back office: delivery zones and no-delivery
 * shapes, coupons, hours, prices, names, 86s and aliases all stay as they are.
 *
 * Only these changes are merged, each taken from `target` (the code's Cassidy's menu):
 * - beef, green onion, spinach and black beans leave every group and the menu (kept, and
 *   reported, if a recipe still includes one);
 * - the sandwiches' salad dressing group is added (with any choice it needs that is
 *   missing); the old optional `dressing` group goes once nothing uses it;
 * - the Pizza Sandwich's toppings become the target's list; toppings the owner added to it
 *   stay, after (only the toppings the old code put there and the target dropped go).
 * What it OVERWRITES (`OVERWRITES`, printed by the script): the order of the pizza toppings
 * (toppings the target lacks stay, after); the sort order of the six sandwich groups; and
 * which groups each of the six sandwiches asks and in what order (a target group the owner
 * took off a sandwich is put back; groups the owner added stay, after). Members of the
 * sandwich groups the owner added stay. Running it again changes nothing (idempotent).
 *
 * Wave 18 (owner, 2026-11-14) adds, never overwrites: the five sandwich meat add-ons
 * (`SANDWICH_ADD_ON_IDS`) join the menu and the end of the sandwich extras. One already on
 * the menu by id is the owner's and is left exactly as it is (price, name, and whether it is
 * in the extras: one taken out is not put back, the notes say so).
 *
 * Wave 19 (owner, 2026-11-14): the pizza toppings (and the Pizza Sandwich's) take the owner's
 * order (mushroom and bell pepper on the first page). What a meat sandwich comes with is added,
 * never overwritten: the `sandwich_comes_with` group (lettuce, tomato, mayo, mustard, all
 * defaults the kitchen does not print) with any of its choices that is missing. A choice
 * already on the menu by id, or the group itself, is the owner's and stays as it is; the
 * meat sandwiches then ask the group (the item rule above).
 *
 * Wave 20 (owner, 2026-11-14): the Sides category (Ranch, Chips, Jalapeños, BBQ Sauce,
 * Anchovies) is added, never overwritten: a category or item already there by id is the
 * owner's. A delivery zone whose fee is still the $3.00 placeholder is set to $7.00
 * (`DELIVERY_FEE_CENTS`); any other fee is the owner's, kept and named in the notes. Shapes
 * are left as they are (minimums and the tax on the fee: wave 23).
 *
 * Wave 21 (owner, 2026-11-14, the trifold flyer): the four lunch specials
 * (`LUNCH_SPECIAL_IDS`) are added, never overwritten: a combo the hub already has by id is the
 * owner's, and one whose items the hub no longer has is left out (the notes say which).
 *
 * Wave 22 (owner, 2026-11-22, Q-78): salads and sides are added at the counter, never on a
 * kitchen ticket. Their categories' kitchen station becomes the target's `none` only while it
 * is still the old code's `cold` or blank; any other station is the owner's and stays (the
 * notes say so).
 *
 * Wave 23 (owner, 2026-11-23, Q-27 and Q-06: "Opening hours are 11 am-10 pm Sunday-Thurs,
 * then 11-11 Fri-Sat. Minimum delivery is $25. Fee is taxed."): the opening hours are set
 * only while the hub has none; a zone's minimum order becomes $25.00 only while nobody chose
 * it (the $15.00 placeholder, or the $0.00 a first shape used to start with; any other is
 * kept and named); the delivery fee becomes taxed, which is an overwrite (`OVERWRITES`).
 *
 * Owner, 2026-11-23 (card V-6: "no free ranch with pizza on a delivery"; wings and garlic
 * twists keep theirs): the order types the target gives a free-item grant on are copied onto
 * the hub's same grant (same rule, kind and items) while that grant names none. An overwrite
 * (`OVERWRITES`): given on every order was the code's first rule, and a grant with no list
 * has no other way to say so. A grant that names order types already is the hub's own and
 * stays (named in the notes when it differs); its count is the hub's and stays; a rule or a
 * grant the hub does not have is not added. No price changes with it.
 */

export const OVERWRITES: readonly string[] = [
  'the order of the pizza toppings, the owner’s of 2026-11-14 (toppings the owner added stay, after)',
  'the sort order of the sandwich groups (cheese 1, side 2, salad dressing 3, extras or toppings 4, comes with 5)',
  'which groups each of the six sandwiches asks, and in what order (a group taken off one is put back; groups the owner added stay, after)',
  'the Pizza Sandwich toppings: the poster’s nineteen, then any the owner added',
  'whether the delivery fee is taxed: it is (owner, 2026-11-23), even if it was switched off in the back office',
  'which orders a pizza’s free ranch is given on: not a delivery (owner, 2026-11-23), wherever the hub’s rule names no order types of its own',
];

export const REMOVED_TOPPING_IDS = ['beef', 'green_onion', 'spinach', 'black_beans'] as const;
/** What the code put in the Pizza Sandwich's toppings before wave 17: not owner-added. */
const OLD_CODE_SANDWICH_TOPPINGS = new Set([
  'pepperoni',
  'salami',
  'sausage',
  'linguica',
  'ham',
  'bacon',
  'beef',
  'chicken',
  'chorizo',
  'anchovies',
  'mushroom',
  'bell_pepper',
  'black_olives',
  'tomatoes',
  'white_onion',
  'red_onion',
  'green_onion',
  'jalapeno',
  'artichoke_hearts',
  'pineapple',
  'spinach',
  'zucchini',
  'garlic',
  'black_beans',
  'seasoning',
]);
const OLD_DRESSING_GROUP_ID = 'dressing';
const NEW_GROUP_IDS = ['sandwich_salad_dressing', 'sandwich_comes_with'] as const;
const SORTED_GROUP_IDS = [
  'sandwich_cheese',
  'sandwich_side',
  'sandwich_salad_dressing',
  'sandwich_extras',
  'sandwich_comes_with',
  'pizza_sandwich_cheese',
  'pizza_sandwich_toppings',
] as const;
/**
 * Wave 18 (owner, 2026-11-14): the sandwich meats and pepperoni as add-ons, appended to the
 * sandwich extras. Taken from `target` as they are (free until the owner prices them).
 */
export const SANDWICH_ADD_ON_IDS = [
  'sw_add_pastrami',
  'sw_add_salami',
  'sw_add_ham',
  'sw_add_turkey',
  'sw_add_pepperoni',
] as const;
const EXTRAS_GROUP_ID = 'sandwich_extras';
/** Wave 20 (owner, 2026-11-14): the Sides category; its items come from `target`. */
const SIDES_CATEGORY_ID = 'sides';
/** Wave 20 (owner, 2026-11-14): "only for delivery $7 fee". */
export const DELIVERY_FEE_CENTS = 700;
/** The fee the dev hub's zone was given before the owner named one. */
const PLACEHOLDER_FEE_CENTS = 300;
/** Wave 23 (owner, 2026-11-23, Q-06): "Minimum delivery is $25." */
export const DELIVERY_MINIMUM_CENTS = 2500;
/**
 * Minimums nobody chose: the $15.00 the dev hub's zone was given before the owner named
 * one, and the $0.00 the back office started a first shape with until 2026-11-23.
 */
const PLACEHOLDER_MINIMUMS_CENTS: ReadonlySet<number> = new Set([1500, 0]);
const SANDWICH_ITEM_IDS = [
  'sandwich_pastrami',
  'sandwich_salami',
  'sandwich_ham',
  'sandwich_turkey',
  'sandwich_combo',
  'sandwich_pizza',
] as const;

export interface MenuUpdatePlan {
  document: MenuDocument;
  /** One plain line per change, in the order made; empty when the menu is up to date. */
  changes: string[];
  /** What was left alone and why (a recipe still uses a removed topping). */
  notes: string[];
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const REMOVED = new Set<string>(REMOVED_TOPPING_IDS);

export function planMenuUpdate(current: MenuDocument, target: MenuDocument): MenuUpdatePlan {
  const doc = structuredClone(current);
  const changes: string[] = [];
  const notes: string[] = [];
  const name = (id: string) =>
    doc.modifiers.find((m) => m.id === id)?.name ??
    target.modifiers.find((m) => m.id === id)?.name ??
    id;
  const groupOf = (d: MenuDocument, id: string): MenuModifierGroup | undefined =>
    d.modifierGroups.find((g) => g.id === id);
  const itemOf = (d: MenuDocument, id: string): MenuItem | undefined =>
    d.items.find((i) => i.id === id);
  const groupName = (id: string) => groupOf(doc, id)?.name ?? groupOf(target, id)?.name ?? id;

  // 1. Toppings the shop does not serve.
  const inRecipe = new Map<string, string[]>();
  for (const item of doc.items)
    for (const id of item.recipe?.includedModifierIds ?? [])
      inRecipe.set(id, [...(inRecipe.get(id) ?? []), item.name]);
  for (const id of REMOVED_TOPPING_IDS) {
    if (!doc.modifiers.some((m) => m.id === id)) continue;
    const recipes = inRecipe.get(id);
    if (recipes !== undefined) {
      notes.push(`Kept ${name(id)}: the recipe of ${recipes.join(', ')} includes it.`);
      continue;
    }
    const label = name(id);
    for (const g of doc.modifierGroups) {
      g.modifierIds = g.modifierIds.filter((m) => m !== id);
      g.defaultModifierIds = g.defaultModifierIds.filter((m) => m !== id);
      if (g.requiresModifierIds !== undefined) {
        const left = g.requiresModifierIds.filter((m) => m !== id);
        if (left.length === 0) delete g.requiresModifierIds;
        else g.requiresModifierIds = left;
      }
    }
    doc.modifiers = doc.modifiers.filter((m) => m.id !== id);
    changes.push(`Removed topping ${label}`);
  }
  // A group left with no choices cannot stay (the schema needs one); none should be.
  const emptied = doc.modifierGroups.filter((g) => g.modifierIds.length === 0).map((g) => g.id);
  if (emptied.length > 0) {
    doc.modifierGroups = doc.modifierGroups.filter((g) => !emptied.includes(g.id));
    for (const item of doc.items)
      item.modifierGroupIds = item.modifierGroupIds.filter((g) => !emptied.includes(g));
    changes.push(`Removed empty group(s) ${emptied.join(', ')}`);
  }

  // 2. Choices the new groups need, then the new groups themselves.
  const addModifier = (m: MenuModifier) => {
    if (doc.modifiers.some((x) => x.id === m.id)) return;
    doc.modifiers.push(structuredClone(m));
    changes.push(`Added choice ${m.name}`);
  };
  const priced = (m: MenuModifier) =>
    m.defaultPriceCents > 0 || Object.values(m.pricesBySize).some((c) => c > 0);
  for (const id of NEW_GROUP_IDS) {
    const wanted = groupOf(target, id);
    if (wanted === undefined || groupOf(doc, id) !== undefined) continue;
    for (const m of [...wanted.modifierIds, ...(wanted.requiresModifierIds ?? [])]) {
      const own = doc.modifiers.find((x) => x.id === m);
      // An owner's priced choice that becomes a default would be charged on every line.
      if (own !== undefined && wanted.defaultModifierIds.includes(m) && priced(own))
        notes.push(
          `Kept ${own.name} (${own.id}) as it is on the menu, with its own price: it is one of what a sandwich comes with, so every meat sandwich now charges it unless taken off. Change it in the back office if that is not wanted.`,
        );
      const source = target.modifiers.find((x) => x.id === m);
      if (source !== undefined) addModifier(source);
    }
    // Where the target has it: after the nearest group before it that this menu has too.
    const at = target.modifierGroups.findIndex((g) => g.id === id);
    const after = target.modifierGroups
      .slice(0, at)
      .reverse()
      .map((g) => doc.modifierGroups.findIndex((x) => x.id === g.id))
      .find((i) => i >= 0);
    doc.modifierGroups.splice(after === undefined ? 0 : after + 1, 0, structuredClone(wanted));
    // Every choice a default (what a sandwich comes with): say what that means for the shop.
    const allIncluded =
      wanted.defaultModifierIds.length > 0 && same(wanted.defaultModifierIds, wanted.modifierIds);
    changes.push(
      `Added group ${wanted.name} (${wanted.id}): ${wanted.modifierIds.map(name).join(', ')}` +
        (wanted.requiresModifierIds === undefined
          ? ''
          : `; asked only with ${wanted.requiresModifierIds.map(name).join(' or ')}`) +
        (allIncluded
          ? `; all included${
              wanted.modifierIds.some((m) => {
                const x = doc.modifiers.find((y) => y.id === m);
                return x !== undefined && priced(x);
              })
                ? ''
                : ' at no charge'
            }, a cashier can take one off${wanted.printDefault === false ? ' (the kitchen prints only what was taken off)' : ''}`
          : ''),
    );
  }

  // 3. The pizza toppings in the owner's order; the Pizza Sandwich's the target's list.
  const toppings = groupOf(doc, 'toppings');
  const targetToppings = groupOf(target, 'toppings');
  if (toppings !== undefined && targetToppings !== undefined) {
    const have = new Set(toppings.modifierIds);
    const ordered = [
      ...targetToppings.modifierIds.filter((id) => have.has(id)),
      ...toppings.modifierIds.filter((id) => !targetToppings.modifierIds.includes(id)),
    ];
    if (!same(ordered, toppings.modifierIds)) {
      toppings.modifierIds = ordered;
      changes.push(`Pizza toppings in the owner’s order: ${ordered.map(name).join(', ')}`);
    }
  }
  const sandwichToppings = groupOf(doc, 'pizza_sandwich_toppings');
  const targetSandwich = groupOf(target, 'pizza_sandwich_toppings');
  if (sandwichToppings !== undefined && targetSandwich !== undefined) {
    const known = new Set(doc.modifiers.map((m) => m.id));
    const poster = targetSandwich.modifierIds.filter((id) => known.has(id));
    // What the owner added stays after the poster's; only what the old code put there (and
    // the target dropped) and the four removed toppings go.
    const ownerAdded = sandwichToppings.modifierIds.filter(
      (id) => !poster.includes(id) && !OLD_CODE_SANDWICH_TOPPINGS.has(id) && !REMOVED.has(id),
    );
    const wanted = [...poster, ...ownerAdded];
    if (!same(wanted, sandwichToppings.modifierIds)) {
      const dropped = sandwichToppings.modifierIds.filter((id) => !wanted.includes(id));
      sandwichToppings.modifierIds = wanted;
      sandwichToppings.defaultModifierIds = sandwichToppings.defaultModifierIds.filter((id) =>
        wanted.includes(id),
      );
      changes.push(
        `Pizza Sandwich toppings: the poster's ${String(poster.length)}` +
          (ownerAdded.length === 0 ? '' : `, then ${ownerAdded.map(name).join(', ')} (kept)`) +
          (dropped.length === 0 ? '' : ` (no longer offered: ${dropped.map(name).join(', ')})`),
      );
    }
  }

  // 4. The order the sandwich groups are asked.
  for (const id of SORTED_GROUP_IDS) {
    const g = groupOf(doc, id);
    const t = groupOf(target, id);
    if (g === undefined || t === undefined || g.sortOrder === t.sortOrder) continue;
    changes.push(`${g.name} (${id}) sort order ${String(g.sortOrder)} → ${String(t.sortOrder)}`);
    g.sortOrder = t.sortOrder;
  }
  const groupIds = new Set(doc.modifierGroups.map((g) => g.id));
  for (const id of SANDWICH_ITEM_IDS) {
    const item = itemOf(doc, id);
    const t = itemOf(target, id);
    if (item === undefined || t === undefined) continue;
    // The target's groups in its order; groups the owner added to the item stay, after.
    const next = [
      ...t.modifierGroupIds.filter((g) => groupIds.has(g)),
      ...item.modifierGroupIds.filter(
        (g) => !t.modifierGroupIds.includes(g) && g !== OLD_DRESSING_GROUP_ID,
      ),
    ];
    if (same(next, item.modifierGroupIds)) continue;
    // A group the target has that this sandwich had not (and that existed before this run)
    // was taken off in the back office: it is put back, and the output says so.
    const restored = next.filter(
      (g) => !item.modifierGroupIds.includes(g) && groupOf(current, g) !== undefined,
    );
    changes.push(
      `${item.name} asks ${next.map(groupName).join(', ')} (was ${item.modifierGroupIds.map(groupName).join(', ')})`,
    );
    if (restored.length > 0)
      changes.push(
        `${item.name}: put back ${restored.map(groupName).join(', ')}, which had been taken off it`,
      );
    item.modifierGroupIds = next;
  }

  // 5. The old optional dressing, once no item asks it and the target no longer has it.
  if (
    groupOf(doc, OLD_DRESSING_GROUP_ID) !== undefined &&
    groupOf(target, OLD_DRESSING_GROUP_ID) === undefined &&
    !doc.items.some((i) => i.modifierGroupIds.includes(OLD_DRESSING_GROUP_ID))
  ) {
    doc.modifierGroups = doc.modifierGroups.filter((g) => g.id !== OLD_DRESSING_GROUP_ID);
    changes.push(`Removed the old optional Dressing group (${OLD_DRESSING_GROUP_ID})`);
  } else if (doc.items.some((i) => i.modifierGroupIds.includes(OLD_DRESSING_GROUP_ID))) {
    notes.push(
      `Kept the old Dressing group: ${doc.items
        .filter((i) => i.modifierGroupIds.includes(OLD_DRESSING_GROUP_ID))
        .map((i) => i.name)
        .join(', ')} still ask it.`,
    );
  }

  // 6. Wave 18: the meat add-ons, at the end of the sandwich extras. One already on the menu
  // is the owner's (re-priced, renamed or taken out of the group): it is left exactly as it is.
  const extras = groupOf(doc, EXTRAS_GROUP_ID);
  const wantedAddOns = SANDWICH_ADD_ON_IDS.flatMap((id) => {
    const m = target.modifiers.find((x) => x.id === id);
    return m === undefined ? [] : [m];
  });
  const missingAddOns = wantedAddOns.filter((m) => !doc.modifiers.some((x) => x.id === m.id));
  if (extras === undefined) {
    if (missingAddOns.length > 0)
      notes.push(
        `No sandwich add-ons added: the sandwich extras group (${EXTRAS_GROUP_ID}) is not on this menu.`,
      );
  } else {
    const appended: string[] = [];
    for (const m of wantedAddOns) {
      if (!missingAddOns.includes(m)) {
        if (!extras.modifierIds.includes(m.id))
          notes.push(
            `Left ${name(m.id)} (${m.id}) out of ${extras.name}: it is on the menu but not in that group (taken out in the back office?). Add it there by hand if it should be offered.`,
          );
        continue;
      }
      doc.modifiers.push(structuredClone(m));
      changes.push(`Added sandwich add-on ${m.name} (${m.id}), prints ${m.printLabel ?? m.name}`);
      if (!extras.modifierIds.includes(m.id)) {
        extras.modifierIds.push(m.id);
        appended.push(m.name);
      }
    }
    if (appended.length > 0)
      changes.push(`${extras.name} (${EXTRAS_GROUP_ID}): added ${appended.join(', ')} at the end`);
  }

  // 7. Wave 20: the Sides category and its items, appended. A category or item already on the
  // menu by id is the owner's and is left exactly as it is.
  const wantedSides = target.items.filter((i) => i.categoryId === SIDES_CATEGORY_ID);
  const missingSides = wantedSides.filter((i) => itemOf(doc, i.id) === undefined);
  const sidesCategory = target.categories.find((c) => c.id === SIDES_CATEGORY_ID);
  if (
    missingSides.length > 0 &&
    sidesCategory !== undefined &&
    !doc.categories.some((c) => c.id === SIDES_CATEGORY_ID)
  ) {
    doc.categories.push(structuredClone(sidesCategory));
    changes.push(`Added category ${sidesCategory.name} (${sidesCategory.id})`);
  }
  for (const item of missingSides) {
    doc.items.push(structuredClone(item));
    const cents = item.variants[0]?.priceCents ?? 0;
    changes.push(`Added side item ${item.name} (${item.id}), ${dollars(cents)}`);
  }

  // 8. Wave 20: the delivery fee is $7.00 in every zone. Shapes and which zones are on are
  // the owner's and stay. Only the old 300 placeholder is replaced; any other fee is the
  // owner's, kept and named in the notes.
  const feeChanged = doc.delivery.zones.filter((z) => z.feeCents === PLACEHOLDER_FEE_CENTS);
  for (const zone of doc.delivery.zones)
    if (zone.feeCents !== PLACEHOLDER_FEE_CENTS && zone.feeCents !== DELIVERY_FEE_CENTS)
      notes.push(
        `Delivery zone ${zone.name} (${zone.id}): kept its fee ${dollars(zone.feeCents)} (not the $3.00 placeholder).`,
      );
  for (const zone of feeChanged) {
    changes.push(
      `Delivery zone ${zone.name} (${zone.id}): fee ${dollars(zone.feeCents)} → ${dollars(DELIVERY_FEE_CENTS)}`,
    );
    zone.feeCents = DELIVERY_FEE_CENTS;
  }

  // 8b. Wave 23 (owner, 2026-11-23, Q-06): "Minimum delivery is $25." As with the fee, only
  // a minimum nobody chose is replaced (the old 1500 placeholder, and a shape left at the
  // back office's old starting 0); any other was typed in the back office, is kept, and is
  // named so whoever runs this can ask.
  for (const zone of doc.delivery.zones) {
    if (PLACEHOLDER_MINIMUMS_CENTS.has(zone.minimumSubtotalCents)) {
      changes.push(
        `Delivery zone ${zone.name} (${zone.id}): minimum order ${dollars(zone.minimumSubtotalCents)} → ${dollars(DELIVERY_MINIMUM_CENTS)}`,
      );
      zone.minimumSubtotalCents = DELIVERY_MINIMUM_CENTS;
    } else if (zone.minimumSubtotalCents !== DELIVERY_MINIMUM_CENTS) {
      notes.push(
        `Delivery zone ${zone.name} (${zone.id}): kept its minimum order ${dollars(zone.minimumSubtotalCents)} (typed in the back office; the owner’s is ${dollars(DELIVERY_MINIMUM_CENTS)}).`,
      );
    }
  }

  // 8c. Wave 23 (owner, 2026-11-23, Q-06): "Fee is taxed." An overwrite (`OVERWRITES`): not
  // taxed was the placeholder, and a switch has no third value to tell his own choice by.
  if (target.delivery.feeTaxable && !doc.delivery.feeTaxable) {
    doc.delivery.feeTaxable = true;
    changes.push(
      'Delivery fee: not taxed → taxed (owner, 2026-11-23); every delivery total changes',
    );
  }

  // 9. Wave 20: last-order times (owner, 2026-11-14). Set only while the hub has none at all;
  // times the owner already has, for any day, are his and stay.
  if (Object.keys(doc.lastOrder).length === 0 && Object.keys(target.lastOrder).length > 0) {
    doc.lastOrder = structuredClone(target.lastOrder);
    changes.push(
      `Last-order times: ${Object.entries(doc.lastOrder)
        .map(([day, t]) => `${day} ${t.allOrders}${t.delivery ? ` (delivery ${t.delivery})` : ''}`)
        .join(', ')}`,
    );
  }

  // 8d. Wave 24 (owner, 2026-11-23, Q-69: "for now use a 2 mile radius we will adjust later"):
  // the 2-mile circle, only on a hub with no delivery area at all. Any area the hub has
  // (switched off included) was made in the back office and is left as it is.
  if (doc.delivery.zones.length === 0)
    for (const zone of target.delivery.zones) {
      doc.delivery.zones.push(structuredClone(zone));
      changes.push(
        `Delivery area added: ${zone.name} (${zone.id}), fee ${dollars(zone.feeCents)}, minimum order ${dollars(zone.minimumSubtotalCents)}`,
      );
    }

  // 9b. Wave 23 (owner, 2026-11-23, Q-27): the opening hours. Set only while the hub has none
  // at all; hours already there, for any day, were typed in the back office and stay (named
  // in the notes when they are not his).
  // Always Sunday to Saturday: a stored menu comes back with its days in another order.
  const hoursText = (hours: MenuDocument['hours']): string =>
    (['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const)
      .flatMap((day) => {
        const ranges = hours[day];
        if (ranges === undefined) return [];
        return [
          `${day} ${ranges.length === 0 ? 'closed' : ranges.map((r) => `${r.open}–${r.close}`).join(' and ')}`,
        ];
      })
      .join(', ');
  if (Object.keys(target.hours).length > 0) {
    if (Object.keys(doc.hours).length === 0) {
      doc.hours = structuredClone(target.hours);
      changes.push(
        `Opening hours: ${hoursText(doc.hours)} (the website and the phone agent are refused outside them; the counter never is)`,
      );
    } else if (hoursText(doc.hours) !== hoursText(target.hours)) {
      notes.push(
        `Opening hours: kept the hub’s own (${hoursText(doc.hours)}), not the owner’s of 2026-11-23.`,
      );
    }
  }

  // 10. Wave 20: "coupons do not get stacked ... it only applies once per pizza" (owner,
  // 2026-11-14). The rule fields only (one discount per order, a $ off comes off one pizza,
  // staff-only channels) are copied onto a coupon the hub already has by id. Its code,
  // amount, percent, dates and whether it is active are the owner's and stay. A coupon the
  // hub does not have is not added.
  for (const wanted of target.coupons) {
    const coupon = doc.coupons.find((c) => c.id === wanted.id);
    if (coupon === undefined) continue;
    const before = canonical(coupon);
    if (wanted.exclusive !== undefined) coupon.exclusive = wanted.exclusive;
    if (wanted.amountOff !== undefined && coupon.type === 'FIXED')
      coupon.amountOff = wanted.amountOff;
    if (wanted.channels !== undefined) coupon.channels = [...wanted.channels];
    if (canonical(coupon) !== before)
      changes.push(
        `Coupon ${coupon.code} (${coupon.id}): one discount per order${coupon.amountOff === 'ONE_UNIT' ? ', off one pizza once' : ''}${wanted.channels !== undefined ? `, ${wanted.channels.join(' and ')} only` : ''}`,
      );
  }

  // 11. Wave 21: the lunch specials (owner, 2026-11-14, the trifold flyer), appended. A combo
  // the hub already has by id is the owner's and stays exactly as it is (price, name, window,
  // whether it is on). One whose items the hub no longer has is not added; the notes say why.
  let addedSpecial = false;
  for (const wanted of target.combos.filter((c) => LUNCH_SPECIAL_IDS.includes(c.id))) {
    const existing = doc.combos.find((c) => c.id === wanted.id);
    if (existing !== undefined) {
      // The salad's name only (owner, 2026-11-14: "the small one"): a slot still carrying the
      // first default takes the new one; a name the owner typed himself stays.
      for (const slot of existing.slots) {
        const now = wanted.slots.find((s) => s.id === slot.id);
        if (slot.lineName !== FIRST_SALAD_NAME || now?.lineName === undefined) continue;
        slot.lineName = now.lineName;
        if (slot.name === FIRST_SALAD_NAME) slot.name = now.name;
        changes.push(`${existing.name} (${existing.id}): the salad reads "${now.lineName}"`);
      }
      continue;
    }
    const missing = [
      ...wanted.slots
        .flatMap((s) => s.eligibleItemIds)
        .filter((id) => itemOf(doc, id) === undefined),
      ...wanted.slots
        .flatMap((s) => s.eligibleCategoryIds)
        .filter((id) => !doc.categories.some((c) => c.id === id)),
    ];
    // A slot limited to sizes (the Personal pizza) needs each of its items in one of them.
    const sizeless = wanted.slots.flatMap((slot) =>
      slot.sizeKeys === undefined
        ? []
        : slot.eligibleItemIds.flatMap((id) => {
            const item = itemOf(doc, id);
            return item === undefined ||
              item.variants.some((v) => slot.sizeKeys?.includes(v.sizeKey) === true)
              ? []
              : [`${id} in size ${slot.sizeKeys?.join(' or ') ?? ''}`];
          }),
    );
    if (missing.length > 0 || sizeless.length > 0) {
      notes.push(
        `Did not add ${wanted.name} (${wanted.id}): this menu has no ${[...new Set([...missing, ...sizeless])].join(', ')}.`,
      );
      continue;
    }
    doc.combos.push(structuredClone(wanted));
    changes.push(`Added lunch special ${wanted.name} (${wanted.id}), ${comboWords(wanted)}`);
    addedSpecial = true;
  }
  if (addedSpecial)
    notes.push(
      'A lunch special deleted in the back office is added again by a later run of this update: to stop offering one, switch it off (Active) instead of deleting it.',
    );

  // 12. Wave 22: salads and sides leave the kitchen tickets (Q-78). Only the old code's value
  // (`cold`) or none at all is replaced; a station the owner typed stays.
  for (const id of FRONT_OF_HOUSE_CATEGORY_IDS) {
    const category = doc.categories.find((c) => c.id === id);
    const wanted = target.categories.find((c) => c.id === id)?.kitchenStation;
    if (category === undefined || wanted === undefined || category.kitchenStation === wanted)
      continue;
    const was = category.kitchenStation?.trim() ?? '';
    if (was === '' || was === OLD_COLD_STATION) {
      category.kitchenStation = wanted;
      changes.push(
        `${category.name} (${id}): added at the counter, no longer printed in the kitchen (kitchen station ${was === '' ? 'blank' : was} → ${wanted})`,
      );
    } else
      notes.push(
        `Kept ${category.name} (${id}) at kitchen station ${was} (set in the back office): they still print there. Set its kitchen station to ${wanted} to add them at the counter.`,
      );
  }

  // 13. Owner, 2026-11-23: "no free ranch with pizza on a delivery" (wings and garlic twists
  // keep theirs). Data, not code: the order types the target's grant is given on go onto the
  // hub's same grant while it names none. See the header for what is kept.
  const selectorNames = (selector: ItemSelector): string => {
    const names = [
      ...selector.categoryIds.map(
        (id) =>
          doc.categories.find((c) => c.id === id)?.name ??
          target.categories.find((c) => c.id === id)?.name ??
          id,
      ),
      ...selector.itemIds.map((id) => itemOf(doc, id)?.name ?? itemOf(target, id)?.name ?? id),
    ];
    const sizes = selector.sizeKeys.length === 0 ? '' : ` (${selector.sizeKeys.join(', ')})`;
    return `${names.length === 0 ? 'any item' : names.join(' or ')}${sizes}`;
  };
  for (const wanted of target.complimentary) {
    const rule = doc.complimentary.find((r) => r.id === wanted.id);
    if (rule === undefined) continue;
    for (const grant of wanted.grants) {
      const types = grant.fulfillmentTypes;
      if (types === undefined) continue;
      const what = selectorNames(grant.selector);
      const excluded = FulfillmentTypeSchema.options.filter((t) => !types.includes(t));
      const own = rule.grants.find(
        (g) => g.kind === grant.kind && selectorKey(g.selector) === selectorKey(grant.selector),
      );
      if (own === undefined) {
        notes.push(
          `Left free ${rule.label} as it is: this menu’s rule gives none with ${what}, so there is nothing to take off ${orderTypeWords(excluded)} orders.`,
        );
        continue;
      }
      if (own.fulfillmentTypes !== undefined) {
        if (!sameTypes(own.fulfillmentTypes, types))
          notes.push(
            `Kept free ${rule.label} that comes with ${what} on ${orderTypeWords(own.fulfillmentTypes)} orders only (set on this hub), not the owner’s ${orderTypeWords(types)} of 2026-11-23.`,
          );
        continue;
      }
      own.fulfillmentTypes = [...types];
      changes.push(
        `Free ${rule.label} that comes with ${what}: ` +
          (excluded.length === 0
            ? `given on ${orderTypeWords(types)} orders`
            : `no longer given on ${orderTypeWords(excluded)} orders, only on ${orderTypeWords(types)} orders`) +
          ` (owner, 2026-11-23). What else earns free ${rule.label} is unchanged, and no price changes`,
      );
    }
  }

  return { document: validateMenuDocument(doc), changes, notes };
}

const ORDER_TYPE_WORDS: Readonly<Record<FulfillmentType, string>> = {
  PICKUP: 'pickup',
  DELIVERY: 'delivery',
  DINE_IN: 'dine-in',
  CATERING: 'catering',
};
/** "pickup, dine-in and catering". */
function orderTypeWords(types: readonly FulfillmentType[]): string {
  const words = types.map((t) => ORDER_TYPE_WORDS[t]);
  return words.length <= 1
    ? (words[0] ?? 'no')
    : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1] ?? ''}`;
}
/** The same order types, in any order. */
const sameTypes = (a: readonly FulfillmentType[], b: readonly FulfillmentType[]): boolean =>
  same([...new Set(a)].sort(), [...new Set(b)].sort());
/** A selector as one comparable value: what it picks, whatever order it lists it in. */
const selectorKey = (selector: ItemSelector): string =>
  JSON.stringify([
    [...selector.itemIds].sort(),
    [...selector.categoryIds].sort(),
    [...selector.sizeKeys].sort(),
  ]);

/** Wave 22: the categories the owner adds at the counter, and the old code's station for them. */
export const FRONT_OF_HOUSE_CATEGORY_IDS: readonly string[] = ['salads', SIDES_CATEGORY_ID];
const OLD_COLD_STATION = 'cold';

/** What the special's salad was first called, before the owner said it is the small one. */
const FIRST_SALAD_NAME = 'Single serving salad';
/** Wave 21: the four lunch specials' ids; taken from `target` as they are. */
export const LUNCH_SPECIAL_IDS: readonly string[] = [
  'lunch_pizza_soda',
  'lunch_sandwich_soda',
  'lunch_pizza_salad_soda',
  'lunch_sandwich_salad_soda',
];

const CHANNEL_WORDS: Readonly<Record<string, string>> = {
  COUNTER: 'counter',
  PHONE: 'phone',
  WEB: 'website',
  AI_PHONE: 'phone agent',
  MARKETPLACE: 'marketplace',
};
const DAY_WORDS: Readonly<Record<string, string>> = {
  MON: 'Mon',
  TUE: 'Tue',
  WED: 'Wed',
  THU: 'Thu',
  FRI: 'Fri',
  SAT: 'Sat',
  SUN: 'Sun',
};

/** "$8.99, Mon to Fri 11:00 until 16:00, counter and phone". */
function comboWords(combo: MenuDocument['combos'][number]): string {
  const days = combo.days ?? [];
  const weekdays = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
  const dayText =
    days.length === 0
      ? 'every day'
      : same(days, weekdays)
        ? 'Mon to Fri'
        : days.map((d) => DAY_WORDS[d] ?? d).join(', ');
  const time =
    combo.startTime !== undefined || combo.endTime !== undefined
      ? ` ${combo.startTime ?? 'opening'} until ${combo.endTime ?? 'closing'}`
      : '';
  const channels =
    combo.channels === undefined
      ? 'every channel'
      : combo.channels.map((c) => CHANNEL_WORDS[c] ?? c).join(' and ');
  return `${dollars(combo.priceCents)}, ${dayText}${time}, ${channels}`;
}

const canonical = (value: unknown): string => JSON.stringify(value);

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export interface MenuUpdateResult extends MenuUpdatePlan {
  /** Where the merge started: the draft, or the latest published menu when there is none. */
  base: 'draft' | 'published';
  /** The draft held back-office edits not yet published (publishing would publish them too). */
  unpublishedEdits: boolean;
  applied: boolean;
  draftRevision?: number;
  publishedVersion?: number;
  /** Why nothing (more) was done, in plain words; the script exits non-zero. */
  refused?: string;
}

export interface MenuUpdateDeps {
  db: Db;
  clock: Clock;
  idGen: IdGen;
}

/**
 * Plan the update against the location's draft (or, with no draft, its latest published
 * menu); with `apply`, save it as the draft (optimistic revision check, so a back-office save
 * in between is never overwritten); with `publish` as well, publish exactly the revision it
 * saved. A draft holding unpublished back-office edits is not published unless
 * `publishWithPendingEdits` says so.
 */
export async function runMenuUpdate(
  deps: MenuUpdateDeps,
  locationId: string,
  target: MenuDocument,
  options: { apply: boolean; publish: boolean; publishWithPendingEdits?: boolean; notes?: string },
): Promise<MenuUpdateResult> {
  const store = new MenuStore(deps.db, deps.clock, deps.idGen);
  const draft = await store.getDraft(locationId);
  const latest = await store.getLatestPublished(locationId);
  const current = draft?.document ?? latest?.document;
  if (current === undefined)
    throw new Error(`No menu for location ${locationId}: nothing to update (run db:seed first).`);
  const plan = planMenuUpdate(current, { ...target, locationId: current.locationId });
  const base = draft === undefined ? 'published' : 'draft';
  // Publishing publishes the whole draft: say so when it held edits nobody has published.
  const unpublishedEdits = draft !== undefined && menuChecksum(draft.document) !== latest?.checksum;
  const result = { ...plan, base, unpublishedEdits } as const;
  // Nothing to merge: nothing is saved or published (an owner's pending draft is theirs).
  if (!options.apply || plan.changes.length === 0) return { ...result, applied: false };
  if (options.publish && unpublishedEdits && options.publishWithPendingEdits !== true)
    return {
      ...result,
      applied: false,
      refused:
        'The draft holds back-office edits that are not published yet, and --publish would publish them too. Nothing was saved. Publish or discard them in the back office first, run with --apply alone and publish from the Changes tab, or pass --publish-with-pending-edits.',
    };
  const saved = await store.saveDraft(locationId, plan.document, {
    expectedRevision: draft?.revision ?? 0,
    updatedBy: null,
  });
  if (!options.publish) return { ...result, applied: true, draftRevision: saved.revision };
  try {
    const version = await publishRevision(deps, locationId, saved.revision, {
      notes:
        options.notes ??
        'Poster toppings in the owner’s order, the sandwich sequence, the sandwich meat add-ons, what a sandwich comes with, the Sides, the $7.00 delivery fee, the lunch specials, salads and sides added at the counter, and the opening hours, the $25.00 delivery minimum and the taxed delivery fee (menu update, waves 17 to 23), and no free ranch with a pizza on a delivery (owner, 2026-11-23)',
    });
    return {
      ...result,
      applied: true,
      draftRevision: saved.revision,
      publishedVersion: version,
    };
  } catch (error) {
    // The update brings back an item the owner removed: saved, not published, owner decides.
    if (error instanceof MenuIdReuseError)
      return {
        ...result,
        applied: true,
        draftRevision: saved.revision,
        refused: `${error.message} The update is saved as a draft but nothing was published. Check the Changes tab.`,
      };
    if (!(error instanceof MenuDraftConflictError)) throw error;
    return {
      ...result,
      applied: true,
      draftRevision: saved.revision,
      refused: `The draft changed after this update saved revision ${String(saved.revision)} (someone saved in the back office), so nothing was published. Check the Changes tab and publish from there.`,
    };
  }
}

/**
 * MenuStore.publish, but only while the draft is still at `expectedRevision` (checked under
 * the same row lock that publishing takes). Kept beside the update because MenuStore.publish
 * has no revision check; the two must stay alike (see store.ts).
 */
export async function publishRevision(
  deps: MenuUpdateDeps,
  locationId: string,
  expectedRevision: number,
  options: { notes: string },
): Promise<number> {
  return deps.db.transaction().execute(async (trx) => {
    const draft = await trx
      .selectFrom('menu_drafts')
      .select(['document', 'revision'])
      .where('location_id', '=', locationId)
      .forUpdate()
      .executeTakeFirst();
    if (draft === undefined) throw new MenuDraftConflictError(expectedRevision, 0);
    if (draft.revision !== expectedRevision)
      throw new MenuDraftConflictError(expectedRevision, draft.revision);
    const document = validateMenuDocument(draft.document);
    await assertNoReturningItemIds(trx, locationId, document);
    const latest = await trx
      .selectFrom('menu_versions')
      .select(({ fn }) => fn.max<number | null>('version').as('v'))
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    const version = (latest?.v ?? 0) + 1;
    const id = deps.idGen.next();
    await trx
      .insertInto('menu_versions')
      .values({
        id,
        location_id: locationId,
        version,
        document: JSON.stringify(document),
        checksum: menuChecksum(document),
        published_at: deps.clock.now(),
        published_by: null,
        notes: options.notes,
      })
      .execute();
    await enqueueMenuChanged(trx, deps.idGen, locationId, { menuVersionId: id, version });
    return version;
  });
}
