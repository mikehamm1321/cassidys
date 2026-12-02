import type { FastifyPluginCallback } from 'fastify';
import {
  RecipeAdminParamsSchema,
  ReplaceRecipeRequestSchema,
  type RecipeAdminListResponse,
  type ReplaceRecipeResponse,
} from '@cassidys/contracts';
import { RecipeAdminError, listRecipes, replaceRecipe } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * Wave 15: the ounces of each ingredient per pizza and size, edited from the back office.
 * They live in `recipe_portions`, not in the menu draft: a save is used on the next kitchen
 * ticket. Reads need MENU_VIEW, saving MENU_EDIT and an Idempotency-Key. A save replaces one
 * recipe's rows; a stale `expectedVersion` is 409 RECIPE_VERSION_CONFLICT.
 */
export const adminRecipesRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const db = (): NonNullable<typeof app.db> => {
    if (app.db === undefined) throw ApiError.unavailable('Recipe amounts need the hub database');
    return app.db;
  };

  app.get(
    '/admin/recipes',
    { config: { auth: { permission: 'MENU_VIEW' } } },
    async (): Promise<RecipeAdminListResponse> => ({
      recipes: await listRecipes(db(), app.locationId),
    }),
  );

  app.put(
    '/admin/recipes/:recipeKey',
    {
      config: {
        idempotency: { scope: 'PUT /v1/admin/recipes/:recipeKey' },
        auth: { permission: 'MENU_EDIT' },
      },
    },
    async (request): Promise<ReplaceRecipeResponse> => {
      const { recipeKey } = parseWith(RecipeAdminParamsSchema, request.params, 'params');
      const body = parseWith(ReplaceRecipeRequestSchema, request.body, 'body');
      const staff = requireStaff(request);
      try {
        return await replaceRecipe(
          db(),
          app.locationId,
          {
            recipeKey,
            expectedVersion: body.expectedVersion,
            ingredients: body.ingredients,
            actorId: staff.employee.id,
            deviceId: staff.deviceId,
            requestId: request.id,
          },
          { clock: app.clock, idGen: app.idGen },
        );
      } catch (error) {
        if (error instanceof RecipeAdminError) {
          if (error.kind === 'VERSION_CONFLICT') {
            throw ApiError.conflict(
              'RECIPE_VERSION_CONFLICT',
              'Someone else changed this recipe. Reload to see their changes.',
              { details: { actualVersion: error.actualVersion }, path: 'expectedVersion' },
            );
          }
          if (error.kind === 'INVALID') {
            throw ApiError.unprocessable('RECIPE_INVALID', 'The recipe has problems', {
              details: { issues: error.issues },
              ...(error.issues[0] === undefined ? {} : { path: error.issues[0].path }),
            });
          }
          throw ApiError.conflict('MENU_NOT_PUBLISHED', 'There is no published menu yet');
        }
        throw error;
      }
    },
  );

  done();
};
