import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore, menuChecksum } from '../src/menu/store';
import { ItemAvailabilityError, setItemAvailability } from '../src/menu/availability';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping item availability tests');
}

/** The published document with one item's flag set: what every new version must equal. */
function withAvailable(document: MenuDocument, itemId: string, available: boolean): MenuDocument {
  return {
    ...document,
    items: document.items.map((i) => (i.id === itemId ? { ...i, available } : i)),
  };
}

describe.skipIf(baseUrl === undefined)('setItemAvailability: one-tap sold out (M8-T08b)', () => {
  let db: Db;
  let menus: MenuStore;
  const clock = fakeClock('2026-11-07T19:00:00.000Z');
  const actorId = systemIdGen.next();
  let locationId: string;
  let n = 0;

  const deps = () => ({ clock, idGen: systemIdGen });
  const set = (itemId: string, available: boolean, extra: { requestId?: string } = {}) =>
    setItemAvailability(db, locationId, { itemId, available, actorId, ...extra }, deps());
  const versions = () =>
    db
      .selectFrom('menu_versions')
      .select(['id', 'version', 'document', 'checksum', 'published_by', 'notes'])
      .where('location_id', '=', locationId)
      .orderBy('version')
      .execute();
  const audits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('action', '=', 'MENU_ITEM_AVAILABILITY')
      .orderBy('occurred_at')
      .execute();
  const draftRow = () =>
    db
      .selectFrom('menu_drafts')
      .selectAll()
      .where('location_id', '=', locationId)
      .executeTakeFirstOrThrow();
  /** A fresh location with the placeholder menu saved and published once. */
  const freshLocation = async (publish = true): Promise<void> => {
    locationId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: `avail_${++n}`,
        name: 'Availability Test',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    if (!publish) return;
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
  };

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_database_menu_avail');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-menu-avail-test' });
    await resetAndMigrate(db);
    menus = new MenuStore(db, clock, systemIdGen);
  });
  beforeEach(async () => {
    await freshLocation();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('answers MENU_NOT_PUBLISHED while the shop has no published menu (a draft is not enough)', async () => {
    await freshLocation(false);
    await expect(set('pizza_cheese', false)).rejects.toMatchObject({
      kind: 'MENU_NOT_PUBLISHED',
    });
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const error = await set('pizza_cheese', false).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItemAvailabilityError);
    expect(error).toMatchObject({ kind: 'MENU_NOT_PUBLISHED' });
    expect(await versions()).toHaveLength(0);
    expect((await draftRow()).revision).toBe(1);
  });

  it('answers ITEM_NOT_FOUND for an item that is only in the draft, or nowhere', async () => {
    const input = placeholderMenuInput(locationId);
    const firstItem = input.items[0];
    if (firstItem === undefined) throw new Error('placeholder menu has no items');
    input.items.push({ ...firstItem, id: 'draft_only_item', name: 'Draft only', aliases: [] });
    const saved = await menus.saveDraft(locationId, input, {
      expectedRevision: 1,
      updatedBy: null,
    });
    for (const itemId of ['draft_only_item', 'no_such_item']) {
      await expect(set(itemId, false)).rejects.toMatchObject({ kind: 'ITEM_NOT_FOUND' });
    }
    expect(await versions()).toHaveLength(1);
    expect((await draftRow()).revision).toBe(saved.revision);
    expect(await audits()).toHaveLength(0);
  });

  // Rule 1: the latest published document with that one flag changed; draft edits stay unpublished.
  it('publishes the latest published menu with only that item changed, never the draft edits', async () => {
    const before = await menus.getLatestPublished(locationId);
    if (before === undefined) throw new Error('not published');
    const edited = placeholderMenuInput(locationId);
    edited.name = 'Unpublished draft name';
    edited.items = edited.items.map((i) =>
      i.id === 'wings'
        ? { ...i, name: 'Draft Wings', variants: i.variants.map((v) => ({ ...v, priceCents: 1 })) }
        : i,
    );
    await menus.saveDraft(locationId, edited, { expectedRevision: 1, updatedBy: null });

    clock.advance(60_000);
    const result = await set('pizza_cheese', false);
    expect(result).toMatchObject({
      itemId: 'pizza_cheese',
      available: false,
      version: before.version + 1,
      changed: true,
    });

    const latest = await menus.getLatestPublished(locationId);
    expect(latest?.id).toBe(result.menuVersionId);
    expect(latest?.document).toEqual(withAvailable(before.document, 'pizza_cheese', false));
    expect(latest?.document.name).not.toBe('Unpublished draft name');
    expect(latest?.checksum).toBe(
      menuChecksum(withAvailable(before.document, 'pizza_cheese', false)),
    );
    expect(latest?.publishedBy).toBe(actorId);
    expect(latest?.publishedAt).toBe(clock.now().toISOString());

    // And back again: the next version is the original document.
    const back = await set('pizza_cheese', true);
    expect(back).toMatchObject({ available: true, version: before.version + 2, changed: true });
    expect((await menus.getLatestPublished(locationId))?.document).toEqual(before.document);
  });

  // Rule 2: the draft carries the same flag so the editor's next Publish keeps it.
  it('sets the same flag in the draft and changes nothing else there', async () => {
    const edited = placeholderMenuInput(locationId);
    edited.name = 'Work in progress';
    const saved = await menus.saveDraft(locationId, edited, {
      expectedRevision: 1,
      updatedBy: null,
    });
    const draftBefore = await draftRow();

    clock.advance(1_000);
    await set('wings', false);
    const draftAfter = await draftRow();
    const expected = structuredClone(draftBefore.document) as { items: { id: string }[] };
    for (const item of expected.items) {
      if (item.id === 'wings') (item as { available?: boolean }).available = false;
    }
    expect(draftAfter.document).toEqual(expected);
    // A new revision, so an editor still holding the old draft cannot save over the flag.
    expect(draftAfter.revision).toBe(saved.revision + 1);
    expect(draftAfter.updated_by).toBe(actorId);
    expect(draftAfter.updated_at.toISOString()).toBe(clock.now().toISOString());
    await expect(
      menus.saveDraft(locationId, edited, { expectedRevision: saved.revision, updatedBy: null }),
    ).rejects.toThrow(/Draft changed/);

    // The editor's next Publish (draft edits and all) keeps the item sold out.
    const published = await menus.publish(locationId);
    expect(published.document.items.find((i) => i.id === 'wings')?.available).toBe(false);
    expect(published.document.name).toBe('Work in progress');
  });

  it('leaves the draft untouched when the item is not in it, and creates none when there is none', async () => {
    const input = placeholderMenuInput(locationId);
    input.items = input.items.filter((i) => i.id !== 'salad_caesar');
    const saved = await menus.saveDraft(locationId, input, {
      expectedRevision: 1,
      updatedBy: null,
    });
    const draftBefore = await draftRow();
    const result = await set('salad_caesar', false);
    expect(result.changed).toBe(true);
    const draftAfter = await draftRow();
    expect(draftAfter.revision).toBe(saved.revision);
    expect(draftAfter.document).toEqual(draftBefore.document);

    await db.deleteFrom('menu_drafts').where('location_id', '=', locationId).execute();
    expect((await set('salad_caesar', true)).changed).toBe(true);
    expect(
      await db
        .selectFrom('menu_drafts')
        .select('location_id')
        .where('location_id', '=', locationId)
        .execute(),
    ).toHaveLength(0);
  });

  // Rule 4: the audit row; a no-op writes neither a version nor an audit row.
  it('audits each change with actor, device, item, from, to and the new version', async () => {
    const deviceId = systemIdGen.next();
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: locationId,
        name: 'Counter 1',
        kind: 'TERMINAL',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    const result = await setItemAvailability(
      db,
      locationId,
      { itemId: 'pizza_cheese', available: false, actorId, deviceId, requestId: 'req-1' },
      deps(),
    );
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_employee_id: actorId,
      device_id: deviceId,
      target_type: 'menu_item',
      target_id: 'pizza_cheese',
      request_id: 'req-1',
      details: {
        itemId: 'pizza_cheese',
        from: true,
        to: false,
        menuVersionId: result.menuVersionId,
        version: result.version,
      },
    });
  });

  it('does nothing when the item is already in that state', async () => {
    const before = await menus.getLatestPublished(locationId);
    if (before === undefined) throw new Error('not published');
    const draftBefore = await draftRow();
    const same = await set('pizza_cheese', true);
    expect(same).toEqual({
      itemId: 'pizza_cheese',
      available: true,
      menuVersionId: before.id,
      version: before.version,
      changed: false,
    });
    expect(await versions()).toHaveLength(1);
    expect(await audits()).toHaveLength(0);
    expect((await draftRow()).revision).toBe(draftBefore.revision);

    await set('pizza_cheese', false);
    const again = await set('pizza_cheese', false);
    expect(again).toMatchObject({ available: false, version: before.version + 1, changed: false });
    expect(await versions()).toHaveLength(2);
    expect(await audits()).toHaveLength(1);
  });

  // Rule 3: concurrent taps serialize into one consistent chain of versions.
  it('two taps at once on different items leave consecutive versions holding both changes', async () => {
    const results = await Promise.all([
      set('pizza_cheese', false),
      set('wings', false),
      set('salad_garden', false),
      set('salad_caesar', false),
    ]);
    expect(results.every((r) => r.changed)).toBe(true);
    expect(results.map((r) => r.version).sort()).toEqual([2, 3, 4, 5]);
    const all = await versions();
    expect(all.map((v) => v.version)).toEqual([1, 2, 3, 4, 5]);
    const latest = MenuDocumentSchema.parse(all.at(-1)?.document);
    for (const id of ['pizza_cheese', 'wings', 'salad_garden', 'salad_caesar']) {
      expect(latest.items.find((i) => i.id === id)?.available).toBe(false);
    }
    // Each version differs from the one before it by exactly one item's flag.
    for (let i = 1; i < all.length; i += 1) {
      const prev = MenuDocumentSchema.parse(all[i - 1]?.document);
      const next = MenuDocumentSchema.parse(all[i]?.document);
      const diff = next.items.filter(
        (item) => prev.items.find((p) => p.id === item.id)?.available !== item.available,
      );
      expect(diff).toHaveLength(1);
    }
    const draft = MenuDocumentSchema.parse((await draftRow()).document);
    expect(
      draft.items
        .filter((i) => !i.available)
        .map((i) => i.id)
        .sort(),
    ).toEqual(['pizza_cheese', 'salad_caesar', 'salad_garden', 'wings']);
    expect(await audits()).toHaveLength(4);
  });

  it('two taps at once on the same item change it once', async () => {
    const [a, b] = await Promise.all([set('wings', false), set('wings', false)]);
    expect([a.changed, b.changed].sort()).toEqual([false, true]);
    expect(a.menuVersionId).toBe(b.menuVersionId);
    expect(await versions()).toHaveLength(2);
    expect(await audits()).toHaveLength(1);
  });

  it('a tap and an editor Publish at once never collide on a version number', async () => {
    const [tap, published] = await Promise.all([
      set('pizza_cheese', false),
      menus.publish(locationId),
    ]);
    expect([tap.version, published.version].sort()).toEqual([2, 3]);
    const latest = await menus.getLatestPublished(locationId);
    // Whichever ran last, the latest version has the item sold out.
    expect(latest?.document.items.find((i) => i.id === 'pizza_cheese')?.available).toBe(false);
  });
});
