import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { matchDeliveryZones, systemIdGen } from '@cassidys/domain';
import {
  cassidysMenu,
  ensureTestDatabase,
  fakeClock,
  SequenceIdGen,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  DELIVERY_FEE_CENTS,
  DELIVERY_MINIMUM_CENTS,
  OVERWRITES,
  planMenuUpdate,
  publishRevision,
  runMenuUpdate,
  SANDWICH_ADD_ON_IDS,
} from '../src/menu/menu-update';
import { MenuDraftConflictError, MenuIdReuseError, MenuStore } from '../src/menu/store';

/**
 * Wave 17: a running hub's menu gets the poster's toppings and the sandwich sequence
 * without db:seed, keeping the owner's back-office edits.
 */

/** The Cassidy's menu as it was before wave 17 (the shape a running hub still has). */
function before(locationId = 'loc_cassidys'): MenuDocument {
  const m = structuredClone(wave18(cassidysMenu(locationId)));
  const topping = (id: string, name: string) => ({
    ...structuredClone(m.modifiers.find((x) => x.id === 'pepperoni')!),
    id,
    name,
  });
  m.modifiers.push(
    topping('beef', 'Beef'),
    topping('green_onion', 'Green Onion'),
    topping('spinach', 'Spinach'),
    topping('black_beans', 'Black Beans'),
  );
  const g = (id: string) => m.modifierGroups.find((x) => x.id === id)!;
  g('toppings').modifierIds = [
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
    'strawberries',
    'cream_cheese',
  ];
  g('pizza_sandwich_toppings').modifierIds = g('toppings').modifierIds.filter(
    (id) => id !== 'strawberries' && id !== 'cream_cheese',
  );
  g('pizza_sandwich_toppings').sortOrder = 3;
  g('pizza_sandwich_cheese').sortOrder = 2;
  g('sandwich_side').sortOrder = 1;
  g('sandwich_cheese').sortOrder = 2;
  g('sandwich_extras').sortOrder = 3;
  m.modifierGroups = m.modifierGroups.filter((x) => x.id !== 'sandwich_salad_dressing');
  m.modifierGroups.push({
    id: 'dressing',
    name: 'Dressing',
    minSelect: 0,
    maxSelect: 1,
    defaultModifierIds: [],
    modifierIds: ['ranch_dressing', 'thousand_island', 'italian_dressing', 'blue_cheese'],
    portionable: false,
    sortOrder: 4,
  });
  for (const item of m.items) {
    if (item.id === 'sandwich_pizza')
      item.modifierGroupIds = [
        'sandwich_side',
        'pizza_sandwich_cheese',
        'pizza_sandwich_toppings',
        'dressing',
      ];
    else if (item.id.startsWith('sandwich_'))
      item.modifierGroupIds = ['sandwich_side', 'sandwich_cheese', 'sandwich_extras', 'dressing'];
  }
  return ranchOnEveryOrder(MenuDocumentSchema.parse(m));
}

/**
 * The menu as a hub has it before the owner's free-ranch rule of 2026-11-23: every free-item
 * grant is given on every order type (no grant names order types).
 */
function ranchOnEveryOrder(m: MenuDocument): MenuDocument {
  const d = structuredClone(m);
  for (const rule of d.complimentary)
    for (const grant of rule.grants) delete grant.fulfillmentTypes;
  return MenuDocumentSchema.parse(d);
}
/** What the update says when it takes the pizza's free ranch off deliveries. */
const RANCH_CHANGE =
  'Free Ranch that comes with Build Your Own Pizza or Specialty Pizzas: no longer given on delivery orders, only on pickup, dine-in and catering orders (owner, 2026-11-23). What else earns free Ranch is unchanged, and no price changes';
/** How the update's list of overwrites names it. */
const RANCH_OVERWRITE =
  'which orders a pizza’s free ranch is given on: not a delivery (owner, 2026-11-23), wherever the hub’s rule names no order types of its own';

/** The menu as it was before wave 20: no Sides category. */
function withoutSides(m: MenuDocument): MenuDocument {
  const d = structuredClone(m);
  d.categories = d.categories.filter((c) => c.id !== 'sides');
  d.items = d.items.filter((i) => i.categoryId !== 'sides');
  return MenuDocumentSchema.parse(d);
}

/** The menu as it was before wave 18: the sandwich extras without the meat add-ons. */
function withoutAddOns(m: MenuDocument): MenuDocument {
  const d = structuredClone(m);
  const addOns = new Set<string>(SANDWICH_ADD_ON_IDS);
  d.modifiers = d.modifiers.filter((x) => !addOns.has(x.id));
  for (const g of d.modifierGroups) g.modifierIds = g.modifierIds.filter((x) => !addOns.has(x));
  return MenuDocumentSchema.parse(d);
}

/** Wave 17's poster order: the pizza toppings as a hub still has them before wave 19. */
const POSTER_ORDER = [
  'salami',
  'pepperoni',
  'sausage',
  'linguica',
  'ham',
  'anchovies',
  'bacon',
  'chorizo',
  'chicken',
  'garlic',
  'zucchini',
  'artichoke_hearts',
  'bell_pepper',
  'jalapeno',
  'mushroom',
  'black_olives',
  'pineapple',
  'tomatoes',
  'white_onion',
  'red_onion',
  'seasoning',
  'strawberries',
  'cream_cheese',
];
const COMES_WITH = ['sw_lettuce', 'sw_tomato', 'sw_mayo', 'sw_mustard'];
/** What the update says when it adds the Sides (wave 20). */
const SIDE_CHANGES = [
  'Added category Sides (sides)',
  'Added side item Ranch (sd_ranch), $0.75',
  'Added side item Chips (sd_chips), $1.00',
  'Added side item Jalapeños (sd_jalapenos), $0.75',
  'Added side item BBQ Sauce (sd_bbq_sauce), $0.75',
  'Added side item Anchovies (sd_anchovies), $0.75',
];

/** The menu as it was before wave 21: no combos at all (`combos: []`). */
function withoutCombos(m: MenuDocument): MenuDocument {
  return MenuDocumentSchema.parse({ ...structuredClone(m), combos: [] });
}
/** The note printed whenever a run adds a lunch special (wave 21). */
const LUNCH_COMES_BACK =
  'A lunch special deleted in the back office is added again by a later run of this update: to stop offering one, switch it off (Active) instead of deleting it.';
/** What the update says when it adds the lunch specials (wave 21). */
const LUNCH_CHANGES = [
  'Added lunch special Lunch special: Personal pizza and soda (lunch_pizza_soda), $8.99, Mon to Fri 11:00 until 16:00, counter and phone',
  'Added lunch special Lunch special: Sandwich and soda (lunch_sandwich_soda), $11.49, Mon to Fri 11:00 until 16:00, counter and phone',
  'Added lunch special Lunch special: Personal pizza, salad and soda (lunch_pizza_salad_soda), $13.99, Mon to Fri 11:00 until 16:00, counter and phone',
  'Added lunch special Lunch special: Sandwich, salad and soda (lunch_sandwich_salad_soda), $14.59, Mon to Fri 11:00 until 16:00, counter and phone',
];

/** The menu as it was after wave 18: poster order, and no "comes with" on the sandwiches. */
function wave18(m: MenuDocument): MenuDocument {
  const d = structuredClone(withoutSides(m));
  d.modifiers = d.modifiers.filter((x) => !COMES_WITH.includes(x.id));
  d.modifierGroups = d.modifierGroups.filter((g) => g.id !== 'sandwich_comes_with');
  for (const item of d.items)
    item.modifierGroupIds = item.modifierGroupIds.filter((g) => g !== 'sandwich_comes_with');
  const g = (id: string) => d.modifierGroups.find((x) => x.id === id)!;
  g('toppings').modifierIds = [...POSTER_ORDER];
  g('pizza_sandwich_toppings').modifierIds = POSTER_ORDER.filter(
    (id) => !['chicken', 'seasoning', 'strawberries', 'cream_cheese'].includes(id),
  );
  return MenuDocumentSchema.parse(d);
}

