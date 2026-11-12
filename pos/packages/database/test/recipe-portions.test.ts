import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { MenuDocumentSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { cassidysMenu, ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { loadRecipePortions, loadRecipeTable } from '../src/production/recipe-portions';

const base = testDatabaseBaseUrl();
const menu = MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));
const csv = [
  'RECIPE DATABASE,,,,,,,,,,,,,',
  'Pizza,Ingredient,XL (oz),L (oz),M (oz),S (oz),P (oz),Cost/oz,XL $,L $,M$,S $,P $,Check',
  'Combination,Dough,27,21,15,11,5,0.04,1.15,0.90,0.64,0.47,0.21,',
  'Combination,Pepperoni,1.75,1.5,1,0.75,0.35,0.30,0.52,0.45,0.30,0.22,0.10,',
  'Hawaiian,Pork Roll,5,4,3,2,1,0.22,1.08,0.87,0.65,0.43,0.22,',
  'BYO,Jalapeño,6,5,4,3,1,0.06,0.37,0.32,0.25,0.19,0.06,',
  'Italian,Garlic,1,0.75,0.5,0.35,0.25,0.1,0,0,0,0,0,',
  'Twists,Garlic,,0.375,,0.185,,0.1,0,0,0,0,0,',
  'Breadsticks,Dough,16,,,,,0.1,0,0,0,0,0,',
  'Garlic Bread w/cheese,Bread,1,,,,,0.75,0,0,0,0,0,',
  'Mystery Pizza,Cheese,1,1,1,1,1,0.1,0,0,0,0,0,',
  'Combination,Pepperoni,2,2,2,2,2,0.30,0,0,0,0,0,',
].join('\n');

describe.skipIf(!base)('recipe portions loader', () => {
  let db: Db;
  const loc = systemIdGen.next(),
    other = systemIdGen.next();
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_recipe_portions'),
    });
    await resetAndMigrate(db);
    for (const id of [loc, other])
      await sql`insert into locations(id,slug,name,timezone,business_day_cutoff,currency,settings) values(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('loads matched rows, lists the rest and stores no cost', async () => {
    const result = await loadRecipePortions(db, { locationId: loc, csv, menu });
    expect(result.rowsLoaded).toBe(7);
    expect(result.unmatched.map((u) => `${u.pizza}/${u.ingredient}: ${u.reason}`)).toEqual([
      'Garlic Bread w/cheese/Bread: no menu item with this name',
      'Mystery Pizza/Cheese: no menu item with this name',
      'Combination/Pepperoni: this ingredient is listed twice for the pizza',
    ]);
    expect(result.renamed.map((r) => `${r.pizza} > ${r.menuName}`).sort()).toEqual([
      'Breadsticks > Bread Sticks',
      'Italian > Italian Delight',
      'Twists > Garlic Twists',
    ]);
    const table = await loadRecipeTable(db, loc);
    expect(table.amount('pizza_combination', 'pepperoni', 'large')).toBe(1500);
    expect(table.amount('pizza_combination', 'Dough', 'xlarge')).toBe(27000);
    // Pork Roll is the menu's Ham; Jalapeno keeps its accent-free id; BYO is its own key.
    expect(table.amount('pizza_hawaiian', 'ham', 'personal')).toBe(1000);
    expect(table.amount('byo', 'jalapeno', 'small')).toBe(3000);
    // Twists exist in Large and Small only; Breadsticks has one size.
    expect(table.amount('garlic_twists', 'garlic', 'large')).toBe(375);
    expect(table.amount('garlic_twists', 'garlic', 'xlarge')).toBeUndefined();
    expect(table.amount('breadsticks', 'Dough', 'regular')).toBe(16000);
    expect(table.ingredients('pizza_combination', 'large').map((i) => i.ingredientKey)).toEqual([
      'Dough',
      'pepperoni',
    ]);
    const columns = await sql<{
      column_name: string;
    }>`select column_name from information_schema.columns where table_name = 'recipe_portions'`.execute(
      db,
    );
    expect(columns.rows.map((c) => c.column_name).sort()).toEqual([
      'ingredient_key',
      'location_id',
      'milli_ounces',
      'position',
      'recipe_key',
      'size_key',
    ]);
  });

  it('replaces this location in one transaction and leaves another location alone', async () => {
    await loadRecipePortions(db, { locationId: other, csv, menu });
    const before = (await loadRecipeTable(db, other)).size;
    await loadRecipePortions(db, {
      locationId: loc,
      csv: 'Pizza,Ingredient,XL (oz)\nHawaiian,Pineapple,6',
      menu,
    });
    const mine = await loadRecipeTable(db, loc);
    expect(mine.size).toBe(1);
    expect(mine.amount('pizza_hawaiian', 'pineapple', 'xlarge')).toBe(6000);
    expect(mine.amount('pizza_combination', 'pepperoni', 'large')).toBeUndefined();
    expect((await loadRecipeTable(db, other)).size).toBe(before);
  });

  it('a file that fails to store leaves the earlier recipes in place', async () => {
    const good = (await loadRecipeTable(db, loc)).size;
    await expect(loadRecipePortions(db, { locationId: 'not-a-uuid', csv, menu })).rejects.toThrow();
    expect((await loadRecipeTable(db, loc)).size).toBe(good);
  });

  it('reads the owner file: only ounces, nothing guessed', async () => {
    const file = new URL('../../../docs/discovery/recipe-database-2026-11-11.csv', import.meta.url);
    const result = await loadRecipePortions(db, {
      locationId: other,
      csv: readFileSync(file, 'utf8'),
      menu,
    });
    expect(result.unmatched.map((u) => `${u.pizza}/${u.ingredient}`)).toEqual([
      'Garlic Bread w/cheese/Bread',
      'Garlic Bread w/cheese/Garlic Spread',
      'Garlic Bread w/cheese/Cheese',
    ]);
    expect(result.rowsLoaded).toBeGreaterThan(150);
    const table = await loadRecipeTable(db, other);
    expect(table.amount('pizza_italian_delight', 'pepperoni', 'xlarge')).toBe(4500);
    expect(table.amount('byo', 'pepperoni', 'xlarge')).toBe(5500);
    // Owner, 2026-11-11: the Pesto Chicken's forced bacon, same ounces as the Bacon Supreme.
    expect(table.amount('pizza_pesto_chicken', 'pc_bacon', 'large')).toBe(3250);
    expect(table.amount('pizza_pesto_chicken', 'bacon', 'large')).toBeUndefined();
    // Owner, 2026-11-11: the BBQ was reformulated with bacon.
    expect(table.amount('pizza_bbq', 'bacon', 'large')).toBe(3250);
  });
});
