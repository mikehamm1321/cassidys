import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MenuDocumentInput } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  SequenceIdGen,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  MenuDraftConflictError,
  MenuIdReuseError,
  MenuStore,
  MenuValidationError,
  menuChecksum,
} from '../src/menu/store';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping menu store tests');
}

const locationId = systemIdGen.next();

function doc(overrides: Partial<MenuDocumentInput> = {}): MenuDocumentInput {
  return {
    schemaVersion: 1,
    locationId,
    currency: 'USD',
    status: 'placeholder',
    taxCategories: [{ id: 'food', name: 'Food', rateBps: 0 }],
    categories: [{ id: 'pizza', name: 'Pizza', sortOrder: 1 }],
    items: [
      {
        id: 'pizza_cheese',
        categoryId: 'pizza',
        name: 'Cheese',
        kind: 'PIZZA',
        taxCategoryId: 'food',
        variants: [{ id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1599 }],
      },
    ],
    modifierGroups: [],
    modifiers: [],
    ...overrides,
  };
}

describe.skipIf(baseUrl === undefined)('MenuStore (M2-T01)', () => {
  let db: Db;
  let store: MenuStore;
  const clock = fakeClock('2026-11-07T19:00:00.000Z');

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_database_menu');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-menu-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'menu',
        name: 'Menu Test',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    store = new MenuStore(db, clock, new SequenceIdGen());
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('rejects an invalid draft with every issue listed', async () => {
    const bad = doc({ items: [{ ...doc().items[0]!, categoryId: 'nope' }] });
    await expect(store.saveDraft(locationId, bad)).rejects.toBeInstanceOf(MenuValidationError);
    await expect(store.saveDraft(locationId, bad)).rejects.toThrow(
      /items\.0\.categoryId: unknown category "nope"/,
    );
    expect(await store.getDraft(locationId)).toBeUndefined();
  });

  it('refuses a document addressed to another location', async () => {
    await expect(store.saveDraft(locationId, doc({ locationId: 'elsewhere' }))).rejects.toThrow(
      /not "/,
    );
  });

  it('creates, revises with optimistic concurrency, and reads back the draft', async () => {
    const first = await store.saveDraft(locationId, doc(), { updatedBy: null });
    expect(first.revision).toBe(1);

    const second = await store.saveDraft(locationId, doc({ name: 'v2' }), { expectedRevision: 1 });
    expect(second.revision).toBe(2);

    await expect(
      store.saveDraft(locationId, doc({ name: 'stale' }), { expectedRevision: 1 }),
    ).rejects.toBeInstanceOf(MenuDraftConflictError);

    const read = await store.getDraft(locationId);
    expect(read?.revision).toBe(2);
    expect(read?.document.name).toBe('v2');
    expect(read?.document.policies.couponStacking).toBe('ONE_ORDER_COUPON_PLUS_LINE_DEALS');
  });

  it('publishes increasing versions, each an immutable copy of the draft at that moment', async () => {
    expect(await store.getLatestPublished(locationId)).toBeUndefined();

    const v1 = await store.publish(locationId, { notes: 'first' });
    expect(v1.version).toBe(1);
    expect(v1.document.name).toBe('v2');
    expect(v1.checksum).toBe(menuChecksum(v1.document));

    await store.saveDraft(locationId, doc({ name: 'v3' }), { expectedRevision: 2 });
    const v2 = await store.publish(locationId);
    expect(v2.version).toBe(2);
    expect(v2.document.name).toBe('v3');
    expect(v2.checksum).not.toBe(v1.checksum);

    const latest = await store.getLatestPublished(locationId);
    expect(latest?.id).toBe(v2.id);
    const byId = await store.getPublishedById(v1.id);
    expect(byId?.document.name).toBe('v2');

    const versions = await store.listVersions(locationId);
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions[1]?.notes).toBe('first');

    await expect(
      db.updateTable('menu_versions').set({ notes: 'edited' }).where('id', '=', v1.id).execute(),
    ).rejects.toThrow(/append-only/);
    await expect(db.deleteFrom('menu_versions').where('id', '=', v1.id).execute()).rejects.toThrow(
      /append-only/,
    );
  });

  it('publishes only the draft revision the publisher reviewed', async () => {
    const draft = await store.getDraft(locationId);
    const reviewed = draft?.revision ?? 0;
    await store.saveDraft(locationId, doc({ name: 'someone else' }), {
      expectedRevision: reviewed,
    });
    const refused = store.publish(locationId, { expectedRevision: reviewed });
    await expect(refused).rejects.toBeInstanceOf(MenuDraftConflictError);
    await expect(refused).rejects.toMatchObject({
      expectedRevision: reviewed,
      actualRevision: reviewed + 1,
    });
    expect((await store.listVersions(locationId)).map((v) => v.version)).toEqual([2, 1]);

    const published = await store.publish(locationId, { expectedRevision: reviewed + 1 });
    expect(published.version).toBe(3);
    expect(published.document.name).toBe('someone else');
  });

  it('checks the revision under the publishing lock: a save committing meanwhile is caught', async () => {
    const reviewed = (await store.getDraft(locationId))?.revision ?? 0;
    let releaseSave!: () => void;
    const saveMayCommit = new Promise<void>((resolve) => (releaseSave = resolve));
    let saveHoldsLock!: () => void;
    const lockTaken = new Promise<void>((resolve) => (saveHoldsLock = resolve));
    // Another manager's save holds the draft row and has bumped the revision, not yet committed.
    const save = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('menu_drafts')
        .select('revision')
        .where('location_id', '=', locationId)
        .forUpdate()
        .execute();
      await trx
        .updateTable('menu_drafts')
        .set({ revision: reviewed + 1 })
        .where('location_id', '=', locationId)
        .execute();
      saveHoldsLock();
      await saveMayCommit;
    });
    await lockTaken;
    const publish = store.publish(locationId, { expectedRevision: reviewed });
    const settled = publish.then(
      () => 'published',
      () => 'refused',
    );
    // The publish waits on the row lock rather than reading the old revision.
    await new Promise((resolve) => setTimeout(resolve, 150));
    releaseSave();
    await save;
    expect(await settled).toBe('refused');
    await expect(publish).rejects.toBeInstanceOf(MenuDraftConflictError);
    expect((await store.listVersions(locationId))[0]?.version).toBe(3);
  });

  it('refuses to publish a removed item id coming back (A9-02); drafts and same ids are fine', async () => {
    const loc = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'menu_ids',
        name: 'Menu Ids',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const cheese = doc().items[0]!;
    const pepperoni = { ...cheese, id: 'pizza_pepperoni', name: 'Pepperoni' };
    const with_ = (items: (typeof cheese)[]) => ({ ...doc(), locationId: loc, items });

    await store.saveDraft(loc, with_([cheese, pepperoni]));
    await store.publish(loc); // v1: cheese + pepperoni
    await store.publish(loc); // v2: the same ids again
    await store.saveDraft(loc, with_([cheese]));
    await store.publish(loc); // v3: pepperoni deleted

    // A new item reusing the deleted id: the draft saves, the publish is refused.
    const reused = { ...pepperoni, name: 'Veggie' };
    const draft = await store.saveDraft(loc, with_([cheese, reused]));
    const refused = store.publish(loc, { expectedRevision: draft.revision });
    await expect(refused).rejects.toBeInstanceOf(MenuIdReuseError);
    await expect(refused).rejects.toMatchObject({
      itemIds: ['pizza_pepperoni'],
      issues: [{ path: 'items.1.id' }],
    });
    await expect(refused).rejects.toThrow(
      /These ids were used before for items that were removed: pizza_pepperoni\. Give the new items new ids\./,
    );
    expect((await store.listVersions(loc)).map((v) => v.version)).toEqual([3, 2, 1]);
    const events = await db
      .selectFrom('outbox_events')
      .select('id')
      .where('location_id', '=', loc)
      .execute();
    expect(events).toHaveLength(3);

    // A new id publishes.
    await store.saveDraft(loc, with_([cheese, { ...reused, id: 'pizza_veggie' }]));
    expect((await store.publish(loc)).version).toBe(4);
  });

  it('checksum is independent of key order', () => {
    const d1 = { ...doc(), name: 'x' };
    const d2 = { name: 'x', ...doc() };
    expect(menuChecksum(d1 as never)).toBe(menuChecksum(d2 as never));
  });
});