/** What the owner did in the back office: none of it may be lost. */
function ownerEdits(m: MenuDocument): MenuDocument {
  const d = structuredClone(m);
  d.delivery.zones.push({
    id: 'town',
    name: 'Town',
    feeCents: 300,
    minimumSubtotalCents: 1500,
    shape: { kind: 'RADIUS_MILES', miles: 3, center: { latitude: 36.91, longitude: -121.76 } },
    active: true,
  });
  d.delivery.noDeliveryAreas = [
    {
      id: 'levee',
      name: 'Levee',
      points: [
        [-121.8, 36.9],
        [-121.79, 36.9],
        [-121.79, 36.91],
      ],
      active: true,
    },
  ];
  d.coupons = d.coupons.filter((c) => c.id !== 'other10');
  d.hours = { MON: [{ open: '11:00', close: '21:00' }] };
  const ham = d.items.find((i) => i.id === 'sandwich_ham')!;
  ham.name = 'Ham & Swiss';
  ham.available = false;
  d.modifiers.find((x) => x.id === 'mushroom')!.aliases = ['shrooms'];
  // A topping the owner added himself stays, after the poster's.
  d.modifiers.push({
    ...structuredClone(d.modifiers.find((x) => x.id === 'pepperoni')!),
    id: 'feta',
    name: 'Feta',
  });
  d.modifierGroups.find((g) => g.id === 'toppings')!.modifierIds.push('feta');
  return MenuDocumentSchema.parse(d);
}

