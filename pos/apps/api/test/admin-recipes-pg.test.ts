import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  RecipeAdminListResponseSchema,
  ReplaceRecipeResponseSchema,
  kitchenAmounts,
  type RecipeAdminRecipe,
} from '@cassidys/contracts';
import {
  MenuStore,
  createDb,
  loadRecipeTable,
  recipeVersion,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping admin recipe route tests');
}

interface ErrorBody {
  error: {
    code: string;
    message: string;
    path?: string;
    details?: {
      permission?: string;
      actualVersion?: string;
      issues?: { path: string; message: string }[];
    };
  };
}
type Who = 'owner' | 'manager' | 'cashier';

describe.skipIf(baseUrl === undefined)('admin recipe routes against Postgres (wave 15)', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  const clock = fakeClock('2026-11-13T18:00:00.000Z');
  const locationId = systemIdGen.next();
  let n = 0;
  const key = () => `recipe-${String(++n)}`;
  const empty = (recipeKey: string) => recipeVersion(recipeKey, []);

  const put = (
    recipeKey: string,
    payload: unknown,
    who: Who = 'manager',
    idem: string | null = key(),
  ) =>
    app.inject({
      method: 'PUT',
      url: `/v1/admin/recipes/${recipeKey}`,
      headers: { ...staff[who].headers, ...(idem === null ? {} : { 'idempotency-key': idem }) },
      payload: payload as object,
    });
  const list = async (who: Who = 'manager') => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/admin/recipes',
      headers: staff[who].headers,
    });
    expect(res.statusCode, res.body).toBe(200);
    return RecipeAdminListResponseSchema.parse(res.json()).recipes;
  };
  const find = async (recipeKey: string): Promise<RecipeAdminRecipe | undefined> =>
    (await list()).find((r) => r.recipeKey === recipeKey);
  const saved = async (recipeKey: string, payload: unknown) => {
    const res = await put(recipeKey, payload);
    expect(res.statusCode, res.body).toBe(200);
    return ReplaceRecipeResponseSchema.parse(res.json());
  };
  const audits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('action', '=', 'RECIPE_AMOUNTS_SAVED')
      .execute();

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_admin_recipes');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-api-recipes-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'admin_recipes',
        name: 'Admin Recipes',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'admin_recipes',
        SESSION_IDLE_SECONDS: '3600',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs a signed-in employee; a cashier may look but not save', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/admin/recipes' })).statusCode).toBe(401);
    expect(await list('cashier')).toEqual([]);
    const cashier = await put('byo', { expectedVersion: empty('byo'), ingredients: [] }, 'cashier');
    expect(cashier.statusCode).toBe(403);
    expect(cashier.json<ErrorBody>().error).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'MENU_EDIT' },
    });
    expect(await audits()).toEqual([]);
  });

  it('needs an idempotency key and a strict body with integer amounts', async () => {
    const body = { expectedVersion: empty('byo'), ingredients: [] };
    expect((await put('byo', body, 'manager', null)).statusCode).toBe(400);
    const bad = async (payload: unknown) => {
      const res = await put('byo', payload);
      expect(res.statusCode, res.body).toBe(400);
    };
    await bad({ ...body, extra: true });
    await bad({ ...body, ingredients: [{ ingredientKey: 'Cheese', amounts: { large: 0.75 } }] });
    await bad({ ...body, ingredients: [{ ingredientKey: 'Cheese', amounts: { large: 0 } }] });
    await bad({ ...body, ingredients: [{ ingredientKey: 'Cheese', amounts: { large: 999_001 } }] });
    await bad({ ...body, ingredients: [{ ingredientKey: 'Cheese', amounts: {} }] });
    await bad({ ingredients: [] });
    expect((await put('Not A Key', body)).statusCode).toBe(400);
  });

  it('answers 409 MENU_NOT_PUBLISHED before a menu is published', async () => {
    const res = await put('byo', { expectedVersion: empty('byo'), ingredients: [] });
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('MENU_NOT_PUBLISHED');
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
  });

  it('saves one recipe, lists it, and leaves every other recipe untouched', async () => {
    const byo = await saved('byo', {
      expectedVersion: empty('byo'),
      ingredients: [
        { ingredientKey: 'Dough', amounts: { large: 21000 } },
        { ingredientKey: 'Cheese', amounts: { large: 6000, small: 3000 } },
      ],
    });
    const combo = await saved('pizza_combination', {
      expectedVersion: empty('pizza_combination'),
      ingredients: [
        { ingredientKey: 'Cheese', amounts: { large: 3000 } },
        { ingredientKey: 'pepperoni', amounts: { large: 5000, xlarge: 6000 } },
      ],
    });
    expect(combo.rows.map((r) => [r.ingredientKey, r.sizeKey, r.position, r.milliOunces])).toEqual([
      ['Cheese', 'large', 0, 3000],
      ['pepperoni', 'large', 1, 5000],
      ['pepperoni', 'xlarge', 1, 6000],
    ]);
    const replaced = await saved('pizza_combination', {
      expectedVersion: combo.version,
      ingredients: [{ ingredientKey: 'mushroom', amounts: { medium: 1250 } }],
    });
    expect(replaced.rows).toEqual([
      {
        recipeKey: 'pizza_combination',
        ingredientKey: 'mushroom',
        sizeKey: 'medium',
        position: 0,
        milliOunces: 1250,
      },
    ]);
    expect(await list()).toEqual([byo, replaced]);
  });

  it('an empty list removes the recipe', async () => {
    const before = await find('pizza_combination');
    const emptied = await saved('pizza_combination', {
      expectedVersion: before!.version,
      ingredients: [],
    });
    expect(emptied).toEqual({
      recipeKey: 'pizza_combination',
      version: empty('pizza_combination'),
      rows: [],
    });
    expect(await find('pizza_combination')).toBeUndefined();
    expect(await find('byo')).toBeDefined();
  });

  it('refuses each invalid edit with the row and the reason', async () => {
    const refused = async (recipeKey: string, ingredients: unknown[]) => {
      const res = await put(recipeKey, { expectedVersion: empty(recipeKey), ingredients });
      expect(res.statusCode, res.body).toBe(422);
      const error = res.json<ErrorBody>().error;
      expect(error.code).toBe('RECIPE_INVALID');
      return (error.details?.issues ?? []).map((i) => i.message);
    };
    expect(await refused('pizza_mystery', [])).toEqual([
      '"pizza_mystery" is not an item on the published menu. If it is new, publish the menu first.',
    ]);
    expect(
      await refused('pizza_cheese_gf', [{ ingredientKey: 'Cheese', amounts: { large: 3000 } }]),
    ).toEqual(['Row 1 (Cheese): Gluten-Free Pizza has no size "large" on the published menu.']);
    expect(
      await refused('breadsticks', [{ ingredientKey: 'Dough', amounts: { small: 3000 } }]),
    ).toEqual(['Row 1 (Dough): Breadsticks has no size "small" on the published menu.']);
    expect(
      await refused('pizza_veggie', [
        { ingredientKey: 'mushroom', amounts: { large: 1 } },
        { ingredientKey: 'mushroom', amounts: { small: 1 } },
      ]),
    ).toEqual(['Row 2 (Mushroom): already in row 1. List each ingredient once.']);
    expect(
      await refused('pizza_veggie', [{ ingredientKey: 'crust_thinx', amounts: { large: 1 } }]),
    ).toEqual([
      'Row 1 (crust_thinx): not a topping on the published menu, and a base ingredient name may only have letters, digits and spaces (at most 60 characters).',
    ]);
    // A single-size item stores its amount as `regular`.
    const sticks = await saved('breadsticks', {
      expectedVersion: empty('breadsticks'),
      ingredients: [{ ingredientKey: 'Dough', amounts: { regular: 16000 } }],
    });
    expect(sticks.rows[0]?.sizeKey).toBe('regular');
  });

  it('answers 409 RECIPE_VERSION_CONFLICT on a stale version and keeps the stored recipe', async () => {
    const before = await find('byo');
    const res = await put('byo', { expectedVersion: empty('byo'), ingredients: [] });
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({
      code: 'RECIPE_VERSION_CONFLICT',
      message: 'Someone else changed this recipe. Reload to see their changes.',
      details: { actualVersion: before!.version },
    });
    expect(await find('byo')).toEqual(before);
  });

  it('of two saves at once from the same version, exactly one wins', async () => {
    const start = await saved('pizza_hawaiian', {
      expectedVersion: empty('pizza_hawaiian'),
      ingredients: [{ ingredientKey: 'ham', amounts: { large: 4000 } }],
    });
    const [a, b] = await Promise.all([
      put(
        'pizza_hawaiian',
        {
          expectedVersion: start.version,
          ingredients: [{ ingredientKey: 'ham', amounts: { large: 4100 } }],
        },
        'manager',
      ),
      put(
        'pizza_hawaiian',
        {
          expectedVersion: start.version,
          ingredients: [{ ingredientKey: 'pineapple', amounts: { large: 3000 } }],
        },
        'owner',
      ),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const winner = a.statusCode === 200 ? a : b;
    expect(await find('pizza_hawaiian')).toEqual(winner.json());
  });

  it('replays a repeated save with the same key and writes one audit entry', async () => {
    const before = await find('byo');
    const auditsBefore = (await audits()).length;
    const payload = {
      expectedVersion: before!.version,
      ingredients: [{ ingredientKey: 'Cheese', amounts: { large: 6500 } }],
    };
    const first = await put('byo', payload, 'manager', 'recipe-replay');
    const again = await put('byo', payload, 'manager', 'recipe-replay');
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    const after = await audits();
    expect(after).toHaveLength(auditsBefore + 1);
    expect(after.at(-1)).toMatchObject({
      actor_employee_id: staff.manager.employeeId,
      device_id: staff.deviceId,
      target_type: 'recipe',
      target_id: 'byo',
    });
    expect(after.at(-1)?.details).toMatchObject({
      recipeKey: 'byo',
      ingredientsBefore: 2,
      ingredientsAfter: 1,
    });
  });

  it('the kitchen order built after a save carries the new amounts', async () => {
    const before = await find('pizza_veggie');
    await saved('pizza_veggie', {
      expectedVersion: before?.version ?? empty('pizza_veggie'),
      ingredients: [
        { ingredientKey: 'Cheese', amounts: { large: 3250 } },
        { ingredientKey: 'mushroom', amounts: { large: 1750 } },
      ],
    });
    const menu = MenuDocumentSchema.parse(placeholderMenuInput(locationId));
    const amounts = kitchenAmounts({
      menu,
      table: await loadRecipeTable(db, locationId),
      line: { itemId: 'pizza_veggie', modifiers: [] },
      sizeKey: 'large',
      kitchenModifiers: [],
    });
    expect(amounts?.recipe.slice(0, 2)).toEqual([
      { portion: 'WHOLE', label: 'Cheese', milliOunces: 3250 },
      { portion: 'WHOLE', label: 'MUSH', milliOunces: 1750 },
    ]);
  });
});
