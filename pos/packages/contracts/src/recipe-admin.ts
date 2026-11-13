import { z } from 'zod';
import { MenuIdSchema } from './menu';
import { RecipePortionRowSchema } from './recipe-portions';

/**
 * Wave 15 (owner, 2026-11-13: "there needs to be a way to edit the recipes and ingredient
 * amounts"): the back office reads and replaces one recipe's ounces in `recipe_portions`.
 *
 * - GET /v1/admin/recipes (MENU_VIEW): every recipe of the location.
 * - PUT /v1/admin/recipes/:recipeKey (MENU_EDIT, Idempotency-Key): replaces that one recipe.
 *
 * Amounts are integer thousandths of an ounce; no floats on the wire. The amounts are not part
 * of the menu draft: a save is used on the next kitchen ticket.
 */

/** 999 ounces: far above any real portion, low enough that a typing slip is refused. */
export const RECIPE_MAX_MILLI_OUNCES = 999_000;
/** A plain base ingredient name (Dough, Pizza Sauce, Cheese): letters, digits and spaces. */
export const RECIPE_BASE_NAME_MAX = 60;
export const RECIPE_BASE_NAME_PATTERN = /^[A-Za-z0-9 ]+$/;
/** No recipe in the owner's file comes near this; it bounds the request. */
export const RECIPE_MAX_INGREDIENTS = 100;

/** The audit action written on each save. */
export const RECIPE_AMOUNTS_SAVED_ACTION = 'RECIPE_AMOUNTS_SAVED';

/** Integer thousandths of an ounce, 1 to 999,000. */
export const RecipeMilliOuncesSchema = z.number().int().min(1).max(RECIPE_MAX_MILLI_OUNCES);

/** `byo` or a menu item id (both are menu-id shaped). */
export const RecipeKeySchema = MenuIdSchema;

/**
 * A menu modifier id (`green_pepper`) or a plain base name (`Pizza Sauce`). Which of the two it
 * is depends on the published menu, so the hub checks the rest; here only the shape.
 */
export const RecipeIngredientKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9_](?:[A-Za-z0-9_ ]*[A-Za-z0-9_])?$/,
    'an ingredient is a topping id or a name of letters, digits and spaces',
  );

/**
 * A version string the hub derives from the stored rows of one recipe (a SHA-256 of them).
 * It changes whenever the rows change, so a stale copy is refused.
 */
export const RecipeVersionSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** The version of a recipe with no stored amounts, so a screen can start one from nothing. */
export const EMPTY_RECIPE_VERSION = '0'.repeat(64);

export const RecipeAdminRecipeSchema = z
  .object({
    recipeKey: RecipeKeySchema,
    version: RecipeVersionSchema,
    /** In recipe order (position), then size. Empty when the recipe has no amounts. */
    rows: z.array(RecipePortionRowSchema),
  })
  .strict();
export type RecipeAdminRecipe = z.infer<typeof RecipeAdminRecipeSchema>;

export const RecipeAdminListResponseSchema = z
  .object({ recipes: z.array(RecipeAdminRecipeSchema) })
  .strict();
export type RecipeAdminListResponse = z.infer<typeof RecipeAdminListResponseSchema>;

export const RecipeAdminParamsSchema = z.object({ recipeKey: RecipeKeySchema }).strict();

export const RecipeIngredientEditSchema = z
  .object({
    ingredientKey: RecipeIngredientKeySchema,
    /** Thousandths of an ounce by size key. A size with no amount is simply absent. */
    amounts: z
      .record(MenuIdSchema, RecipeMilliOuncesSchema)
      .refine((a) => Object.keys(a).length > 0, 'give at least one size an amount'),
  })
  .strict();
export type RecipeIngredientEdit = z.infer<typeof RecipeIngredientEditSchema>;

export const ReplaceRecipeRequestSchema = z
  .object({
    /** The version the editor loaded. Stale → 409 RECIPE_VERSION_CONFLICT. */
    expectedVersion: RecipeVersionSchema,
    /** In display order. Empty removes every amount of the recipe. */
    ingredients: z.array(RecipeIngredientEditSchema).max(RECIPE_MAX_INGREDIENTS),
  })
  .strict();
export type ReplaceRecipeRequest = z.infer<typeof ReplaceRecipeRequestSchema>;

/** The answer to a save: the recipe as stored. */
export const ReplaceRecipeResponseSchema = RecipeAdminRecipeSchema;
export type ReplaceRecipeResponse = RecipeAdminRecipe;
