import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  MENU_CHANGED_EVENT,
  MenuDocumentSchema,
  topic,
  type MenuChangedPayload,
  type MenuDocument,
  type PublishedMenu,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { OutboxQueue, type Executor } from '../outbox/queue';

/**
 * M8-T08c: tell every open terminal a new menu version is live, in the transaction that
 * wrote it, so the event exists exactly when the version does. Only the version travels;
 * terminals fetch the menu over REST.
 */
export async function enqueueMenuChanged(
  trx: Executor,
  idGen: IdGen,
  locationId: string,
  published: { menuVersionId: string; version: number },
): Promise<void> {
  const payload: MenuChangedPayload = {
    menuVersionId: published.menuVersionId,
    version: published.version,
  };
  await OutboxQueue.enqueue(trx, {
    id: idGen.next(),
    locationId,
    topic: topic('menu', locationId),
    eventType: MENU_CHANGED_EVENT,
    payload,
  });
}

export class MenuValidationError extends Error {
  override readonly name = 'MenuValidationError';
  constructor(readonly issues: { path: string; message: string }[]) {
    super(
      `Menu document is invalid:\n${issues.map((i) => `  - ${i.path || '(root)'}: ${i.message}`).join('\n')}`,
    );
  }
}

export class MenuDraftConflictError extends Error {
  override readonly name = 'MenuDraftConflictError';
  constructor(
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(`Draft changed: expected revision ${expectedRevision}, found ${actualRevision}`);
  }
}

/**
 * A9-02: a publish would bring back an item id that an earlier version used and a later one
 * removed. Recipe amounts, the ProfitPlus export and old orders are keyed by item id, so a
 * returning id would hang the old item's history on a new item.
 */
export class MenuIdReuseError extends Error {
  override readonly name = 'MenuIdReuseError';
  readonly issues: { path: string; message: string }[];
  constructor(
    readonly itemIds: string[],
    document: MenuDocument,
  ) {
    super(
      `These ids were used before for items that were removed: ${itemIds.join(', ')}. Give the new items new ids.`,
    );
    this.issues = document.items.flatMap((item, index) =>
      itemIds.includes(item.id)
        ? [
            {
              path: `items.${String(index)}.id`,
              message: `"${item.id}" was used before for an item that was removed. Give this item a new id.`,
            },
          ]
        : [],
    );
  }
}

/**
 * Refuse a publish whose document reuses a removed item id: one that an earlier published
 * version of this location had and the latest one does not. Call inside the publishing
 * transaction, after the draft row lock, so the versions read are the ones built on.
 */
export async function assertNoReturningItemIds(
  trx: Executor,
  locationId: string,
  document: MenuDocument,
): Promise<void> {
  const ids = [...new Set(document.items.map((i) => i.id))];
  if (ids.length === 0) return;
  const result = await sql<{ id: string }>`
    WITH latest AS (
      SELECT document FROM menu_versions
      WHERE location_id = ${locationId}
      ORDER BY version DESC LIMIT 1
    )
    SELECT DISTINCT item->>'id' AS id
    FROM menu_versions v
    CROSS JOIN LATERAL jsonb_array_elements(v.document->'items') AS item
    WHERE v.location_id = ${locationId}
      AND item->>'id' = ANY(${ids}::text[])
      AND NOT EXISTS (
        SELECT 1 FROM latest
        CROSS JOIN LATERAL jsonb_array_elements(latest.document->'items') AS live
        WHERE live->>'id' = item->>'id'
      )
    ORDER BY id`.execute(trx);
  if (result.rows.length > 0) {
    throw new MenuIdReuseError(
      result.rows.map((r) => r.id),
      document,
    );
  }
}

export interface MenuDraft {
  locationId: string;
  document: MenuDocument;
  revision: number;
  updatedAt: Date;
  updatedBy: string | null;
}

/** Validate with the shared schema; throw a readable error listing every issue. */
export function validateMenuDocument(input: unknown): MenuDocument {
  const result = MenuDocumentSchema.safeParse(input);
  if (result.success) return result.data;
  throw new MenuValidationError(
    result.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
  );
}