describe('planMenuUpdate (pure)', () => {
  it('turns the old menu into the new one exactly', () => {
    const plan = planMenuUpdate(before(), cassidysMenu());
    expect(plan.notes).toEqual([]);
    const sortGroups = (d: MenuDocument) =>
      [...d.modifierGroups].sort((a, b) => (a.id < b.id ? -1 : 1));
    const sortMods = (d: MenuDocument) => [...d.modifiers].sort((a, b) => (a.id < b.id ? -1 : 1));
    const target = cassidysMenu();
    expect(sortGroups(plan.document)).toEqual(sortGroups(target));
    expect(sortMods(plan.document)).toEqual(sortMods(target));
    expect(plan.document.items).toEqual(target.items);
    expect(plan.document.categories).toEqual(target.categories);
    expect(plan.changes).toEqual(
      expect.arrayContaining([
        'Removed topping Beef',
        'Removed topping Green Onion',
        'Removed topping Spinach',
        'Removed topping Black Beans',
        'Added group Dressing (sandwich_salad_dressing): Ranch, Thousand Island, Italian, Blue Cheese, No dressing; asked only with Side green salad',
        "Pizza Sandwich toppings: the poster's 19 (no longer offered: Chicken, Seasoning)",
        'Removed the old optional Dressing group (dressing)',
      ]),
    );
  });

  it('keeps every back-office edit and changes no price', () => {
    const old = ownerEdits(before());
    const { document: next } = planMenuUpdate(old, cassidysMenu());
    // The zone's shape, name and place stay; its $3.00 and $15.00 were the placeholders and
    // become the owner's $7.00 and $25.00, and the fee is taxed (wave 23, 2026-11-23).
    expect(next.delivery).toEqual({
      ...old.delivery,
      feeTaxable: true,
      zones: old.delivery.zones.map((z) => ({ ...z, feeCents: 700, minimumSubtotalCents: 2500 })),
    });
    expect(next.coupons).toEqual(old.coupons);
    expect(next.hours).toEqual(old.hours);
    expect(next.policies).toEqual(old.policies);
    expect(next.items.find((i) => i.id === 'sandwich_ham')).toMatchObject({
      name: 'Ham & Swiss',
      available: false,
    });
    expect(next.modifiers.find((m) => m.id === 'mushroom')?.aliases).toEqual(['shrooms']);
    expect(next.modifierGroups.find((g) => g.id === 'toppings')?.modifierIds.at(-1)).toBe('feta');
    // Every price that is still on the menu is the price it had.
    for (const item of next.items.filter((i) => i.categoryId !== 'sides'))
      expect(item.variants).toEqual(old.items.find((i) => i.id === item.id)?.variants);
    for (const m of next.modifiers) {
      const was = old.modifiers.find((x) => x.id === m.id);
      if (was !== undefined) {
        expect(m.pricesBySize).toEqual(was.pricesBySize);
        expect(m.defaultPriceCents).toBe(was.defaultPriceCents);
      }
    }
  });

  it('is idempotent: a second run changes nothing', () => {
    const once = planMenuUpdate(ownerEdits(before()), cassidysMenu());
    const twice = planMenuUpdate(once.document, cassidysMenu());
    expect(twice.changes).toEqual([]);
    expect(twice.document).toEqual(once.document);
    expect(planMenuUpdate(cassidysMenu(), cassidysMenu()).changes).toEqual([]);
  });

  it('keeps what the owner added to the sandwich groups; puts back a group taken off', () => {
    const old = structuredClone(ownerEdits(before()));
    const g = (id: string) => old.modifierGroups.find((x) => x.id === id)!;
    // Feta (owner-added) on the Pizza Sandwich and in the extras; spinach, one of the four
    // removed, is there from the old code and goes.
    g('pizza_sandwich_toppings').modifierIds.push('feta');
    g('sandwich_extras').modifierIds.push('feta');
    // The owner took the cheese question off the Ham sandwich.
    const ham = old.items.find((i) => i.id === 'sandwich_ham')!;
    ham.modifierGroupIds = ham.modifierGroupIds.filter((x) => x !== 'sandwich_cheese');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    const after = (id: string) => plan.document.modifierGroups.find((x) => x.id === id);
    const poster = cassidysMenu().modifierGroups.find(
      (x) => x.id === 'pizza_sandwich_toppings',
    )!.modifierIds;
    expect(after('pizza_sandwich_toppings')?.modifierIds).toEqual([...poster, 'feta']);
    expect(after('sandwich_extras')?.modifierIds).toEqual([
      'sw_extra_cheese',
      'sw_onion',
      'sw_red_onion',
      'sw_jalapeno',
      ...SANDWICH_ADD_ON_IDS,
      'feta',
    ]);
    expect(plan.changes).toContain(
      "Pizza Sandwich toppings: the poster's 19, then Feta (kept) (no longer offered: Chicken, Seasoning)",
    );
    // The target's groups, in its order (wave 19 added what a sandwich comes with, last).
    expect(plan.document.items.find((i) => i.id === 'sandwich_ham')?.modifierGroupIds).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'sandwich_extras',
      'sandwich_comes_with',
    ]);
    expect(plan.changes).toContain('Ham & Swiss: put back Cheese, which had been taken off it');
    expect(OVERWRITES.join(' ')).toMatch(/order of the pizza toppings/);
  });

  it('keeps a removed topping that a recipe still includes, and says so', () => {
    const old = structuredClone(before());
    old.items.find((i) => i.id === 'pizza_bbq')!.recipe!.includedModifierIds.push('black_beans');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.notes).toEqual(['Kept Black Beans: the recipe of BBQ includes it.']);
    expect(plan.document.modifiers.some((m) => m.id === 'black_beans')).toBe(true);
    expect(plan.changes).not.toContain('Removed topping Black Beans');
  });

  it('adds the five meat add-ons once, at the end of the extras, and says so', () => {
    const old = withoutAddOns(cassidysMenu());
    // An extra the owner added himself stays where it is, before the new ones.
    old.modifiers.push({
      ...structuredClone(old.modifiers.find((m) => m.id === 'sw_onion')!),
      id: 'feta',
      name: 'Feta',
    });
    old.modifierGroups.find((g) => g.id === 'sandwich_extras')!.modifierIds.push('feta');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(
      plan.document.modifierGroups.find((g) => g.id === 'sandwich_extras')?.modifierIds,
    ).toEqual([
      'sw_extra_cheese',
      'sw_onion',
      'sw_red_onion',
      'sw_jalapeno',
      'feta',
      ...SANDWICH_ADD_ON_IDS,
    ]);
    for (const id of SANDWICH_ADD_ON_IDS)
      expect(plan.document.modifiers.find((m) => m.id === id)).toEqual(
        cassidysMenu().modifiers.find((m) => m.id === id),
      );
    expect(plan.changes).toEqual([
      'Added sandwich add-on Pastrami (sw_add_pastrami), prints ADD PASTRAMI',
      'Added sandwich add-on Salami (sw_add_salami), prints ADD SALAMI',
      'Added sandwich add-on Ham (sw_add_ham), prints ADD HAM',
      'Added sandwich add-on Turkey (sw_add_turkey), prints ADD TURKEY',
      'Added sandwich add-on Pepperoni (sw_add_pepperoni), prints ADD PEPPERONI',
      'Extras (sandwich_extras): added Pastrami, Salami, Ham, Turkey, Pepperoni at the end',
    ]);
    expect(plan.notes).toEqual([]);
    const again = planMenuUpdate(plan.document, cassidysMenu());
    expect(again.changes).toEqual([]);
    expect(again.document).toEqual(plan.document);
  });

  it('leaves an add-on that is already on the menu exactly as it is (an owner price stays)', () => {
    const old = withoutAddOns(cassidysMenu());
    // The owner had priced pastrami already, and put it in the extras.
    old.modifiers.push({
      ...structuredClone(cassidysMenu().modifiers.find((m) => m.id === 'sw_add_pastrami')!),
      name: 'Extra pastrami',
      defaultPriceCents: 150,
    });
    old.modifierGroups.find((g) => g.id === 'sandwich_extras')!.modifierIds.push('sw_add_pastrami');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.modifiers.find((m) => m.id === 'sw_add_pastrami')).toMatchObject({
      name: 'Extra pastrami',
      defaultPriceCents: 150,
    });
    expect(plan.changes).not.toContain(
      'Added sandwich add-on Pastrami (sw_add_pastrami), prints ADD PASTRAMI',
    );
    expect(plan.changes.at(-1)).toBe(
      'Extras (sandwich_extras): added Salami, Ham, Turkey, Pepperoni at the end',
    );
    expect(
      plan.document.modifierGroups.find((g) => g.id === 'sandwich_extras')?.modifierIds,
    ).toEqual([
      'sw_extra_cheese',
      'sw_onion',
      'sw_red_onion',
      'sw_jalapeno',
      'sw_add_pastrami',
      'sw_add_salami',
      'sw_add_ham',
      'sw_add_turkey',
      'sw_add_pepperoni',
    ]);
  });

  it('does not put back an add-on the owner took out of the extras, and says so', () => {
    const old = structuredClone(cassidysMenu());
    const extras = old.modifierGroups.find((g) => g.id === 'sandwich_extras')!;
    extras.modifierIds = extras.modifierIds.filter((id) => id !== 'sw_add_turkey');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.changes).toEqual([]);
    expect(
      plan.document.modifierGroups.find((g) => g.id === 'sandwich_extras')?.modifierIds,
    ).not.toContain('sw_add_turkey');
    expect(plan.notes).toEqual([
      'Left Turkey (sw_add_turkey) out of Extras: it is on the menu but not in that group (taken out in the back office?). Add it there by hand if it should be offered.',
    ]);
  });

  it('adds no add-on when the sandwich extras group is gone, and says so', () => {
    const old = withoutAddOns(cassidysMenu());
    old.modifierGroups = old.modifierGroups.filter((g) => g.id !== 'sandwich_extras');
    for (const item of old.items)
      item.modifierGroupIds = item.modifierGroupIds.filter((g) => g !== 'sandwich_extras');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.modifiers.some((m) => m.id.startsWith('sw_add_'))).toBe(false);
    expect(plan.notes).toContain(
      'No sandwich add-ons added: the sandwich extras group (sandwich_extras) is not on this menu.',
    );
  });

  it('keeps the old dressing group while an owner-added item still asks it', () => {
    const old = structuredClone(before());
    old.items.push({
      ...structuredClone(old.items.find((i) => i.id === 'salad')!),
      id: 'side_caesar',
      name: 'Side Caesar',
      modifierGroupIds: ['dressing'],
    });
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.modifierGroups.some((g) => g.id === 'dressing')).toBe(true);
    expect(plan.notes).toEqual(['Kept the old Dressing group: Side Caesar still ask it.']);
  });

  // Wave 19 (owner, 2026-11-14).
  it('wave 19: the owner’s topping order, and what a meat sandwich comes with, once', () => {
    const old = wave18(cassidysMenu());
    const plan = planMenuUpdate(old, cassidysMenu());
    expect(plan.notes).toEqual([]);
    expect(plan.document).toEqual(cassidysMenu());
    expect(plan.changes).toEqual([
      'Added choice Lettuce',
      'Added choice Tomato',
      'Added choice Mayo',
      'Added choice Mustard',
      'Added group Comes with (sandwich_comes_with): Lettuce, Tomato, Mayo, Mustard; all included at no charge, a cashier can take one off (the kitchen prints only what was taken off)',
      'Pizza toppings in the owner’s order: Salami, Pepperoni, Sausage, Linguica, Ham, Bacon, Chorizo, Chicken, Mushroom, Bell Pepper, Fresh Chopped Garlic, Anchovies, Zucchini, Artichoke Hearts, Jalapeño, Black Olives, Pineapple, Tomatoes, White Onion, Red Onion, Seasoning, Strawberries, Cream Cheese',
      "Pizza Sandwich toppings: the poster's 19",
      'Pastrami Sandwich asks Cheese, Side, Dressing, Extras, Comes with (was Cheese, Side, Dressing, Extras)',
      'Salami Sandwich asks Cheese, Side, Dressing, Extras, Comes with (was Cheese, Side, Dressing, Extras)',
      'Ham Sandwich asks Cheese, Side, Dressing, Extras, Comes with (was Cheese, Side, Dressing, Extras)',
      'Turkey Sandwich asks Cheese, Side, Dressing, Extras, Comes with (was Cheese, Side, Dressing, Extras)',
      'Combo Sandwich asks Cheese, Side, Dressing, Extras, Comes with (was Cheese, Side, Dressing, Extras)',
      ...SIDE_CHANGES,
    ]);
    // The Pizza Sandwich does not get it.
    expect(
      plan.document.items.find((i) => i.id === 'sandwich_pizza')?.modifierGroupIds,
    ).not.toContain('sandwich_comes_with');
    const again = planMenuUpdate(plan.document, cassidysMenu());
    expect(again.changes).toEqual([]);
    expect(again.document).toEqual(plan.document);
  });

  it('wave 19: keeps the owner’s own choice by the same id, and an owner-edited group', () => {
    const old = structuredClone(wave18(cassidysMenu()));
    // The owner had added "Mayo" himself, renamed and priced.
    old.modifiers.push({
      ...structuredClone(cassidysMenu().modifiers.find((m) => m.id === 'sw_mayo')!),
      name: 'Garlic mayo',
      defaultPriceCents: 50,
    });
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.modifiers.find((m) => m.id === 'sw_mayo')).toMatchObject({
      name: 'Garlic mayo',
      defaultPriceCents: 50,
    });
    expect(plan.changes).not.toContain('Added choice Mayo');
    expect(plan.notes).toEqual([
      'Kept Garlic mayo (sw_mayo) as it is on the menu, with its own price: it is one of what a sandwich comes with, so every meat sandwich now charges it unless taken off. Change it in the back office if that is not wanted.',
    ]);

    // A Comes with group the owner already edited (took mustard out) is his: left alone.
    const edited = structuredClone(cassidysMenu());
    const group = edited.modifierGroups.find((g) => g.id === 'sandwich_comes_with')!;
    group.modifierIds = group.modifierIds.filter((id) => id !== 'sw_mustard');
    group.defaultModifierIds = group.defaultModifierIds.filter((id) => id !== 'sw_mustard');
    const kept = planMenuUpdate(MenuDocumentSchema.parse(edited), cassidysMenu());
    expect(kept.changes).toEqual([]);
    expect(kept.document).toEqual(MenuDocumentSchema.parse(edited));
  });

  it('wave 19: the overwrites list names the topping order and the comes-with group’s place', () => {
    expect(OVERWRITES.join(' ')).toMatch(/order of the pizza toppings/);
    expect(OVERWRITES.join(' ')).toMatch(/comes with 5/);
  });

  // Wave 20 (owner, 2026-11-14): the Sides, and a $7.00 delivery fee.
  it('wave 20: adds the Sides category and its five items once, last', () => {
    const old = withoutSides(cassidysMenu());
    const plan = planMenuUpdate(old, cassidysMenu());
    expect(plan.changes).toEqual(SIDE_CHANGES);
    expect(plan.notes).toEqual([]);
    expect(plan.document).toEqual(cassidysMenu());
    const sides = plan.document.items.filter((i) => i.categoryId === 'sides');
    expect(sides.map((i) => i.variants[0]?.priceCents)).toEqual([75, 100, 75, 75, 75]);
    const again = planMenuUpdate(plan.document, cassidysMenu());
    expect(again.changes).toEqual([]);
    expect(again.document).toEqual(plan.document);
  });

  it('wave 20: a Sides item or category the owner already has by id stays as it is', () => {
    const old = withoutSides(cassidysMenu());
    // The owner made his own Sides category and priced his Ranch at 50 cents.
    old.categories.push({
      id: 'sides',
      name: 'Extras',
      sortOrder: 2,
      active: true,
      kitchenStation: 'fryer',
    });
    const ranch = structuredClone(cassidysMenu().items.find((i) => i.id === 'sd_ranch')!);
    old.items.push({
      ...ranch,
      name: 'House ranch',
      variants: ranch.variants.map((v) => ({ ...v, priceCents: 50 })),
    });
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.categories.find((c) => c.id === 'sides')).toMatchObject({
      name: 'Extras',
      sortOrder: 2,
      kitchenStation: 'fryer',
    });
    expect(plan.document.items.find((i) => i.id === 'sd_ranch')).toMatchObject({
      name: 'House ranch',
      variants: [{ priceCents: 50 }],
    });
    expect(plan.changes).toEqual(SIDE_CHANGES.slice(2));
  });

  it('wave 20: sets a $3.00 placeholder fee to $7.00, keeps other fees, leaves the rest alone', () => {
    const old = withoutSides(cassidysMenu());
    const zone = (id: string, feeCents: number, active = true) => ({
      id,
      name: id === 'town' ? 'Town' : 'Far',
      feeCents,
      minimumSubtotalCents: id === 'town' ? 1500 : 2500,
      shape: {
        kind: 'RADIUS_MILES' as const,
        miles: 2,
        center: { latitude: 36.91, longitude: -121.76 },
      },
      active,
    });
    old.delivery = {
      zones: [zone('town', 300), zone('far', 700), zone('mid', 500, false)],
      feeTaxable: false,
    };
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    // Only the $3.00 placeholder becomes $7.00; the owner's $5.00 stays $5.00. Wave 23 (owner,
    // 2026-11-23): the $15.00 placeholder minimum becomes $25.00 and the fee is taxed.
    expect(plan.document.delivery).toEqual({
      feeTaxable: true,
      zones: [
        { ...old.delivery.zones[0], feeCents: 700, minimumSubtotalCents: 2500 },
        old.delivery.zones[1],
        old.delivery.zones[2],
      ],
    });
    expect(plan.changes.filter((c) => c.startsWith('Delivery'))).toEqual([
      'Delivery zone Town (town): fee $3.00 → $7.00',
      'Delivery zone Town (town): minimum order $15.00 → $25.00',
      'Delivery fee: not taxed → taxed (owner, 2026-11-23); every delivery total changes',
    ]);
    expect(plan.notes).toEqual([
      'Delivery zone Far (mid): kept its fee $5.00 (not the $3.00 placeholder).',
    ]);
    const again = planMenuUpdate(plan.document, cassidysMenu());
    expect(again.changes).toEqual([]);
    expect(again.document).toEqual(plan.document);
  });

  it('wave 20: no zones and a fee already taxed mean no delivery change', () => {
    // (Since wave 24 the code's menu has the 2-mile circle; here the hub has it already.)
    const none = planMenuUpdate(withoutSides(cassidysMenu()), cassidysMenu());
    expect(none.document.delivery).toEqual(cassidysMenu().delivery);
    expect(none.changes.some((c) => c.startsWith('Delivery'))).toBe(false);

    const taxed = ownerEdits(withoutSides(cassidysMenu()));
    taxed.delivery.feeTaxable = true;
    const plan = planMenuUpdate(taxed, cassidysMenu());
    expect(plan.document.delivery.feeTaxable).toBe(true);
    expect(plan.changes.some((c) => c.startsWith('Delivery fee'))).toBe(false);
  });

  it('waves 23 and 24: a hub with no delivery area gets the taxed fee and the 2-mile circle, once', () => {
    const bare = cassidysMenu();
    bare.delivery = { zones: [], feeTaxable: false };
    const plan = planMenuUpdate(bare, cassidysMenu());
    expect(plan.document.delivery).toEqual(cassidysMenu().delivery);
    expect(plan.changes).toEqual([
      'Delivery fee: not taxed → taxed (owner, 2026-11-23); every delivery total changes',
      'Delivery area added: Within 2 miles of the shop (delivery_radius), fee $7.00, minimum order $25.00',
    ]);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);
    // The circle the hub then checks addresses with: 1.9 miles north is in, 2.1 is out.
    const at = (latitude: number) =>
      matchDeliveryZones(plan.document.delivery, {
        coordinates: { latitude, longitude: -121.763197 },
        postalCode: '95076',
        country: 'US',
      });
    expect(at(36.925226 + 1.9 / 69.05)).toMatchObject({
      status: 'MATCH',
      zoneId: 'delivery_radius',
    });
    expect(at(36.925226 + 2.1 / 69.05)).toMatchObject({ status: 'OUTSIDE' });
  });

  it('wave 24: a hub with any delivery area of its own, even switched off, gets no circle', () => {
    const own = cassidysMenu();
    own.delivery.zones = [
      {
        id: 'drawn',
        name: 'Drawn by hand',
        feeCents: 700,
        minimumSubtotalCents: 2500,
        active: false,
      },
    ];
    const plan = planMenuUpdate(MenuDocumentSchema.parse(own), cassidysMenu());
    expect(plan.document.delivery.zones.map((z) => z.id)).toEqual(['drawn']);
    expect(plan.changes).toEqual([]);
  });

  it('wave 23: the $15.00 placeholder and a shape left at the old $0.00 start become $25.00; any other minimum is kept and named', () => {
    const hub = cassidysMenu();
    const zone = (id: string, name: string, minimumSubtotalCents: number) => ({
      id,
      name,
      feeCents: 700,
      minimumSubtotalCents,
      shape: {
        kind: 'RADIUS_MILES' as const,
        miles: 2,
        center: { latitude: 36.91, longitude: -121.76 },
      },
      active: true,
    });
    hub.delivery.zones = [
      zone('town', 'Town', 1500),
      zone('hill', 'Hill', 2000),
      zone('new', 'New', 0),
      zone('far', 'Far', 2500),
    ];
    const plan = planMenuUpdate(MenuDocumentSchema.parse(hub), cassidysMenu());
    // Until 2026-11-23 the back office started a first shape with no minimum, so $0.00 is a
    // shape nobody set an amount on; $20.00 is an amount somebody typed.
    expect(plan.document.delivery.zones.map((z) => z.minimumSubtotalCents)).toEqual([
      2500, 2000, 2500, 2500,
    ]);
    expect(plan.changes).toEqual([
      'Delivery zone Town (town): minimum order $15.00 → $25.00',
      'Delivery zone New (new): minimum order $0.00 → $25.00',
    ]);
    expect(plan.notes).toEqual([
      'Delivery zone Hill (hill): kept its minimum order $20.00 (typed in the back office; the owner’s is $25.00).',
    ]);
    expect(DELIVERY_MINIMUM_CENTS).toBe(2500);
    const again = planMenuUpdate(plan.document, cassidysMenu());
    expect(again.changes).toEqual([]);
    expect(again.document).toEqual(plan.document);
  });

  it('wave 23: sets the opening hours only while the hub has none', () => {
    const none = { ...cassidysMenu(), hours: {} };
    const plan = planMenuUpdate(none, cassidysMenu());
    expect(plan.document.hours).toEqual(cassidysMenu().hours);
    expect(plan.changes).toEqual([
      'Opening hours: SUN 11:00–22:00, MON 11:00–22:00, TUE 11:00–22:00, WED 11:00–22:00, THU 11:00–22:00, FRI 11:00–23:00, SAT 11:00–23:00 (the website and the phone agent are refused outside them; the counter never is)',
    ]);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);

    // The database hands the days back in its own order (MON before SUN, FRI first): the
    // same hours in another order are the same hours, with nothing to change or to say.
    const stored = cassidysMenu();
    stored.hours = Object.fromEntries(
      Object.entries(stored.hours).sort(([a], [b]) => a.localeCompare(b)),
    );
    expect(Object.keys(stored.hours)[0]).toBe('FRI');
    const same = planMenuUpdate(stored, cassidysMenu());
    expect(same.changes).toEqual([]);
    expect(same.notes).toEqual([]);

    // Hours the owner already typed in the back office, for any day, are his and stay.
    const owners = { ...cassidysMenu(), hours: { MON: [{ open: '12:00', close: '20:00' }] } };
    const kept = planMenuUpdate(owners, cassidysMenu());
    expect(kept.document.hours).toEqual({ MON: [{ open: '12:00', close: '20:00' }] });
    expect(kept.changes).toEqual([]);
    expect(kept.notes).toEqual([
      'Opening hours: kept the hub’s own (MON 12:00–20:00), not the owner’s of 2026-11-23.',
    ]);
  });

  it('wave 20: sets the last-order times only while the hub has none', () => {
    const none = { ...cassidysMenu(), lastOrder: {} };
    const plan = planMenuUpdate(none, cassidysMenu());
    expect(plan.document.lastOrder).toEqual(cassidysMenu().lastOrder);
    expect(plan.document.lastOrder.FRI).toEqual({ allOrders: '22:50', delivery: '22:00' });
    expect(plan.changes.filter((c) => c.startsWith('Last-order times'))).toHaveLength(1);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);

    const owners = { ...cassidysMenu(), lastOrder: { MON: { allOrders: '20:00' } } };
    const kept = planMenuUpdate(owners, cassidysMenu());
    expect(kept.document.lastOrder).toEqual({ MON: { allOrders: '20:00' } });
    expect(kept.changes).toEqual([]);
  });

  it('wave 20: copies only the no-stacking rule fields onto coupons the hub already has', () => {
    const old = cassidysMenu();
    for (const c of old.coupons) {
      delete c.exclusive;
      delete c.amountOff;
      delete c.channels;
    }
    const xl = old.coupons.find((c) => c.id === 'xl3off');
    if (xl) xl.amountCents = 400; // the owner's own amount stays
    old.coupons = old.coupons.filter((c) => c.id !== 'school15'); // one he deleted stays gone
    const plan = planMenuUpdate(old, cassidysMenu());
    const by = (id: string) => plan.document.coupons.find((c) => c.id === id);
    expect(by('xl3off')).toMatchObject({
      amountCents: 400,
      amountOff: 'ONE_UNIT',
      exclusive: true,
    });
    expect(by('employee20')).toMatchObject({
      percentBps: 2000,
      exclusive: true,
      channels: ['COUNTER', 'PHONE'],
    });
    expect(by('employee20')?.amountOff).toBeUndefined();
    expect(by('school15')).toBeUndefined();
    expect(plan.changes.filter((c) => c.startsWith('Coupon '))).toHaveLength(6);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);
  });

  it('wave 20: a fee other than the placeholder is not an overwrite; wave 23: "taxed" is', () => {
    expect(OVERWRITES.filter((o) => /delivery|fee|minimum|hours/i.test(o))).toEqual([
      'whether the delivery fee is taxed: it is (owner, 2026-11-23), even if it was switched off in the back office',
      RANCH_OVERWRITE,
    ]);
    expect(DELIVERY_FEE_CENTS).toBe(700);
  });

  it('wave 21: adds the four lunch specials once, last, and says what each is', () => {
    const plan = planMenuUpdate(withoutCombos(cassidysMenu()), cassidysMenu());
    expect(plan.document.combos).toEqual(cassidysMenu().combos);
    expect(plan.changes).toEqual(LUNCH_CHANGES);
    expect(plan.notes).toEqual([LUNCH_COMES_BACK]);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);
    expect(OVERWRITES.join(' ')).not.toMatch(/lunch|special|combo/i);
  });

  it('wave 21: a combo the hub already has by id is the owner’s and stays exactly as it is', () => {
    const old = withoutCombos(cassidysMenu());
    const owners = structuredClone(cassidysMenu().combos[0]!);
    owners.priceCents = 950;
    owners.name = 'Lunch: pizza + soda';
    owners.active = false;
    // And one of his own, with an id the update does not know.
    const own = { ...structuredClone(owners), id: 'happy_hour', name: 'Happy hour' };
    old.combos = [owners, own];
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.combos.map((c) => c.id)).toEqual([
      'lunch_pizza_soda',
      'happy_hour',
      'lunch_sandwich_soda',
      'lunch_pizza_salad_soda',
      'lunch_sandwich_salad_soda',
    ]);
    expect(plan.document.combos[0]).toEqual(owners);
    expect(plan.document.combos[1]).toEqual(own);
    expect(plan.changes).toEqual(LUNCH_CHANGES.slice(1));
  });

  it('wave 21: the salad of a special the hub already has becomes the small salad, unless the owner named it', () => {
    const hub = cassidysMenu();
    const slotOf = (m: MenuDocument, id: string) =>
      m.combos.find((c) => c.id === id)?.slots.find((s) => s.id === 'salad');
    const first = slotOf(hub, 'lunch_pizza_salad_soda');
    const owners = slotOf(hub, 'lunch_sandwich_salad_soda');
    if (first === undefined || owners === undefined) throw new Error('no salad slots');
    first.name = 'Single serving salad';
    first.lineName = 'Single serving salad';
    owners.lineName = 'Side salad';
    const plan = planMenuUpdate(hub, cassidysMenu());
    expect(slotOf(plan.document, 'lunch_pizza_salad_soda')).toMatchObject({
      name: 'Small salad',
      lineName: 'Small salad',
    });
    expect(slotOf(plan.document, 'lunch_sandwich_salad_soda')?.lineName).toBe('Side salad');
    expect(plan.changes).toEqual([
      'Lunch special: Personal pizza, salad and soda (lunch_pizza_salad_soda): the salad reads "Small salad"',
    ]);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);
  });

  it('wave 21: a special whose items the hub no longer has is not added, and the notes say why', () => {
    const old = structuredClone(withoutCombos(cassidysMenu()));
    old.items = old.items.filter((i) => i.id !== 'salad');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.combos.map((c) => c.id)).toEqual([
      'lunch_pizza_soda',
      'lunch_sandwich_soda',
    ]);
    expect(plan.notes).toEqual([
      'Did not add Lunch special: Personal pizza, salad and soda (lunch_pizza_salad_soda): this menu has no salad.',
      'Did not add Lunch special: Sandwich, salad and soda (lunch_sandwich_salad_soda): this menu has no salad.',
      LUNCH_COMES_BACK,
    ]);
  });

  it('wave 21: a special whose pizza has no Personal size, or whose soda is gone, is not added', () => {
    const old = structuredClone(withoutCombos(cassidysMenu()));
    const cheese = old.items.find((i) => i.id === 'pizza_cheese');
    if (cheese === undefined) throw new Error('no cheese pizza');
    cheese.variants = cheese.variants.filter((v) => v.sizeKey !== 'personal');
    old.items = old.items.filter((i) => i.id !== 'fountain_soda');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(old), cassidysMenu());
    expect(plan.document.combos).toEqual([]);
    expect(plan.notes).toEqual([
      'Did not add Lunch special: Personal pizza and soda (lunch_pizza_soda): this menu has no fountain_soda, pizza_cheese in size personal.',
      'Did not add Lunch special: Sandwich and soda (lunch_sandwich_soda): this menu has no fountain_soda.',
      'Did not add Lunch special: Personal pizza, salad and soda (lunch_pizza_salad_soda): this menu has no fountain_soda, pizza_cheese in size personal.',
      'Did not add Lunch special: Sandwich, salad and soda (lunch_sandwich_salad_soda): this menu has no fountain_soda.',
    ]);
  });
});

