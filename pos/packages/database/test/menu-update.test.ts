import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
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
  OVERWRITES,
  planMenuUpdate,
  publishRevision,
  runMenuUpdate,
} from '../src/menu/menu-update';
import { MenuDraftConflictError, MenuStore } from '../src/menu/store';

/**
 * Wave 17: a running hub's menu gets the poster's toppings and the sandwich sequence
 * without db:seed, keeping the owner's back-office edits.
 */

/** The Cassidy's menu as it was before wave 17 (the shape a running hub still has). */
function before(locationId = 'loc_cassidys'): MenuDocument {
  const m = structuredClone(cassidysMenu(locationId));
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
  return MenuDocumentSchema.parse(m);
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
    expect(next.delivery).toEqual(old.delivery);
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
    for (const item of next.items)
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
      'feta',
    ]);
    expect(plan.changes).toContain(
      "Pizza Sandwich toppings: the poster's 19, then Feta (kept) (no longer offered: Chicken, Seasoning)",
    );
    expect(plan.document.items.find((i) => i.id === 'sandwich_ham')?.modifierGroupIds).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'sandwich_extras',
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
    expect(live?.document.delivery).toEqual(old.delivery);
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
