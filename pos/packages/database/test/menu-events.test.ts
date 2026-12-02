import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { MENU_CHANGED_EVENT, MenuChangedPayloadSchema } from '@cassidys/contracts';
import { systemIdGen, type IdGen, type Uuid } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { setItemAvailability } from '../src/menu/availability';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping menu event tests');
}

/** Real ids, except that the n-th call (1-based) answers `id`: used to force a failed insert. */
function idsWithDuplicateAt(n: number, id: Uuid): IdGen {
  let calls = 0;
  return {
    next() {
      calls += 1;
      return calls === n ? id : systemIdGen.next();
    },
  };
}

describe.skipIf(baseUrl === undefined)('menu realtime events (M8-T08c)', () => {
  let db: Db;
  const clock = fakeClock('2026-11-07T19:00:00.000Z');
  const actorId = systemIdGen.next();
  let locationId: string;
  let n = 0;

  const events = () =>
    db
      .selectFrom('outbox_events')
      .select(['id', 'topic', 'event_type', 'payload'])
      .where('location_id', '=', locationId)
      .orderBy('created_at')
      .execute();
  const versions = () =>
    db
      .selectFrom('menu_versions')
      .select(['id', 'version'])
      .where('location_id', '=', locationId)
      .orderBy('version')
      .execute();

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_database_menu_events');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-menu-events-test' });
    await resetAndMigrate(db);
  });
  beforeEach(async () => {
    locationId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: `menu_events_${++n}`,
        name: 'Menu Events',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    await new MenuStore(db, clock, systemIdGen).saveDraft(
      locationId,
      placeholderMenuInput(locationId),
      { updatedBy: null },
    );
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('publish writes exactly one menu.changed event naming the new version, and nothing more', async () => {
    const published = await new MenuStore(db, clock, systemIdGen).publish(locationId);
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      topic: `menu.${locationId}`,
      event_type: MENU_CHANGED_EVENT,
    });
    expect(MenuChangedPayloadSchema.parse(rows[0]?.payload)).toEqual({
      menuVersionId: published.id,
      version: 1,
    });
  });

  it('a publish writes its event in the same transaction as its version', async () => {
    const published = await new MenuStore(db, clock, systemIdGen).publish(locationId);
    // xmin is the id of the transaction that wrote the row: one id means one commit, so no
    // terminal can hear of a version that is not there yet (or never will be).
    const version = await sql<{ xid: string }>`
      select xmin::text as xid from menu_versions where id = ${published.id}
    `.execute(db);
    const event = await sql<{ xid: string }>`
      select xmin::text as xid from outbox_events where location_id = ${locationId}
    `.execute(db);
    expect(event.rows).toHaveLength(1);
    expect(event.rows[0]?.xid).toBe(version.rows[0]?.xid);
  });

  it('a publish that fails leaves neither a version nor an event', async () => {
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.publish(locationId);
    const [existing] = await events();
    // The second id the publish asks for is its event's: reuse the first event's id so the
    // event insert fails after the version row is written.
    const failing = new MenuStore(db, clock, idsWithDuplicateAt(2, existing?.id as Uuid));
    await expect(failing.publish(locationId)).rejects.toThrow();
    expect(await versions()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
  });

  it('a sold-out tap writes exactly one event naming the new version; a no-op tap writes none', async () => {
    await new MenuStore(db, clock, systemIdGen).publish(locationId);
    const deps = { clock, idGen: systemIdGen };
    const tapped = await setItemAvailability(
      db,
      locationId,
      { itemId: 'pizza_cheese', available: false, actorId },
      deps,
    );
    const rows = await events();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ topic: `menu.${locationId}`, event_type: MENU_CHANGED_EVENT });
    expect(MenuChangedPayloadSchema.parse(rows[1]?.payload)).toEqual({
      menuVersionId: tapped.menuVersionId,
      version: 2,
    });

    // Already sold out: no new version, so nothing to tell the terminals.
    const again = await setItemAvailability(
      db,
      locationId,
      { itemId: 'pizza_cheese', available: false, actorId },
      deps,
    );
    expect(again.changed).toBe(false);
    expect(await events()).toHaveLength(2);
  });

  it('a sold-out tap that fails after its event is written leaves no event behind', async () => {
    await new MenuStore(db, clock, systemIdGen).publish(locationId);
    const audit = await db
      .insertInto('audit_logs')
      .values({
        id: systemIdGen.next(),
        location_id: locationId,
        occurred_at: clock.now(),
        actor_employee_id: actorId,
        device_id: null,
        action: 'TEST',
        target_type: 'test',
        target_id: 'test',
        reason: null,
        details: JSON.stringify({}),
        request_id: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // Ids in order: the version, its event, then the audit row; the audit insert collides.
    const failing = { clock, idGen: idsWithDuplicateAt(3, audit.id as Uuid) };
    await expect(
      setItemAvailability(
        db,
        locationId,
        { itemId: 'pizza_cheese', available: false, actorId },
        failing,
      ),
    ).rejects.toThrow();
    expect(await versions()).toHaveLength(1);
    expect(await events()).toHaveLength(1);
  });
});
