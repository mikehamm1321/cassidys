import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  EMPTY_RECIPE_VERSION,
  MenuDocumentSchema,
  kitchenAmounts,
  type RecipeAdminRecipe,
  type RecipeIngredientEdit,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import {
  RecipeAdminError,
  listRecipes,
  loadRecipeTable,
  recipeVersion,
  replaceRecipe,
  validateRecipeEdit,
} from '../src/production/recipe-portions';

const menu = MenuDocumentSchema.parse(placeholderMenuInput('loc_recipes'));
const row = (
  ingredientKey: string,
  sizeKey: string,
  position: number,
  milliOunces: number,
  recipeKey = 'pizza_combination',
) => ({ recipeKey, ingredientKey, sizeKey, position, milliOunces });

describe('checking a recipe edit against the published menu (wave 15)', () => {
  const check = (recipeKey: string, ingredients: RecipeIngredientEdit[]) =>
    validateRecipeEdit(menu, recipeKey, ingredients).map((i) => `${i.path}: ${i.message}`);

  it('accepts toppings by id, plain base names, and the item own sizes', () => {
    expect(
      check('pizza_combination', [
        { ingredientKey: 'Dough', amounts: { small: 11000, xlarge: 27000 } },
        { ingredientKey: 'Pizza Sauce', amounts: { large: 6000 } },
        { ingredientKey: 'pepperoni', amounts: { large: 1500 } },
      ]),
    ).toEqual([]);
    expect(check('breadsticks', [{ ingredientKey: 'Dough', amounts: { regular: 16000 } }])).toEqual(
      [],
    );
    // Build your own takes any pizza size on the menu.
    expect(check('byo', [{ ingredientKey: 'jalapeno', amounts: { xlarge: 6000 } }])).toEqual([]);
    expect(check('pizza_combination', [])).toEqual([]);
  });

  it('refuses a recipe that is not on the menu', () => {
    expect(check('pizza_mystery', [])).toEqual([
      'recipeKey: "pizza_mystery" is not an item on the published menu. If it is new, publish the menu first.',
    ]);
  });

  it('refuses a size the item does not have, naming the row', () => {
    expect(
      check('pizza_cheese_gf', [
        { ingredientKey: 'Cheese', amounts: { medium: 3000 } },
        { ingredientKey: 'pepperoni', amounts: { large: 1500, medium: 1000 } },
      ]),
    ).toEqual([
      'ingredients.1.amounts.large: Row 2 (Pepperoni): Gluten-Free Pizza has no size "large" on the published menu.',
    ]);
    expect(check('breadsticks', [{ ingredientKey: 'Dough', amounts: { large: 1 } }])).toEqual([
      'ingredients.0.amounts.large: Row 1 (Dough): Breadsticks has no size "large" on the published menu.',
    ]);
    expect(check('byo', [{ ingredientKey: 'Cheese', amounts: { regular: 1 } }])).toEqual([
      'ingredients.0.amounts.regular: Row 1 (Cheese): no pizza on the published menu has the size "regular".',
    ]);
  });

  it('refuses an ingredient twice, whatever its capitals', () => {
    expect(
      check('pizza_combination', [
        { ingredientKey: 'Cheese', amounts: { large: 1 } },
        { ingredientKey: 'pepperoni', amounts: { large: 1 } },
        { ingredientKey: 'cheese', amounts: { small: 1 } },
        { ingredientKey: 'pepperoni', amounts: { small: 1 } },
      ]),
    ).toEqual([
      'ingredients.2.ingredientKey: Row 3 (cheese): already in row 1. List each ingredient once.',
      'ingredients.3.ingredientKey: Row 4 (Pepperoni): already in row 2. List each ingredient once.',
    ]);
  });

  it('refuses a name that is neither a topping on the menu nor a plain base name', () => {
    expect(check('byo', [{ ingredientKey: 'pc_bacon', amounts: { large: 1 } }])).toEqual([
      'ingredients.0.ingredientKey: Row 1 (pc_bacon): not a topping on the published menu, and a base ingredient name may only have letters, digits and spaces (at most 60 characters).',
    ]);
    expect(check('byo', [{ ingredientKey: 'B'.repeat(61), amounts: { large: 1 } }])).toHaveLength(
      1,
    );
    expect(check('byo', [{ ingredientKey: 'B'.repeat(60), amounts: { large: 1 } }])).toEqual([]);
  });
});

