import { describe, expect, it } from 'vitest';
import {
  RECIPE_MAX_MILLI_OUNCES,
  RecipeAdminListResponseSchema,
  RecipeAdminParamsSchema,
  ReplaceRecipeRequestSchema,
} from '../src/recipe-admin';

const VERSION = 'a'.repeat(64);
const body = (ingredients: unknown, extra: Record<string, unknown> = {}) => ({
  expectedVersion: VERSION,
  ingredients,
  ...extra,
});
const ok = (value: unknown) => ReplaceRecipeRequestSchema.safeParse(value).success;

describe('recipe admin contract (wave 15)', () => {
  it('accepts a recipe in display order with integer thousandths per size', () => {
    const parsed = ReplaceRecipeRequestSchema.parse(
      body([
        { ingredientKey: 'Dough', amounts: { large: 21000, small: 11000 } },
        { ingredientKey: 'Pizza Sauce', amounts: { large: 6000 } },
        { ingredientKey: 'green_pepper', amounts: { large: 750 } },
      ]),
    );
    expect(parsed.ingredients.map((i) => i.ingredientKey)).toEqual([
      'Dough',
      'Pizza Sauce',
      'green_pepper',
    ]);
    expect(parsed.ingredients[2]?.amounts).toEqual({ large: 750 });
  });

  it('accepts an empty list: the recipe loses its amounts', () => {
    expect(ok(body([]))).toBe(true);
  });

  it('takes amounts from 1 to 999,000 and integers only', () => {
    const one = (milli: unknown) =>
      ok(body([{ ingredientKey: 'Cheese', amounts: { large: milli } }]));
    expect(one(1)).toBe(true);
    expect(one(RECIPE_MAX_MILLI_OUNCES)).toBe(true);
    expect(RECIPE_MAX_MILLI_OUNCES).toBe(999_000);
    expect(one(0)).toBe(false);
    expect(one(-750)).toBe(false);
    expect(one(999_001)).toBe(false);
    expect(one(750.5)).toBe(false);
    expect(one(0.75)).toBe(false);
    expect(one('750')).toBe(false);
    expect(one(null)).toBe(false);
  });

  it('needs at least one size per ingredient; a blank size is absent, not zero', () => {
    expect(ok(body([{ ingredientKey: 'Cheese', amounts: {} }]))).toBe(false);
  });

  it('refuses unknown fields everywhere', () => {
    expect(ok(body([], { note: 'x' }))).toBe(false);
    expect(ok(body([{ ingredientKey: 'Cheese', amounts: { large: 1 }, costCents: 4 }]))).toBe(
      false,
    );
    expect(ok({ ingredients: [] })).toBe(false);
    expect(RecipeAdminParamsSchema.safeParse({ recipeKey: 'byo', extra: 1 }).success).toBe(false);
  });

  it('checks the shape of keys, sizes and the version', () => {
    const key = (ingredientKey: string) => ok(body([{ ingredientKey, amounts: { large: 1 } }]));
    expect(key('Pizza Sauce')).toBe(true);
    expect(key('pc_bacon')).toBe(true);
    expect(key('')).toBe(false);
    expect(key(' Cheese')).toBe(false);
    expect(key('Cheese ')).toBe(false);
    expect(key('Jalapeño')).toBe(false);
    expect(key('Garlic/Spread')).toBe(false);
    expect(key('x'.repeat(65))).toBe(false);
    expect(ok(body([{ ingredientKey: 'Cheese', amounts: { Large: 1 } }]))).toBe(false);
    expect(ok({ expectedVersion: 'v1', ingredients: [] })).toBe(false);
    expect(ok({ expectedVersion: 'A'.repeat(64), ingredients: [] })).toBe(false);
    expect(RecipeAdminParamsSchema.safeParse({ recipeKey: 'byo' }).success).toBe(true);
    expect(RecipeAdminParamsSchema.safeParse({ recipeKey: 'Pizza Combo' }).success).toBe(false);
  });

  it('bounds the number of ingredients', () => {
    const many = Array.from({ length: 101 }, (_, i) => ({
      ingredientKey: `Base ${String(i)}`,
      amounts: { large: 1 },
    }));
    expect(ok(body(many))).toBe(false);
    expect(ok(body(many.slice(0, 100)))).toBe(true);
  });

  it('lists recipes strictly, rows as stored', () => {
    const list = {
      recipes: [
        {
          recipeKey: 'byo',
          version: VERSION,
          rows: [
            {
              recipeKey: 'byo',
              ingredientKey: 'Cheese',
              sizeKey: 'large',
              position: 0,
              milliOunces: 3000,
            },
          ],
        },
      ],
    };
    expect(RecipeAdminListResponseSchema.parse(list)).toEqual(list);
    expect(
      RecipeAdminListResponseSchema.safeParse({
        recipes: [{ ...list.recipes[0], cost: 1 }],
      }).success,
    ).toBe(false);
  });
});
