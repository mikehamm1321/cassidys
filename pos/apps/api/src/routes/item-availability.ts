import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import {
  ItemAvailabilityParamsSchema,
  ModifierAvailabilityParamsSchema,
  SetAvailabilityRequestSchema,
  SetItemAvailabilityRequestSchema,
  SizeAvailabilityParamsSchema,
  type SetItemAvailabilityResponse,
  type SetModifierAvailabilityResponse,
  type SetSizeAvailabilityResponse,
} from '@cassidys/contracts';
import {
  ItemAvailabilityError,
  setItemAvailability,
  setModifierAvailability,
  setSizeAvailability,
  type AvailabilityApproval,
} from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { canonicalJson } from '../idempotency/hash';

/**
 * M8-T08b: POST /v1/menu/items/:itemId/availability, the one-tap "Sold out" (and back).
 * Q-80 (owner, 2026-11-22): the same for a topping (`/menu/modifiers/:modifierId/...`) and a
 * size (`/menu/sizes/:sizeKey/...`), "but make sure only the manager can do it". Each needs
 * MENU_PUBLISH (owners and managers, Q-64), or a manager's PIN typed on the cashier's
 * terminal: the 403 names the change, and the approval is good for that change once. It
 * publishes the latest published menu with that one flag changed, so terminals, the AI phone
 * menu and the website pick it up the way they pick up any publish; half-finished draft
 * edits stay unpublished.
 */
type Kind = 'item' | 'modifier' | 'size';

const NOT_FOUND: Record<'ITEM_NOT_FOUND' | 'MODIFIER_NOT_FOUND' | 'SIZE_NOT_FOUND', string> = {
  ITEM_NOT_FOUND: 'That item is not on the menu',
  MODIFIER_NOT_FOUND: 'That topping is not on the menu',
  SIZE_NOT_FOUND: 'No item on the menu comes in that size',
};
const PATH: Record<Kind, string> = { item: 'itemId', modifier: 'modifierId', size: 'sizeKey' };
const WHAT: Record<Kind, string> = { item: 'an item', modifier: 'a topping', size: 'a size' };

/**
 * Who may tap: a session with MENU_PUBLISH, or one carrying a manager's approval for exactly
 * this change. Anyone else gets the 403 the POS opens the manager-PIN sheet on.
 */
function authorise(
  request: FastifyRequest,
  kind: Kind,
  id: string,
  body: { available: boolean; overrideId?: string | undefined },
): AvailabilityApproval | undefined {
  const staff = requireStaff(request);
  if (staff.permissions.includes('MENU_PUBLISH')) return undefined;
  const challenge = createHash('sha256')
    .update(
      canonicalJson({
        permission: 'MENU_PUBLISH',
        change: { availability: kind, id, available: body.available },
      }),
    )
    .digest('hex');
  if (body.overrideId === undefined)
    throw new ApiError(
      403,
      'PERMISSION_DENIED',
      `Only a manager can mark ${WHAT[kind]} sold out or back`,
      { details: { permission: 'MENU_PUBLISH', overridable: true, challenge } },
    );
  return { overrideId: body.overrideId, sessionId: staff.sessionId, challenge };
}

function refusal(error: unknown, kind: Kind): never {
  if (error instanceof ItemAvailabilityError) {
    if (error.kind === 'MENU_NOT_PUBLISHED')
      throw ApiError.conflict('MENU_NOT_PUBLISHED', 'There is no published menu yet');
    if (error.kind === 'APPROVAL_SPENT')
      throw new ApiError(403, 'APPROVAL_SPENT', 'The approval was used or has expired; ask again');
    if (error.kind === 'SIZE_NOT_PIZZA')
      throw new ApiError(
        422,
        'SIZE_NOT_PIZZA',
        'Only a pizza size can be sold out in one tap. Mark the items sold out one by one.',
        { path: PATH[kind] },
      );
    throw new ApiError(404, error.kind, NOT_FOUND[error.kind], { path: PATH[kind] });
  }
  throw error;
}

export const itemAvailabilityRoutes: FastifyPluginCallback = (app, _options, done) => {
  const db = (what: string) => {
    if (app.db === undefined)
      throw ApiError.unavailable(`Selling out ${what} needs the hub database`);
    return app.db;
  };
  const actor = (request: FastifyRequest, approval: AvailabilityApproval | undefined) => {
    const staff = requireStaff(request);
    return {
      actorId: staff.employee.id,
      deviceId: staff.deviceId,
      requestId: request.id,
      ...(approval === undefined ? {} : { approval }),
    };
  };
  const deps = () => ({ clock: app.clock, idGen: app.idGen });

  app.post(
    '/menu/items/:itemId/availability',
    {
      config: {
        idempotency: { scope: 'POST /v1/menu/items/:itemId/availability' },
        auth: {},
      },
    },
    async (request): Promise<SetItemAvailabilityResponse> => {
      const { itemId } = parseWith(ItemAvailabilityParamsSchema, request.params, 'params');
      const body = parseWith(SetItemAvailabilityRequestSchema, request.body, 'body');
      const approval = authorise(request, 'item', itemId, body);
      const database = db('an item');
      try {
        return await setItemAvailability(
          database,
          app.locationId,
          { itemId, available: body.available, ...actor(request, approval) },
          deps(),
        );
      } catch (error) {
        refusal(error, 'item');
      }
    },
  );

  app.post(
    '/menu/modifiers/:modifierId/availability',
    {
      config: {
        idempotency: { scope: 'POST /v1/menu/modifiers/:modifierId/availability' },
        auth: {},
      },
    },
    async (request): Promise<SetModifierAvailabilityResponse> => {
      const { modifierId } = parseWith(ModifierAvailabilityParamsSchema, request.params, 'params');
      const body = parseWith(SetAvailabilityRequestSchema, request.body, 'body');
      const approval = authorise(request, 'modifier', modifierId, body);
      const database = db('a topping');
      try {
        return await setModifierAvailability(
          database,
          app.locationId,
          { modifierId, available: body.available, ...actor(request, approval) },
          deps(),
        );
      } catch (error) {
        refusal(error, 'modifier');
      }
    },
  );

  app.post(
    '/menu/sizes/:sizeKey/availability',
    {
      config: {
        idempotency: { scope: 'POST /v1/menu/sizes/:sizeKey/availability' },
        auth: {},
      },
    },
    async (request): Promise<SetSizeAvailabilityResponse> => {
      const { sizeKey } = parseWith(SizeAvailabilityParamsSchema, request.params, 'params');
      const body = parseWith(SetAvailabilityRequestSchema, request.body, 'body');
      const approval = authorise(request, 'size', sizeKey, body);
      const database = db('a size');
      try {
        return await setSizeAvailability(
          database,
          app.locationId,
          { sizeKey, available: body.available, ...actor(request, approval) },
          deps(),
        );
      } catch (error) {
        refusal(error, 'size');
      }
    },
  );
  done();
};