describe('recipe version', () => {
  it('is the same for the same rows in any order, and changes with any row', () => {
    const rows = [row('Cheese', 'large', 0, 3000), row('pepperoni', 'large', 1, 5000)];
    const v = recipeVersion('pizza_combination', rows);
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(recipeVersion('pizza_combination', [...rows].reverse())).toBe(v);
    expect(
      recipeVersion('pizza_combination', [rows[0]!, row('pepperoni', 'large', 1, 5001)]),
    ).not.toBe(v);
    expect(
      recipeVersion('pizza_combination', [rows[0]!, row('pepperoni', 'small', 1, 5000)]),
    ).not.toBe(v);
    expect(
      recipeVersion('pizza_combination', [
        row('Cheese', 'large', 1, 3000),
        row('pepperoni', 'large', 0, 5000),
      ]),
    ).not.toBe(v);
    expect(recipeVersion('pizza_veggie', rows)).not.toBe(v);
    // An empty recipe has the fixed version a screen starts a new recipe from.
    expect(recipeVersion('byo', [])).toBe(EMPTY_RECIPE_VERSION);
    expect(recipeVersion('pizza_veggie', [])).toBe(EMPTY_RECIPE_VERSION);
    expect(v).not.toBe(EMPTY_RECIPE_VERSION);
  });
});

const base = testDatabaseBaseUrl();

