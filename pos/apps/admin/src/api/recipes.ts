import {
  RecipeAdminListResponseSchema,
  ReplaceRecipeResponseSchema,
  type RecipeAdminRecipe,
  type ReplaceRecipeRequest,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** Wave 15: the recipe ounces on the hub (apps/api routes/admin-recipes.ts). */
export async function listRecipes(): Promise<RecipeAdminRecipe[]> {
  return RecipeAdminListResponseSchema.parse(await request<unknown>('GET', '/v1/admin/recipes'))
    .recipes;
}

/**
 * Replaces one recipe. A 409 RECIPE_VERSION_CONFLICT or 422 RECIPE_INVALID surfaces as an
 * `ApiError`. One key per Save press: a corrected retry is a new request.
 */
export async function saveRecipe(
  recipeKey: string,
  body: ReplaceRecipeRequest,
  idempotencyKey: string,
): Promise<RecipeAdminRecipe> {
  return ReplaceRecipeResponseSchema.parse(
    await request<unknown>('PUT', `/v1/admin/recipes/${encodeURIComponent(recipeKey)}`, {
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify(body),
    }),
  );
}

export function newRecipeSaveKey(): string {
  if (typeof crypto.randomUUID === 'function') return `recipe-${crypto.randomUUID()}`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `recipe-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