/** A hub loaded before Q-78: salads and sides on the old `cold` station (or blank). */
function oldKitchenStations(
  m: MenuDocument,
  stations: { salads?: string; sides?: string } = { salads: 'cold', sides: 'cold' },
): MenuDocument {
  const d = structuredClone(m);
  for (const c of d.categories)
    if (c.id === 'salads' || c.id === 'sides') {
      const value = stations[c.id];
      if (value === undefined) delete c.kitchenStation;
      else c.kitchenStation = value;
    }
  return MenuDocumentSchema.parse(d);
}
const station = (d: MenuDocument, id: string) =>
  d.categories.find((c) => c.id === id)?.kitchenStation;

describe('wave 22: salads and sides leave the kitchen tickets (Q-78)', () => {
  it('turns the old cold station into none, says so, and then has nothing to do', () => {
    const plan = planMenuUpdate(oldKitchenStations(cassidysMenu()), cassidysMenu());
    expect(station(plan.document, 'salads')).toBe('none');
    expect(station(plan.document, 'sides')).toBe('none');
    expect(plan.changes).toEqual([
      'Salads (salads): added at the counter, no longer printed in the kitchen (kitchen station cold → none)',
      'Sides (sides): added at the counter, no longer printed in the kitchen (kitchen station cold → none)',
    ]);
    expect(plan.notes).toEqual([]);
    // Nothing else moved.
    expect(plan.document.items).toEqual(cassidysMenu().items);
    expect(planMenuUpdate(plan.document, cassidysMenu()).changes).toEqual([]);
  });

  it('a blank station is replaced too; a station the owner typed stays, and the notes say so', () => {
    const plan = planMenuUpdate(
      oldKitchenStations(cassidysMenu(), { salads: 'make_line' }),
      cassidysMenu(),
    );
    expect(station(plan.document, 'salads')).toBe('make_line');
    expect(station(plan.document, 'sides')).toBe('none');
    expect(plan.changes).toEqual([
      'Sides (sides): added at the counter, no longer printed in the kitchen (kitchen station blank → none)',
    ]);
    expect(plan.notes).toEqual([
      'Kept Salads (salads) at kitchen station make_line (set in the back office): they still print there. Set its kitchen station to none to add them at the counter.',
    ]);
  });

  it('a hub loaded before the Sides gets them with none from the start', () => {
    const plan = planMenuUpdate(
      withoutSides(oldKitchenStations(cassidysMenu(), { salads: 'cold' })),
      cassidysMenu(),
    );
    expect(station(plan.document, 'sides')).toBe('none');
    expect(station(plan.document, 'salads')).toBe('none');
  });
});

