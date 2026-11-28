import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  BYO_PAN_RECIPE_KEY,
  BYO_RECIPE_KEY,
  kitchenAmounts,
  type CartLine,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenu,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { applyIngredientList } from '../src/production/ingredient-list';
import {
  listRecipes,
  loadRecipePortions,
  loadRecipeTable,
} from '../src/production/recipe-portions';

/**
 * Q-115, owner 2026-11-28: the SP-1 ingredient list gives the build-your-own weights, regular
 * and pan. These run the owner's real file over the shop's real recipe file and menu.
 */
const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');
const ingredientList = read('docs/discovery/ingredient-list-2026-11-28.csv');
const recipeFile = read('docs/discovery/recipe-database-2026-11-11.csv');
const menu = cassidysMenu('loc_ingredients');

const base = testDatabaseBaseUrl();

describe.skipIf(!base)('loading the owner’s ingredient list on PostgreSQL', () => {
  let db: Db;
  const loc = systemIdGen.next();
  const clock = fakeClock('2026-11-28T18:00:00.000Z');
  const deps = { clock, idGen: systemIdGen };
  const run = (apply: boolean, csv = ingredientList) =>
    applyIngredientList(db, loc, { csv, apply, actorId: null }, deps);
  const stored = async (recipeKey: string, ingredientKey: string, sizeKey: string) =>
    (await listRecipes(db, loc))
      .find((r) => r.recipeKey === recipeKey)
      ?.rows.find((r) => r.ingredientKey === ingredientKey && r.sizeKey === sizeKey)?.milliOunces;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_ingredient_list'),
      max: 4,
    });
    await resetAndMigrate(db);
    await sql`insert into locations(id,slug,name,timezone,business_day_cutoff,currency,settings) values(${loc},${loc},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('refuses before the shop has a published menu', async () => {
    await expect(run(false)).rejects.toThrow(/published menu/);
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(loc, cassidysMenuInput(loc), { updatedBy: null });
    await menus.publish(loc);
    await loadRecipePortions(db, { locationId: loc, csv: recipeFile, menu });
  });

  it('a dry run lists every change and writes nothing', async () => {
    const before = await listRecipes(db, loc);
    const plan = await run(false);
    expect(plan.applied).toBe(false);
    expect(plan.bad).toEqual([]);
    expect(plan.unmatched).toEqual([]);
    // Thirteen toppings, one heart-shaped row each: the menu sells no heart-shaped pizza.
    expect(plan.skipped).toHaveLength(13);
    const change = (recipeKey: string, ingredientKey: string, sizeKey: string) =>
      plan.changes.find(
        (c) =>
          c.recipeKey === recipeKey && c.ingredientKey === ingredientKey && c.sizeKey === sizeKey,
      );
    // No build-your-own bacon weight before (owner note 10); 4 oz on a large now.
    expect(change(BYO_RECIPE_KEY, 'bacon', 'large')).toMatchObject({
      beforeMilli: null,
      afterMilli: 4000,
    });
    // The recipe file said 4.5 oz of pepperoni on a large; the ingredient list says 4.
    expect(change(BYO_RECIPE_KEY, 'pepperoni', 'large')).toMatchObject({
      beforeMilli: 4500,
      afterMilli: 4000,
    });
    expect(change(BYO_PAN_RECIPE_KEY, 'bacon', 'large')).toMatchObject({
      beforeMilli: null,
      afterMilli: 3500,
    });
    // Same weight in both files: not a change.
    expect(change(BYO_RECIPE_KEY, 'mushroom', 'large')).toBeUndefined();
    expect(plan.unchanged).toBeGreaterThan(0);
    expect(await listRecipes(db, loc)).toEqual(before);
  });

  it('applying it stores regular and pan weights and keeps the base', async () => {
    const result = await run(true);
    expect(result.applied).toBe(true);
    expect(await stored(BYO_RECIPE_KEY, 'bacon', 'large')).toBe(4000);
    expect(await stored(BYO_RECIPE_KEY, 'artichoke_hearts', 'xlarge')).toBe(5500);
    expect(await stored(BYO_RECIPE_KEY, 'chicken', 'personal')).toBe(1000);
    expect(await stored(BYO_PAN_RECIPE_KEY, 'bacon', 'large')).toBe(3500);
    expect(await stored(BYO_PAN_RECIPE_KEY, 'mushroom', 'medium')).toBe(3000);
    // The base of every build-your-own pizza is untouched.
    expect(await stored(BYO_RECIPE_KEY, 'Dough', 'large')).toBe(21000);
    const audits = await db
      .selectFrom('audit_logs')
      .select(['target_id'])
      .where('location_id', '=', loc)
      .where('action', '=', 'RECIPE_AMOUNTS_SAVED')
      .execute();
    expect(audits.map((a) => a.target_id).sort()).toEqual([BYO_RECIPE_KEY, BYO_PAN_RECIPE_KEY]);
  });

  it('the kitchen ticket: bacon on a large is 4 oz, on a large pan 3.5 oz, a pan half 1.75 oz', async () => {
    const table = await loadRecipeTable(db, loc);
    const mod = (modifierId: string, portion: 'WHOLE' | 'LEFT' = 'WHOLE') =>
      ({ modifierId, action: 'ADD', portion, quantity: 1 }) as CartLine['modifiers'][number];
    const bacon = (modifiers: CartLine['modifiers'], portion: 'WHOLE' | 'LEFT' = 'WHOLE') =>
      kitchenAmounts({
        menu,
        table,
        sizeKey: 'large',
        line: { itemId: 'pizza_cheese', modifiers },
        kitchenModifiers: [{ label: 'Bacon', portion, action: 'ADD' }],
      })?.modifiers;
    expect(bacon([mod('bacon')])).toEqual([4000]);
    expect(bacon([mod('crust_pan'), mod('bacon')])).toEqual([3500]);
    expect(bacon([mod('crust_pan'), mod('bacon', 'LEFT')], 'LEFT')).toEqual([1750]);
  });

  it('applying it again changes nothing', async () => {
    const again = await run(true);
    expect(again.changes).toEqual([]);
    expect(again.applied).toBe(false);
  });

  it('a row it cannot match stops the whole load: nothing is written', async () => {
    const before = await listRecipes(db, loc);
    const header = ingredientList.split(/\r?\n/)[0] ?? '';
    const csv = [
      header,
      'BACON,PIZZA,15,False,,BACON,BACON,BACON,0,True,False,,False,LARGE,False,LPT,9.000,LPT,3.500,Unit,1,x.jpeg',
      'TRUFFLE,PIZZA,99,False,,T,T,T,0,True,False,,False,LARGE,False,LPT,1.000,LPT,1.000,OZ,1,x.jpeg',
    ].join('\n');
    const result = await run(true, csv);
    expect(result.applied).toBe(false);
    expect(result.unmatched).toEqual([expect.objectContaining({ line: 3, ingredient: 'TRUFFLE' })]);
    expect(await listRecipes(db, loc)).toEqual(before);
  });

  it('ten toppings still have no build-your-own weight (Q-115 stays open for them)', async () => {
    const table = await loadRecipeTable(db, loc);
    const toppings = menu.modifierGroups.find((g) => g.id === 'toppings')?.modifierIds ?? [];
    const missing = toppings.filter((id) =>
      ['xlarge', 'large', 'medium', 'small', 'personal'].every(
        (size) => table.amount(BYO_RECIPE_KEY, id, size) === undefined,
      ),
    );
    // Q-115's list less the seven the ingredient list covers (Salami, Linguica, Ham, Bacon,
    // Chicken, Artichoke Hearts, Tomatoes).
    expect(missing).toEqual([
      'chorizo',
      'bell_pepper',
      'garlic',
      'anchovies',
      'zucchini',
      'white_onion',
      'red_onion',
      'seasoning',
      'strawberries',
      'cream_cheese',
    ]);
  });
});
