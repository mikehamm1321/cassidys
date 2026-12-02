import { sql } from 'kysely';
import {
  MenuDocumentSchema,
  tappableSizeKeys,
  variantAvailable,
  variantTappedOut,
  type MenuDocument,
  type SetItemAvailabilityResponse,
  type SetModifierAvailabilityResponse,
  type SetSizeAvailabilityResponse,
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
 * Q-80 (owner, 2026-11-22): the same for a topping and for a size (by size key, on every
 * item that comes in it), manager only.
 */
export class ItemAvailabilityError extends Error {
  constructor(
    readonly kind:
      | 'ITEM_NOT_FOUND'
      | 'MODIFIER_NOT_FOUND'
      | 'SIZE_NOT_FOUND'
      | 'SIZE_NOT_PIZZA'
      | 'MENU_NOT_PUBLISHED'
      | 'APPROVAL_SPENT',
    message: string,
  ) {
    super(message);
    this.name = 'ItemAvailabilityError';
  }
}

/** A manager's PIN approval (MENU_PUBLISH) for a session that lacks the right itself. */
export interface AvailabilityApproval {
  overrideId: string;
  /** The session that asked for it; nobody else may spend it. */
  sessionId: string;
  /** The change it was asked for (the route's hash); it is good for that change only. */
  challenge: string;
}

interface AvailabilityActor {
  /** The employee who tapped. */
  actorId: string;
  deviceId?: string;
  /** The API request id, kept on the audit row. */
  requestId?: string;
  /** Absent when the actor holds MENU_PUBLISH; spent in the same transaction otherwise. */
  approval?: AvailabilityApproval;
}

export interface SetItemAvailabilityInput extends AvailabilityActor {
  itemId: string;
  available: boolean;
}
export interface SetModifierAvailabilityInput extends AvailabilityActor {
  modifierId: string;
  available: boolean;
}
export interface SetSizeAvailabilityInput extends AvailabilityActor {
  sizeKey: string;
  available: boolean;
}

export interface SetItemAvailabilityDeps {
  clock: Clock;
  idGen: IdGen;
}

export const MENU_ITEM_AVAILABILITY_ACTION = 'MENU_ITEM_AVAILABILITY';
export const MENU_MODIFIER_AVAILABILITY_ACTION = 'MENU_MODIFIER_AVAILABILITY';
export const MENU_SIZE_AVAILABILITY_ACTION = 'MENU_SIZE_AVAILABILITY';

type Raw = Record<string, unknown>;
const rawList = (doc: Raw, key: string): Raw[] =>
  Array.isArray(doc[key]) ? (doc[key] as Raw[]) : [];

/** What one tap changes, in the published document and in the raw draft. */
interface Target {
  action: string;
  targetType: string;
  /** The key the audit details name the target by (`itemId`, `modifierId`, `sizeKey`). */
  detailKey: string;
  targetId: string;
  /** Shown in the version's notes ("Mushroom: sold out"). */
  name(doc: MenuDocument): string;
  /** Undefined when the published menu does not have it. */
  current(doc: MenuDocument): boolean | undefined;
  apply(doc: MenuDocument, available: boolean): MenuDocument;
  /** Sets the flag in the raw draft; false when nothing there needed it. */
  applyDraft(raw: Raw, available: boolean): boolean;
  notFound(): ItemAvailabilityError;
  /** A target that exists but may not be set this way. */
  refuse?(doc: MenuDocument, available: boolean): ItemAvailabilityError | undefined;
  /**
   * Whether a tap to `available` has anything to do. Absent: when `current` differs. A size
   * can have work both ways at once (some items tapped out, some still selling).
   */
  pending?(doc: MenuDocument, available: boolean): boolean;
}

interface Outcome {
  available: boolean;
  menuVersionId: string;
  version: number;
  changed: boolean;
}

function itemTarget(itemId: string): Target {
  return {
    action: MENU_ITEM_AVAILABILITY_ACTION,
    targetType: 'menu_item',
    detailKey: 'itemId',
    targetId: itemId,
    name: (doc) => doc.items.find((i) => i.id === itemId)?.name ?? itemId,
    current: (doc) => doc.items.find((i) => i.id === itemId)?.available,
    apply: (doc, available) => ({
      ...doc,
      items: doc.items.map((i) => (i.id === itemId ? { ...i, available } : i)),
    }),
    applyDraft: (raw, available) => {
      const item = rawList(raw, 'items').find((i) => i['id'] === itemId);
      // An absent flag means available (the schema default).
      if (item === undefined || (item['available'] ?? true) === available) return false;
      item['available'] = available;
      return true;
    },
    notFound: () =>
      new ItemAvailabilityError('ITEM_NOT_FOUND', `Item "${itemId}" is not on the published menu`),
  };
}

function modifierTarget(modifierId: string): Target {
  return {
    action: MENU_MODIFIER_AVAILABILITY_ACTION,
    targetType: 'menu_modifier',
    detailKey: 'modifierId',
    targetId: modifierId,
    name: (doc) => doc.modifiers.find((m) => m.id === modifierId)?.name ?? modifierId,
    current: (doc) => doc.modifiers.find((m) => m.id === modifierId)?.available,
    apply: (doc, available) => ({
      ...doc,
      modifiers: doc.modifiers.map((m) => (m.id === modifierId ? { ...m, available } : m)),
    }),
    applyDraft: (raw, available) => {
      const modifier = rawList(raw, 'modifiers').find((m) => m['id'] === modifierId);
      if (modifier === undefined || (modifier['available'] ?? true) === available) return false;
      modifier['available'] = available;
      return true;
    },
    notFound: () =>
      new ItemAvailabilityError(
        'MODIFIER_NOT_FOUND',
        `Topping "${modifierId}" is not on the published menu`,
      ),
  };
}

/**
 * A size by its key: every variant with it, on every item. Out is `available: false` with
 * the mark `soldOutByTap`, on the variants that were selling; back removes both from the
 * marked ones, so the document returns to exactly what it was (absent = in stock). A variant
 * turned off for one item in the back office has no mark: neither tap touches it (R-89).
 */
function sizeTarget(sizeKey: string): Target {
  const variants = (doc: MenuDocument) =>
    doc.items.flatMap((i) => i.variants.filter((v) => v.sizeKey === sizeKey));
  interface Flags {
    available?: boolean | undefined;
    soldOutByTap?: true | undefined;
  }
  const setFlag = <V extends Flags>(v: V, available: boolean): V => {
    if (!available) return variantAvailable(v) ? { ...v, available: false, soldOutByTap: true } : v;
    if (!variantTappedOut(v)) return v;
    const { available: _dropped, soldOutByTap: _mark, ...rest } = v;
    return rest as V;
  };
  const pending = (doc: MenuDocument, available: boolean) =>
    variants(doc).some(available ? variantTappedOut : variantAvailable);
  return {
    action: MENU_SIZE_AVAILABILITY_ACTION,
    targetType: 'menu_size',
    detailKey: 'sizeKey',
    targetId: sizeKey,
    name: (doc) => variants(doc)[0]?.name ?? sizeKey,
    current: (doc) => {
      const all = variants(doc);
      if (all.length === 0) return undefined;
      // In stock: nothing is tapped out and some item sells it. (One item's size turned off
      // in the back office does not make the size sold out.)
      return !all.some(variantTappedOut) && all.some(variantAvailable);
    },
    pending,
    apply: (doc, available) => ({
      ...doc,
      items: doc.items.map((i) =>
        i.variants.some((v) => v.sizeKey === sizeKey)
          ? {
              ...i,
              variants: i.variants.map((v) => (v.sizeKey === sizeKey ? setFlag(v, available) : v)),
            }
          : i,
      ),
    }),
    applyDraft: (raw, available) => {
      let changed = false;
      for (const item of rawList(raw, 'items'))
        for (const v of rawList(item, 'variants')) {
          if (v['sizeKey'] !== sizeKey) continue;
          const selling = (v['available'] ?? true) !== false;
          if (available) {
            // Only what a tap turned off; the draft's own "off for this item" stays.
            if (selling || v['soldOutByTap'] !== true) continue;
            delete v['available'];
            delete v['soldOutByTap'];
          } else {
            if (!selling) continue;
            v['available'] = false;
            v['soldOutByTap'] = true;
          }
          changed = true;
        }
      return changed;
    },
    notFound: () =>
      new ItemAvailabilityError(
        'SIZE_NOT_FOUND',
        `No item on the published menu comes in size "${sizeKey}"`,
      ),
    // Only out is refused: an older mark on such a size can still be brought back.
    refuse: (doc, available) =>
      available || tappableSizeKeys(doc).has(sizeKey)
        ? undefined
        : new ItemAvailabilityError(
            'SIZE_NOT_PIZZA',
            `No pizza comes in size "${sizeKey}": mark the items sold out one by one instead`,
          ),
  };
}

function publishAvailability(
  db: Db,
  locationId: string,
  target: Target,
  available: boolean,
  actor: AvailabilityActor,
  deps: SetItemAvailabilityDeps,
): Promise<Outcome & { document: MenuDocument }> {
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
    const from = target.current(published);
    if (from === undefined) throw target.notFound();
    const refused = target.refuse?.(published, available);
    if (refused !== undefined) throw refused;

    const now = deps.clock.now();
    // A cashier's tap carries a manager's approval, spent here: a tap that rolls back keeps it.
    let approvedBy: string | null = null;
    if (actor.approval !== undefined) {
      const a = actor.approval;
      const used = await trx
        .updateTable('manager_overrides')
        .set({ consumed_at: now })
        .where('id', '=', a.overrideId)
        .where('location_id', '=', locationId)
        .where('permission', '=', 'MENU_PUBLISH')
        .where('requested_by_session_id', '=', a.sessionId)
        .where('challenge', '=', a.challenge)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .returning('approved_by_employee_id')
        .executeTakeFirst();
      if (used === undefined)
        throw new ItemAvailabilityError(
          'APPROVAL_SPENT',
          'The approval was used or has expired; ask again',
        );
      approvedBy = used.approved_by_employee_id;
      await trx
        .insertInto('audit_logs')
        .values({
          id: deps.idGen.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: approvedBy,
          device_id: actor.deviceId ?? null,
          action: 'MANAGER_OVERRIDE_USED',
          target_type: target.targetType,
          target_id: target.targetId,
          reason: null,
          details: JSON.stringify({ overrideId: a.overrideId, permission: 'MENU_PUBLISH' }),
          request_id: actor.requestId ?? null,
        })
        .execute();
    }

    // Nothing to do: already in that state (or, for a size, nothing a tap may change).
    if (target.pending === undefined ? from === available : !target.pending(published, available)) {
      return {
        available: from,
        menuVersionId: latest.id,
        version: latest.version,
        changed: false,
        document: published,
      };
    }

    const document: MenuDocument = validateMenuDocument(target.apply(published, available));
    const id = deps.idGen.next();
    const version = latest.version + 1;
    // Whose right it is: the approving manager when a cashier tapped.
    const by = approvedBy ?? actor.actorId;
    await trx
      .insertInto('menu_versions')
      .values({
        id,
        location_id: locationId,
        version,
        document: JSON.stringify(document),
        checksum: menuChecksum(document),
        published_at: now,
        published_by: by,
        notes: `${target.name(published)}: ${available ? 'back on' : 'sold out'}`,
      })
      .execute();
    // Open terminals refresh their menu on this (M8-T08c); it commits or rolls back with the tap.
    await enqueueMenuChanged(trx, deps.idGen, locationId, { menuVersionId: id, version });

    if (draft !== undefined) {
      // Only that flag; the rest of the draft is kept exactly as saved.
      const raw = structuredClone(draft.document) as Raw;
      if (target.applyDraft(raw, available)) {
        // A new revision: an editor still holding the old draft gets a conflict instead of
        // saving the old flag back over this one.
        await trx
          .updateTable('menu_drafts')
          .set({
            document: JSON.stringify(raw),
            revision: draft.revision + 1,
            updated_at: now,
            updated_by: by,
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
        actor_employee_id: actor.actorId,
        device_id: actor.deviceId ?? null,
        action: target.action,
        target_type: target.targetType,
        target_id: target.targetId,
        reason: null,
        details: JSON.stringify({
          [target.detailKey]: target.targetId,
          from,
          to: available,
          menuVersionId: id,
          version,
          ...(approvedBy === null
            ? {}
            : { approvedBy, overrideId: actor.approval?.overrideId ?? null }),
        }),
        request_id: actor.requestId ?? null,
      })
      .execute();

    return { available, menuVersionId: id, version, changed: true, document };
  });
}

function actorOf(input: AvailabilityActor): AvailabilityActor {
  return {
    actorId: input.actorId,
    ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.approval === undefined ? {} : { approval: input.approval }),
  };
}

