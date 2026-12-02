import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { MenuPublishRequestSchema } from '@cassidys/contracts';
import { MenuDraftConflictError, MenuIdReuseError, MenuValidationError } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * Menu administration (BLUEPRINT §11.2, ADR-0010): edit the draft document,
 * publish it as an immutable version, list versions.
 *
 * Reads need MENU_VIEW, saving MENU_EDIT, publishing MENU_PUBLISH (M3-T02).
 */
const SaveDraftSchema = z.object({
  document: z.unknown(),
  /** Revision the editor loaded; omit on first save. Mismatch → 409. */
  expectedRevision: z.number().int().min(0).optional(),
});

export const adminMenuRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const store = (): NonNullable<typeof app.menuStore> => {
    if (app.menuStore === undefined) {
      throw new ApiError(503, 'ADMIN_UNAVAILABLE', 'Menu administration needs the hub database', {
        retryable: true,
      });
    }
    return app.menuStore;
  };

  app.get('/admin/menu/draft', { config: { auth: { permission: 'MENU_VIEW' } } }, async () => {
    const draft = await store().getDraft(app.locationId);
    if (draft === undefined) throw ApiError.notFound('Menu draft');
    return {
      revision: draft.revision,
      updatedAt: draft.updatedAt.toISOString(),
      updatedBy: draft.updatedBy,
      document: draft.document,
    };
  });

  app.put(
    '/admin/menu/draft',
    { config: { auth: { permission: 'MENU_EDIT' } } },
    async (request, reply) => {
      const body = parseWith(SaveDraftSchema, request.body, 'body');
      try {
        const saved = await store().saveDraft(app.locationId, body.document, {
          ...(body.expectedRevision === undefined
            ? {}
            : { expectedRevision: body.expectedRevision }),
          updatedBy: requireStaff(request).employee.id,
        });
        return await reply
          .status(body.expectedRevision === undefined || body.expectedRevision === 0 ? 201 : 200)
          .send({
            revision: saved.revision,
            updatedAt: saved.updatedAt.toISOString(),
          });
      } catch (error) {
        if (error instanceof MenuValidationError) {
          throw ApiError.unprocessable('MENU_INVALID', 'The menu document has problems', {
            details: { issues: error.issues },
            path: 'document',
          });
        }
        if (error instanceof MenuDraftConflictError) {
          throw ApiError.conflict('DRAFT_CONFLICT', error.message, {
            details: {
              expectedRevision: error.expectedRevision,
              actualRevision: error.actualRevision,
            },
            path: 'expectedRevision',
          });
        }
        throw error;
      }
    },
  );

  app.post(
    '/admin/menu/publish',
    {
      config: {
        idempotency: { scope: 'POST /v1/admin/menu/publish' },
        auth: { permission: 'MENU_PUBLISH' },
      },
    },
    async (request, reply) => {
      const body = parseWith(MenuPublishRequestSchema, request.body ?? {}, 'body');
      const draft = await store().getDraft(app.locationId);
      if (draft === undefined) {
        throw ApiError.conflict('NO_DRAFT', 'Nothing to publish: save a draft first');
      }
      let published;
      try {
        // The revision check runs inside the publishing transaction (MenuStore.publish), not
        // against `draft` above: a save landing between the two reads must still be caught.
        published = await store().publish(app.locationId, {
          publishedBy: requireStaff(request).employee.id,
          expectedRevision: body.expectedRevision,
          ...(body.notes === undefined ? {} : { notes: body.notes }),
        });
      } catch (error) {
        if (error instanceof MenuDraftConflictError) {
          throw ApiError.conflict(
            'DRAFT_CHANGED',
            'The draft was changed after you reviewed it: reload it, then publish',
            {
              details: {
                expectedRevision: error.expectedRevision,
                actualRevision: error.actualRevision,
              },
              path: 'expectedRevision',
            },
          );
        }
        // A9-02: a removed item's id coming back would inherit its recipe and sales history.
        if (error instanceof MenuIdReuseError) {
          throw ApiError.unprocessable('MENU_ID_REUSED', error.message, {
            details: { itemIds: error.itemIds, issues: error.issues },
          });
        }
        throw error;
      }
      if (app.db !== undefined) {
        await app.db
          .insertInto('audit_logs')
          .values({
            id: app.idGen.next(),
            location_id: app.locationId,
            actor_employee_id: requireStaff(request).employee.id,
            device_id: requireStaff(request).deviceId,
            action: 'MENU_PUBLISHED',
            target_type: 'menu_version',
            target_id: published.id,
            reason: body.notes ?? null,
            details: JSON.stringify({ version: published.version, checksum: published.checksum }),
            request_id: request.id,
          })
          .execute();
      }
      return await reply.status(201).send({
        menuVersionId: published.id,
        version: published.version,
        checksum: published.checksum,
        publishedAt: published.publishedAt,
      });
    },
  );

  app.get('/admin/menu/versions', { config: { auth: { permission: 'MENU_VIEW' } } }, async () => {
    const versions = await store().listVersions(app.locationId);
    return {
      versions: versions.map((v) => ({
        menuVersionId: v.id,
        version: v.version,
        publishedAt: v.publishedAt.toISOString(),
        notes: v.notes,
      })),
    };
  });

  app.get(
    '/admin/menu/versions/:id',
    { config: { auth: { permission: 'MENU_VIEW' } } },
    async (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const published = await store().getPublishedById(id);
      if (published === undefined) throw ApiError.notFound(`Menu version ${id}`);
      return published;
    },
  );

  done();
};