/** Stable content hash: same document → same checksum regardless of key order. */
export function menuChecksum(document: MenuDocument): string {
  return createHash('sha256').update(canonical(document)).digest('hex');
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Draft + published versions per location (ADR-0010, M2-T01).
 * Drafts are edited with optimistic concurrency; publishing freezes a copy
 * with a monotonically increasing version number.
 */
export class MenuStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly idGen: IdGen,
  ) {}

  async getDraft(locationId: string): Promise<MenuDraft | undefined> {
    const row = await this.db
      .selectFrom('menu_drafts')
      .selectAll()
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    if (row === undefined) return undefined;
    return {
      locationId: row.location_id,
      document: MenuDocumentSchema.parse(row.document),
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    };
  }

  /**
   * Create or replace the draft. Pass `expectedRevision` when editing an
   * existing draft so two admins cannot silently overwrite each other.
   */
  async saveDraft(
    locationId: string,
    input: unknown,
    options: { expectedRevision?: number; updatedBy?: string | null } = {},
  ): Promise<MenuDraft> {
    const document = validateMenuDocument(input);
    if (document.locationId !== locationId) {
      throw new MenuValidationError([
        {
          path: 'locationId',
          message: `document is for "${document.locationId}", not "${locationId}"`,
        },
      ]);
    }
    const now = this.clock.now();
    const updatedBy = options.updatedBy ?? null;
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('menu_drafts')
        .select('revision')
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        if (options.expectedRevision !== undefined && options.expectedRevision !== 0) {
          throw new MenuDraftConflictError(options.expectedRevision, 0);
        }
        await trx
          .insertInto('menu_drafts')
          .values({
            location_id: locationId,
            document: JSON.stringify(document),
            revision: 1,
            updated_at: now,
            updated_by: updatedBy,
          })
          .execute();
        return { locationId, document, revision: 1, updatedAt: now, updatedBy };
      }
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== existing.revision
      ) {
        throw new MenuDraftConflictError(options.expectedRevision, existing.revision);
      }
      const revision = existing.revision + 1;
      await trx
        .updateTable('menu_drafts')
        .set({
          document: JSON.stringify(document),
          revision,
          updated_at: now,
          updated_by: updatedBy,
        })
        .where('location_id', '=', locationId)
        .execute();
      return { locationId, document, revision, updatedAt: now, updatedBy };
    });
  }

  /**
   * Freeze the current draft as the next published version.
   *
   * Pass `expectedRevision` (the revision the publisher reviewed) so a draft someone else
   * saved in the meantime is never published unseen: it is compared under the same row lock
   * that publishing holds, so nothing can slip in between the check and the publish. The back
   * office always passes it; scripts and test fixtures that publish what they just saved may
   * leave it out.
   */
  async publish(
    locationId: string,
    options: { publishedBy?: string | null; notes?: string; expectedRevision?: number } = {},
  ): Promise<PublishedMenu> {
    return this.db.transaction().execute(async (trx) => {
      const draft = await trx
        .selectFrom('menu_drafts')
        .select(['document', 'revision'])
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (draft === undefined) {
        if (options.expectedRevision !== undefined) {
          throw new MenuDraftConflictError(options.expectedRevision, 0);
        }
        throw new Error(`No menu draft for location ${locationId}`);
      }
      if (options.expectedRevision !== undefined && options.expectedRevision !== draft.revision) {
        throw new MenuDraftConflictError(options.expectedRevision, draft.revision);
      }
      const document = validateMenuDocument(draft.document);
      await assertNoReturningItemIds(trx, locationId, document);
      // Serialize publishes per location so version numbers never collide.
      const latest = await trx
        .selectFrom('menu_versions')
        .select(({ fn }) => fn.max<number | null>('version').as('v'))
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      const version = (latest?.v ?? 0) + 1;
      const id = this.idGen.next();
      const publishedAt = this.clock.now();
      const checksum = menuChecksum(document);
      await trx
        .insertInto('menu_versions')
        .values({
          id,
          location_id: locationId,
          version,
          document: JSON.stringify(document),
          checksum,
          published_at: publishedAt,
          published_by: options.publishedBy ?? null,
          notes: options.notes ?? null,
        })
        .execute();
      await enqueueMenuChanged(trx, this.idGen, locationId, { menuVersionId: id, version });
      return {
        id,
        version,
        publishedAt: publishedAt.toISOString(),
        publishedBy: options.publishedBy ?? null,
        checksum,
        document,
      };
    });
  }

  async getLatestPublished(locationId: string): Promise<PublishedMenu | undefined> {
    const row = await this.db
      .selectFrom('menu_versions')
      .selectAll()
      .where('location_id', '=', locationId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row === undefined ? undefined : toPublished(row);
  }

  async getPublishedById(id: string): Promise<PublishedMenu | undefined> {
    const row = await this.db
      .selectFrom('menu_versions')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : toPublished(row);
  }

  async listVersions(
    locationId: string,
  ): Promise<{ id: string; version: number; publishedAt: Date; notes: string | null }[]> {
    const rows = await this.db
      .selectFrom('menu_versions')
      .select(['id', 'version', 'published_at', 'notes'])
      .where('location_id', '=', locationId)
      .orderBy('version', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      version: r.version,
      publishedAt: r.published_at,
      notes: r.notes,
    }));
  }
}

function toPublished(row: {
  id: string;
  version: number;
  document: unknown;
  checksum: string;
  published_at: Date;
  published_by: string | null;
}): PublishedMenu {
  return {
    id: row.id,
    version: row.version,
    publishedAt: row.published_at.toISOString(),
    publishedBy: row.published_by,
    checksum: row.checksum,
    document: MenuDocumentSchema.parse(row.document),
  };
}