describe.skipIf(!base)('replacing one recipe on PostgreSQL', () => {
  let db: Db;
  const loc = systemIdGen.next();
  const other = systemIdGen.next();
  const clock = fakeClock('2026-11-13T18:00:00.000Z');
  const deps = { clock, idGen: systemIdGen };
  let actor: string;
  const save = (
    recipeKey: string,
    expectedVersion: string,
    ingredients: RecipeIngredientEdit[],
    locationId = loc,
  ) =>
    replaceRecipe(
      db,
      locationId,
      { recipeKey, expectedVersion, ingredients, actorId: actor, requestId: 'req-1' },
      deps,
    );
  const empty = (key: string) => recipeVersion(key, []);
  const find = async (key: string, locationId = loc): Promise<RecipeAdminRecipe | undefined> =>
    (await listRecipes(db, locationId)).find((r) => r.recipeKey === key);
  const kind = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (error) {
      return error instanceof RecipeAdminError ? error.kind : String(error);
    }
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_recipe_admin'),
      max: 6,
    });
    await resetAndMigrate(db);
    for (const id of [loc, other])
      await sql`insert into locations(id,slug,name,timezone,business_day_cutoff,currency,settings) values(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
    // audit_logs.actor_employee_id has no foreign key: a synthetic id is enough here.
    actor = systemIdGen.next();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('refuses before the shop has published a menu', async () => {
    expect(await kind(save('byo', empty('byo'), []))).toBe('MENU_NOT_PUBLISHED');
    const menus = new MenuStore(db, clock, systemIdGen);
    for (const id of [loc, other]) {
      await menus.saveDraft(id, placeholderMenuInput(id), { updatedBy: null });
      await menus.publish(id);
    }
  });

  it('stores a recipe in display order and answers it with its version', async () => {
    const saved = await save('pizza_combination', empty('pizza_combination'), [
      { ingredientKey: 'Cheese', amounts: { large: 3000, small: 1500 } },
      { ingredientKey: 'pepperoni', amounts: { large: 5000 } },
    ]);
    expect(saved.rows).toEqual([
      row('Cheese', 'large', 0, 3000),
      row('Cheese', 'small', 0, 1500),
      row('pepperoni', 'large', 1, 5000),
    ]);
    expect(saved.version).toBe(recipeVersion('pizza_combination', saved.rows));
    expect(await find('pizza_combination')).toEqual(saved);
  });

  it('replaces one recipe and leaves every other recipe and location untouched', async () => {
    const byo = await save('byo', empty('byo'), [
      { ingredientKey: 'Cheese', amounts: { large: 6000 } },
      { ingredientKey: 'jalapeno', amounts: { large: 5000, xlarge: 6000 } },
    ]);
    const elsewhere = await save(
      'pizza_combination',
      empty('pizza_combination'),
      [{ ingredientKey: 'Dough', amounts: { large: 21000 } }],
      other,
    );
    const combo = await find('pizza_combination');
    const next = await save('pizza_combination', combo!.version, [
      { ingredientKey: 'pepperoni', amounts: { large: 4500, xlarge: 5500 } },
      { ingredientKey: 'Cheese', amounts: { large: 3250 } },
      { ingredientKey: 'mushroom', amounts: { medium: 1250 } },
    ]);
    expect(next.rows).toEqual([
      row('pepperoni', 'large', 0, 4500),
      row('pepperoni', 'xlarge', 0, 5500),
      row('Cheese', 'large', 1, 3250),
      row('mushroom', 'medium', 2, 1250),
    ]);
    expect(await find('byo')).toEqual(byo);
    expect(await find('pizza_combination', other)).toEqual(elsewhere);
  });

  it('an empty list removes the recipe amounts', async () => {
    const veggie = await save('pizza_veggie', empty('pizza_veggie'), [
      { ingredientKey: 'mushroom', amounts: { large: 2000 } },
    ]);
    const emptied = await save('pizza_veggie', veggie.version, []);
    expect(emptied).toEqual({
      recipeKey: 'pizza_veggie',
      version: empty('pizza_veggie'),
      rows: [],
    });
    expect(await find('pizza_veggie')).toBeUndefined();
    expect((await loadRecipeTable(db, loc)).ingredients('pizza_veggie', 'large')).toEqual([]);
  });

  it('refuses a stale version and changes nothing', async () => {
    const before = await find('pizza_combination');
    const stale = save('pizza_combination', empty('pizza_combination'), []);
    await expect(stale).rejects.toMatchObject({
      kind: 'VERSION_CONFLICT',
      actualVersion: before!.version,
    });
    expect(await find('pizza_combination')).toEqual(before);
  });

  it('refuses an invalid edit with every problem and changes nothing', async () => {
    const before = await find('pizza_combination');
    const bad = save('pizza_combination', before!.version, [
      { ingredientKey: 'Cheese', amounts: { jumbo: 1 } },
      { ingredientKey: 'cheese', amounts: { large: 1 } },
    ]);
    await expect(bad).rejects.toMatchObject({ kind: 'INVALID' });
    const error = (await bad.catch((e: unknown) => e)) as RecipeAdminError;
    expect(error.issues.map((i) => i.path)).toEqual([
      'ingredients.0.amounts.jumbo',
      'ingredients.1.ingredientKey',
    ]);
    expect(await find('pizza_combination')).toEqual(before);
  });

  it('of two saves from the same version at once, exactly one wins', async () => {
    const start = await save('pizza_hawaiian', empty('pizza_hawaiian'), [
      { ingredientKey: 'ham', amounts: { large: 4000 } },
    ]);
    const a = [{ ingredientKey: 'ham', amounts: { large: 4100 } }];
    const b = [{ ingredientKey: 'pineapple', amounts: { large: 3000 } }];
    const results = await Promise.all([
      kind(save('pizza_hawaiian', start.version, a)),
      kind(save('pizza_hawaiian', start.version, b)),
    ]);
    expect([...results].sort()).toEqual(['VERSION_CONFLICT', 'ok']);
    const stored = await find('pizza_hawaiian');
    const winner = results[0] === 'ok' ? a : b;
    expect(stored?.rows.map((r) => [r.ingredientKey, r.milliOunces])).toEqual([
      [winner[0]!.ingredientKey, winner[0]!.amounts.large],
    ]);
  });

  it('writes one audit entry per save: who, which recipe, ingredients before and after', async () => {
    // The audit log is append-only: look only at entries after this point.
    const since = clock.advance(60_000).now();
    const before = await find('pizza_combination');
    await save('pizza_combination', before!.version, [
      { ingredientKey: 'Cheese', amounts: { large: 3000 } },
    ]);
    const entries = () =>
      db
        .selectFrom('audit_logs')
        .selectAll()
        .where('location_id', '=', loc)
        .where('occurred_at', '>=', since)
        .execute();
    const audits = await entries();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'RECIPE_AMOUNTS_SAVED',
      actor_employee_id: actor,
      target_type: 'recipe',
      target_id: 'pizza_combination',
      request_id: 'req-1',
    });
    expect(audits[0]?.details).toMatchObject({
      recipeKey: 'pizza_combination',
      ingredientsBefore: 3,
      ingredientsAfter: 1,
    });
    // A refused save writes nothing.
    await save('pizza_combination', empty('pizza_combination'), []).catch(() => undefined);
    expect(await entries()).toHaveLength(1);
  });

  it('the kitchen order built after a save carries the new amounts', async () => {
    const before = await find('pizza_combination');
    await save('pizza_combination', before!.version, [
      { ingredientKey: 'Cheese', amounts: { large: 3500 } },
      { ingredientKey: 'pepperoni', amounts: { large: 4750 } },
    ]);
    const table = await loadRecipeTable(db, loc);
    const amounts = kitchenAmounts({
      menu,
      table,
      line: { itemId: 'pizza_combination', modifiers: [] },
      sizeKey: 'large',
      kitchenModifiers: [],
    });
    expect(amounts?.recipe.slice(0, 2)).toEqual([
      { portion: 'WHOLE', label: 'Cheese', milliOunces: 3500 },
      { portion: 'WHOLE', label: 'Pepperoni', milliOunces: 4750 },
    ]);
  });
});
