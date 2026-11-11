import { sql } from 'kysely';
import {
  MenuDocumentSchema,
  type MenuDocument,
  type SetItemAvailabilityResponse,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { enqueueMenuChanged, menuChecksum, validateMenuDocument } from './store';

/**
 * M8-T08b: mark one item of the published menu sold out, or bring it back, as a new
 * published version that differs from the latest one in that item's `available` only.
 * Staff tap it in a rush; whatever else a manager has half-edited in the draft must not go
 * live with it, so the new version is built from the latest published document, not the
 * draft. The draft gets the same flag so the editor's next Publish does not undo the tap.
 */
export class ItemAvailabilityError extends Error {
  constructor(
    readonly kind: 'ITEM_NOT_FOUND' | 'MENU_NOT_PUBLISHED',
    message: string,
  ) {
    super(message);
    this.name = 'ItemAvailabilityError';
  }
}

export interface SetItemAvailabilityInput {
  itemId: string;
  available: boolean;
  /** The employee who tapped. */
  actorId: string;
  deviceId?: string;
  /** The API request id, kept on the audit row. */
  requestId?: string;
}

export interface SetItemAvailabilityDeps {
  clock: Clock;
  idGen: IdGen;
}

export const MENU_ITEM_AVAILABILITY_ACTION = 'MENU_ITEM_AVAILABILITY';

export function setItemAvailability(
  db: Db,
  locationId: string,
  input: SetItemAvailabilityInput,
  deps: SetItemAvailabilityDeps,
): Promise<SetItemAvailabilityResponse> {
  return db.transaction().execute(async (trx) => {
    // Taps on a shop with no draft row still need to queue behind each other.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`menu-publish:${locationId}`}, 0))`.execute(
      trx,
    );
    // The same row lock MenuStore.publish takes, so a tap and an editor Publish take turns
    // and never pick the same version number.
    const draft = await trx
      .selectFrom('menu_drafts')
      .select(['document', 'revision'])
      .where('location_id', '=', locationId)
      .forUpdate()
      .executeTakeFirst();
    // Read after the locks: whatever the previous holder published is visible now.
    const latest = await trx
      .selectFrom('menu_versions')
      .select(['id', 'version', 'document'])
      .where('location_id', '=', locationId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (latest === undefined) {
      throw new ItemAvailabilityError('MENU_NOT_PUBLISHED', 'The shop has no published menu yet');
    }
    const published = MenuDocumentSchema.parse(latest.document);
    const item = published.items.find((i) => i.id === input.itemId);
    if (item === undefined) {
      throw new ItemAvailabilityError(
        'ITEM_NOT_FOUND',
        `Item "${input.itemId}" is not on the published menu`,
      );
    }
    if (item.available === input.available) {
      return {
        itemId: item.id,
        available: item.available,
        menuVersionId: latest.id,
        version: latest.version,
        changed: false,
      };
    }

    const document: MenuDocument = validateMenuDocument({
      ...published,
      items: published.items.map((i) =>
        i.id === item.id ? { ...i, available: input.available } : i,
      ),
    });
    const id = deps.idGen.next();
    const version = latest.version + 1;
    const now = deps.clock.now();
    await trx
      .insertInto('menu_versions')
      .values({
        id,
        location_id: locationId,
        version,
        document: JSON.stringify(document),
        checksum: menuChecksum(document),
        published_at: now,
        published_by: input.actorId,
        notes: `${item.name}: ${input.available ? 'back on' : 'sold out'}`,
      })
      .execute();
    // Open terminals refresh their menu on this (M8-T08c); it commits or rolls back with the tap.
    await enqueueMenuChanged(trx, deps.idGen, locationId, { menuVersionId: id, version });

    if (draft !== undefined) {
      // Only the flag on that one item; the rest of the draft is kept exactly as saved.
      const raw = structuredClone(draft.document) as { items?: unknown };
      const draftItem = Array.isArray(raw.items)
        ? (raw.items as Record<string, unknown>[]).find((i) => i['id'] === item.id)
        : undefined;
      // An absent flag means available (the schema default).
      if (draftItem !== undefined && (draftItem['available'] ?? true) !== input.available) {
        draftItem['available'] = input.available;
        // A new revision: an editor still holding the old draft gets a conflict instead of
        // saving the old flag back over this one.
        await trx
          .updateTable('menu_drafts')
          .set({
            document: JSON.stringify(raw),
            revision: draft.revision + 1,
            updated_at: now,
            updated_by: input.actorId,
          })
          .where('location_id', '=', locationId)
          .execute();
      }
    }

    await trx
      .insertInto('audit_logs')
      .values({
        id: deps.idGen.next(),
        location_id: locationId,
        occurred_at: now,
        actor_employee_id: input.actorId,
        device_id: input.deviceId ?? null,
        action: MENU_ITEM_AVAILABILITY_ACTION,
        target_type: 'menu_item',
        target_id: item.id,
        reason: null,
        details: JSON.stringify({
          itemId: item.id,
          from: item.available,
          to: input.available,
          menuVersionId: id,
          version,
        }),
        request_id: input.requestId ?? null,
      })
      .execute();

    return {
      itemId: item.id,
      available: input.available,
      menuVersionId: id,
      version,
      changed: true,
    };
  });
}