describe('free ranch with a pizza is not given on a delivery (owner, 2026-11-23)', () => {
  const grantsOf = (d: MenuDocument) => d.complimentary.find((r) => r.id === 'ranch')?.grants ?? [];

  it('limits the pizza’s grant once, says so in plain words, and then has nothing to do', () => {
    const hub = ranchOnEveryOrder(cassidysMenu());
    expect(grantsOf(hub).every((g) => g.fulfillmentTypes === undefined)).toBe(true);
    const plan = planMenuUpdate(hub, cassidysMenu());
    expect(plan.changes).toEqual([RANCH_CHANGE]);
    expect(plan.notes).toEqual([]);
    expect(plan.document).toEqual(cassidysMenu());
    expect(grantsOf(plan.document).map((g) => g.fulfillmentTypes)).toEqual([
      ['PICKUP', 'DINE_IN', 'CATERING'],
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    const again = planMenuUpdate(plan.document, cassidysMenu());
    expect(again.changes).toEqual([]);
    expect(again.notes).toEqual([]);
    expect(again.document).toEqual(plan.document);
  });

  it('changes no price and nothing but that one grant', () => {
    const hub = ranchOnEveryOrder(ownerEdits(cassidysMenu()));
    const { document: next, changes } = planMenuUpdate(hub, cassidysMenu());
    expect(changes).toContain(RANCH_CHANGE);
    expect(RANCH_CHANGE).toMatch(/no price changes$/);
    // Every price, tax rate, coupon and policy is the one the hub had.
    expect(next.items).toEqual(hub.items);
    expect(next.modifiers).toEqual(hub.modifiers);
    expect(next.combos).toEqual(hub.combos);
    expect(next.coupons).toEqual(hub.coupons);
    expect(next.taxCategories).toEqual(hub.taxCategories);
    expect(next.policies).toEqual(hub.policies);
    // The rule itself: the same grants, counts and items; one list added.
    expect(
      grantsOf(next).map((g) => ({ kind: g.kind, selector: g.selector, quantity: g.quantity })),
    ).toEqual(grantsOf(hub));
    // Alone on an up-to-date hub it is the only change, and the delivery fees stay.
    const alone = planMenuUpdate(ranchOnEveryOrder(cassidysMenu()), cassidysMenu());
    expect(alone.changes).toEqual([RANCH_CHANGE]);
    expect(alone.document.delivery).toEqual(cassidysMenu().delivery);
  });

  it('keeps the hub’s own count on the grant it limits', () => {
    const hub = ranchOnEveryOrder(cassidysMenu());
    const pizza = grantsOf(hub)[0];
    if (pizza === undefined) throw new Error('no pizza grant');
    pizza.quantity = 2;
    const plan = planMenuUpdate(MenuDocumentSchema.parse(hub), cassidysMenu());
    expect(grantsOf(plan.document)[0]).toMatchObject({
      kind: 'PER_ORDER',
      quantity: 2,
      fulfillmentTypes: ['PICKUP', 'DINE_IN', 'CATERING'],
    });
    expect(plan.changes).toEqual([RANCH_CHANGE]);
  });

  it('a grant that already names its order types is the hub’s own and stays; a different list is named', () => {
    const hub = cassidysMenu();
    const pizza = grantsOf(hub)[0];
    if (pizza === undefined) throw new Error('no pizza grant');
    pizza.fulfillmentTypes = ['DINE_IN'];
    const plan = planMenuUpdate(MenuDocumentSchema.parse(hub), cassidysMenu());
    expect(grantsOf(plan.document)[0]?.fulfillmentTypes).toEqual(['DINE_IN']);
    expect(plan.changes).toEqual([]);
    expect(plan.notes).toEqual([
      'Kept free Ranch that comes with Build Your Own Pizza or Specialty Pizzas on dine-in orders only (set on this hub), not the owner’s pickup, dine-in and catering of 2026-11-23.',
    ]);
    // The same types in another order are the same list: nothing to change or to say.
    pizza.fulfillmentTypes = ['CATERING', 'PICKUP', 'DINE_IN'];
    const same = planMenuUpdate(MenuDocumentSchema.parse(hub), cassidysMenu());
    expect(same.changes).toEqual([]);
    expect(same.notes).toEqual([]);
    expect(grantsOf(same.document)[0]?.fulfillmentTypes).toEqual(['CATERING', 'PICKUP', 'DINE_IN']);
  });

  it('never limits the wings’ or the twists’ grants, whatever the hub did to the pizza’s', () => {
    for (const hub of [ranchOnEveryOrder(cassidysMenu()), cassidysMenu()]) {
      const plan = planMenuUpdate(hub, cassidysMenu());
      expect(
        grantsOf(plan.document)
          .slice(1)
          .map((g) => g.fulfillmentTypes),
      ).toEqual([undefined, undefined, undefined, undefined]);
    }
  });

  it('a hub with no free-ranch rule gets none; one whose rule has no pizza grant is left alone and named', () => {
    const none = ranchOnEveryOrder(cassidysMenu());
    none.complimentary = [];
    const without = planMenuUpdate(MenuDocumentSchema.parse(none), cassidysMenu());
    expect(without.document.complimentary).toEqual([]);
    expect(without.changes).toEqual([]);
    expect(without.notes).toEqual([]);

    const wingsOnly = ranchOnEveryOrder(cassidysMenu());
    const rule = wingsOnly.complimentary[0];
    if (rule === undefined) throw new Error('no rule');
    rule.grants = rule.grants.filter((g) => g.kind === 'PER_UNIT');
    const plan = planMenuUpdate(MenuDocumentSchema.parse(wingsOnly), cassidysMenu());
    expect(plan.changes).toEqual([]);
    expect(grantsOf(plan.document)).toEqual(rule.grants);
    expect(plan.notes).toEqual([
      'Left free Ranch as it is: this menu’s rule gives none with Build Your Own Pizza or Specialty Pizzas, so there is nothing to take off delivery orders.',
    ]);
  });

  it('is listed among what the update overwrites', () => {
    expect(OVERWRITES.at(-1)).toBe(RANCH_OVERWRITE);
  });
});

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping menu update tests');
}

describe.skipIf(baseUrl === undefined)('runMenuUpdate against the hub tables', () => {
  let db: Db;
  let store: MenuStore;
  const locationId = systemIdGen.next();
  const clock = fakeClock('2026-11-13T19:00:00.000Z');
  // One id sequence for the store and the update, so their ids never collide.
  const ids = new SequenceIdGen();
  const deps = () => ({ db, clock, idGen: ids });

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_database_menu_update');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-menu-update-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'menu_update',
        name: 'Menu Update Test',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    store = new MenuStore(db, clock, ids);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('dry run, apply, publish, then nothing left to do', async () => {
    const old = ownerEdits(before(locationId));
    await store.saveDraft(locationId, old);
    const v1 = await store.publish(locationId, { notes: 'before wave 17' });

    const dry = await runMenuUpdate(deps(), locationId, cassidysMenu(locationId), {
      apply: false,
      publish: false,
    });
    expect(dry).toMatchObject({ base: 'draft', applied: false, unpublishedEdits: false });
    expect(dry.changes.length).toBeGreaterThan(5);
    expect((await store.getDraft(locationId))?.revision).toBe(1);

    const done = await runMenuUpdate(deps(), locationId, cassidysMenu(locationId), {
      apply: true,
      publish: true,
    });
    expect(done).toMatchObject({
      applied: true,
      draftRevision: 2,
      publishedVersion: v1.version + 1,
    });
    const live = await store.getLatestPublished(locationId);
    expect(live?.document.delivery).toEqual({
      ...old.delivery,
      feeTaxable: true,
      zones: old.delivery.zones.map((z) => ({ ...z, feeCents: 700, minimumSubtotalCents: 2500 })),
    });
    expect(live?.document.categories.some((c) => c.id === 'sides')).toBe(true);
    expect(live?.document.items.filter((i) => i.categoryId === 'sides')).toHaveLength(5);
    // Owner, 2026-11-23: the pizza's free ranch is off deliveries on the published menu.
    expect(dry.changes).toContain(RANCH_CHANGE);
    expect(old.complimentary[0]?.grants[0]?.fulfillmentTypes).toBeUndefined();
    expect(live?.document.complimentary).toEqual(cassidysMenu(locationId).complimentary);
    expect(live?.document.complimentary[0]?.grants[0]?.fulfillmentTypes).toEqual([
      'PICKUP',
      'DINE_IN',
      'CATERING',
    ]);
    expect(live?.document.coupons).toEqual(old.coupons);
    expect(live?.document.hours).toEqual(old.hours);
    expect(live?.document.modifiers.some((m) => m.id === 'beef')).toBe(false);
    expect(
      live?.document.modifierGroups.find((g) => g.id === 'sandwich_salad_dressing')
        ?.requiresModifierIds,
    ).toEqual(['side_salad']);

    const again = await runMenuUpdate(deps(), locationId, cassidysMenu(locationId), {
      apply: true,
      publish: true,
    });
    expect(again).toMatchObject({ applied: false, changes: [] });
    expect((await store.getLatestPublished(locationId))?.version).toBe(v1.version + 1);
  });

  it('merges into a draft with unpublished back-office edits and says so', async () => {
    const draft = await store.getDraft(locationId);
    const edited = structuredClone(draft!.document);
    edited.hours = { TUE: [{ open: '12:00', close: '20:00' }] };
    // An old-shape group comes back in the draft (as if restored), to be merged again.
    edited.modifiers.push({
      ...structuredClone(edited.modifiers.find((m) => m.id === 'pepperoni')!),
      id: 'spinach',
      name: 'Spinach',
    });
    edited.modifierGroups.find((g) => g.id === 'toppings')!.modifierIds.push('spinach');
    await store.saveDraft(locationId, edited, { expectedRevision: draft!.revision });

    const r = await runMenuUpdate(deps(), locationId, cassidysMenu(locationId), {
      apply: true,
      publish: false,
    });
    expect(r).toMatchObject({
      unpublishedEdits: true,
      applied: true,
      changes: ['Removed topping Spinach'],
    });
    const saved = await store.getDraft(locationId);
    expect(saved?.document.hours).toEqual({ TUE: [{ open: '12:00', close: '20:00' }] });
    expect(saved?.document.modifiers.some((m) => m.id === 'spinach')).toBe(false);
  });

  it('refuses --publish over unpublished back-office edits unless told, saving nothing', async () => {
    const draft = await store.getDraft(locationId);
    const edited = structuredClone(draft!.document);
    edited.hours = { WED: [{ open: '10:00', close: '20:00' }] };
    edited.modifiers.push({
      ...structuredClone(edited.modifiers.find((m) => m.id === 'pepperoni')!),
      id: 'beef',
      name: 'Beef',
    });
    edited.modifierGroups.find((g) => g.id === 'toppings')!.modifierIds.push('beef');
    const pending = await store.saveDraft(locationId, edited, {
      expectedRevision: draft!.revision,
    });
    const versionBefore = (await store.getLatestPublished(locationId))?.version;

    const refused = await runMenuUpdate(deps(), locationId, cassidysMenu(locationId), {
      apply: true,
      publish: true,
    });
    expect(refused).toMatchObject({ applied: false, unpublishedEdits: true });
    expect(refused.refused).toMatch(/not published yet/);
    expect((await store.getDraft(locationId))?.revision).toBe(pending.revision);
    expect((await store.getLatestPublished(locationId))?.version).toBe(versionBefore);

    const forced = await runMenuUpdate(deps(), locationId, cassidysMenu(locationId), {
      apply: true,
      publish: true,
      publishWithPendingEdits: true,
    });
    expect(forced).toMatchObject({
      applied: true,
      draftRevision: pending.revision + 1,
      publishedVersion: (versionBefore ?? 0) + 1,
    });
    expect(forced.refused).toBeUndefined();
    const live = await store.getLatestPublished(locationId);
    expect(live?.document.hours).toEqual({ WED: [{ open: '10:00', close: '20:00' }] });
    expect(live?.document.modifiers.some((m) => m.id === 'beef')).toBe(false);
  });

  it('publishes only the revision it saved: a draft that moved on is not published', async () => {
    const draft = await store.getDraft(locationId);
    const versionBefore = (await store.getLatestPublished(locationId))?.version;
    await expect(
      publishRevision(deps(), locationId, draft!.revision - 1, { notes: 'stale' }),
    ).rejects.toBeInstanceOf(MenuDraftConflictError);
    expect((await store.getLatestPublished(locationId))?.version).toBe(versionBefore);
    expect(await publishRevision(deps(), locationId, draft!.revision, { notes: 'ok' })).toBe(
      (versionBefore ?? 0) + 1,
    );
  });

  it('A9-02: does not publish a Sides item the owner removed coming back by its old id', async () => {
    const loc = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'menu_update_reuse',
        name: 'Menu Update Reuse',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const full = MenuDocumentSchema.parse(cassidysMenu(loc));
    const side = full.items.find((i) => i.categoryId === 'sides')!;
    await store.saveDraft(loc, full);
    await store.publish(loc, { notes: 'with sides' });
    const removed = { ...full, items: full.items.filter((i) => i.id !== side.id) };
    await store.saveDraft(loc, removed);
    const v2 = await store.publish(loc, { notes: 'owner removed a side' });

    const r = await runMenuUpdate(deps(), loc, cassidysMenu(loc), { apply: true, publish: true });
    expect(r).toMatchObject({ applied: true });
    expect(r.publishedVersion).toBeUndefined();
    expect(r.refused).toMatch(
      new RegExp(
        `used before for items that were removed: ${side.id}\\. Give the new items new ids`,
      ),
    );
    expect((await store.getLatestPublished(loc))?.version).toBe(v2.version);
    const draft = await store.getDraft(loc);
    await expect(
      publishRevision(deps(), loc, draft!.revision, { notes: 'direct' }),
    ).rejects.toBeInstanceOf(MenuIdReuseError);
  });

  it('wave 18: adds the meat add-ons once (dry run lists them) and keeps an owner price', async () => {
    const loc = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'menu_update_addons',
        name: 'Menu Update Add-ons',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    await store.saveDraft(loc, withoutAddOns(cassidysMenu(loc)));
    await store.publish(loc, { notes: 'before wave 18' });

    const dry = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: false,
      publish: false,
    });
    expect(dry.applied).toBe(false);
    expect(dry.changes).toContain(
      'Extras (sandwich_extras): added Pastrami, Salami, Ham, Turkey, Pepperoni at the end',
    );
    expect((await store.getDraft(loc))?.document.modifiers.some((m) => m.id === 'sw_add_ham')).toBe(
      false,
    );

    const done = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: true,
      publish: true,
    });
    expect(done).toMatchObject({ applied: true });
    expect(done.refused).toBeUndefined();

    // The owner prices pastrami in the back office and publishes; the update leaves it alone.
    const draft = await store.getDraft(loc);
    const priced = structuredClone(draft!.document);
    priced.modifiers.find((m) => m.id === 'sw_add_pastrami')!.defaultPriceCents = 200;
    await store.saveDraft(loc, priced, { expectedRevision: draft!.revision });
    await store.publish(loc, { notes: 'owner priced pastrami' });

    const again = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: true,
      publish: true,
    });
    expect(again).toMatchObject({ applied: false, changes: [] });
    const live = await store.getLatestPublished(loc);
    expect(
      live?.document.modifiers.find((m) => m.id === 'sw_add_pastrami')?.defaultPriceCents,
    ).toBe(200);
    expect(
      live?.document.modifierGroups
        .find((g) => g.id === 'sandwich_extras')
        ?.modifierIds.filter((id) => id.startsWith('sw_add_')),
    ).toEqual([...SANDWICH_ADD_ON_IDS]);
  });

  it('wave 19: dry run lists the comes-with group and the order; apply, publish, then nothing', async () => {
    const loc = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'menu_update_comes_with',
        name: 'Menu Update Comes With',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    await store.saveDraft(loc, wave18(cassidysMenu(loc)));
    await store.publish(loc, { notes: 'before wave 19' });

    const dry = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: false,
      publish: false,
    });
    expect(dry.applied).toBe(false);
    expect(dry.changes).toContain(
      'Added group Comes with (sandwich_comes_with): Lettuce, Tomato, Mayo, Mustard; all included at no charge, a cashier can take one off (the kitchen prints only what was taken off)',
    );
    expect(dry.changes.some((c) => c.startsWith('Pizza toppings in the owner’s order'))).toBe(true);
    expect(
      (await store.getDraft(loc))?.document.modifierGroups.some(
        (g) => g.id === 'sandwich_comes_with',
      ),
    ).toBe(false);

    const done = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: true,
      publish: true,
    });
    expect(done).toMatchObject({ applied: true });
    expect(done.refused).toBeUndefined();
    const live = await store.getLatestPublished(loc);
    expect(live?.document).toEqual(cassidysMenu(loc));

    const again = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: true,
      publish: true,
    });
    expect(again).toMatchObject({ applied: false, changes: [] });
  });

  it('wave 21: dry run lists the lunch specials; apply, publish, then nothing', async () => {
    const loc = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'menu_update_lunch',
        name: 'Menu Update Lunch',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    await store.saveDraft(loc, withoutCombos(cassidysMenu(loc)));
    await store.publish(loc, { notes: 'before wave 21' });

    const dry = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: false,
      publish: false,
    });
    expect(dry).toMatchObject({ applied: false, changes: LUNCH_CHANGES });
    expect((await store.getDraft(loc))?.document.combos).toEqual([]);

    const done = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: true,
      publish: true,
    });
    expect(done).toMatchObject({ applied: true });
    expect(done.refused).toBeUndefined();
    const live = await store.getLatestPublished(loc);
    expect(live?.document).toEqual(cassidysMenu(loc));

    const again = await runMenuUpdate(deps(), loc, cassidysMenu(loc), {
      apply: true,
      publish: true,
    });
    expect(again).toMatchObject({ applied: false, changes: [] });
  });

  it('starts from the published menu when there is no draft', async () => {
    const other = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: other,
        slug: 'menu_update_2',
        name: 'Menu Update Test 2',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    await store.saveDraft(other, before(other));
    await store.publish(other);
    await db.deleteFrom('menu_drafts').where('location_id', '=', other).execute();
    const r = await runMenuUpdate(deps(), other, cassidysMenu(other), {
      apply: true,
      publish: false,
    });
    expect(r).toMatchObject({ base: 'published', applied: true, draftRevision: 1 });
  });
});