export async function setItemAvailability(
  db: Db,
  locationId: string,
  input: SetItemAvailabilityInput,
  deps: SetItemAvailabilityDeps,
): Promise<SetItemAvailabilityResponse> {
  const { document: _document, ...outcome } = await publishAvailability(
    db,
    locationId,
    itemTarget(input.itemId),
    input.available,
    actorOf(input),
    deps,
  );
  return { itemId: input.itemId, ...outcome };
}

/** Q-80: one topping sold out (or back) everywhere, the same way as an item. */
export async function setModifierAvailability(
  db: Db,
  locationId: string,
  input: SetModifierAvailabilityInput,
  deps: SetItemAvailabilityDeps,
): Promise<SetModifierAvailabilityResponse> {
  const { document: _document, ...outcome } = await publishAvailability(
    db,
    locationId,
    modifierTarget(input.modifierId),
    input.available,
    actorOf(input),
    deps,
  );
  return { modifierId: input.modifierId, ...outcome };
}

/** Q-80: one size ("Large") sold out (or back) on every item that comes in it. */
export async function setSizeAvailability(
  db: Db,
  locationId: string,
  input: SetSizeAvailabilityInput,
  deps: SetItemAvailabilityDeps,
): Promise<SetSizeAvailabilityResponse> {
  const { document, ...outcome } = await publishAvailability(
    db,
    locationId,
    sizeTarget(input.sizeKey),
    input.available,
    actorOf(input),
    deps,
  );
  return {
    sizeKey: input.sizeKey,
    ...outcome,
    itemIds: document.items
      .filter((i) => i.variants.some((v) => v.sizeKey === input.sizeKey))
      .map((i) => i.id),
  };
}
