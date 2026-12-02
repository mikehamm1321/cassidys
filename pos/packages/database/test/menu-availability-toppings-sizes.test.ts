import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MenuDocumentSchema, variantAvailable, type MenuDocument } from '@cassidys/contracts';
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
import {
  setItemAvailability,
  setModifierAvailability,
  setSizeAvailability,
} from '../src/menu/availability';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn(
    '[database] TEST_DATABASE_URL not set: skipping topping and size availability tests',
  );
}

/**
 * Q-80 (owner, 2026-11-22): one-tap sold out for a topping and for a size, built exactly as
 * the item tap (M8-T08b): from the latest published menu, the draft flag in the same
 * transaction, a new version, the menu-changed event and an audit row with who.
 */
describe.skipIf(baseUrl === undefined)('topping and size one-tap sold out (Q-80)', () => {
  let db: Db;
  let menus: MenuStore;
  const clock = fakeClock('2026-11-22T19:00:00.000Z');
  let actorId: string;
  let managerId: string;
  let deviceId: string;
  let sessionId: string;
  let locationId: string;
  let n = 0;
  const deps = () => ({ clock, idGen: systemIdGen });

  const versions = () =>
    db
      .selectFrom('menu_versions')
      .select(['id', 'version', 'document', 'checksum', 'published_by', 'notes'])
      .where('location_id', '=', locationId)
      .orderBy('version')
      .execute();
  const audits = (action: string) =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('action', '=', action)
      .orderBy('occurred_at')
      .execute();
  const menuEvents = () =>
    db
      .selectFrom('outbox_events')
      .select(['payload'])
      .where('location_id', '=', locationId)
      .where('topic', 'like', 'menu%')
      .execute();
  const draftRow = () =>
    db
      .selectFrom('menu_drafts')
      .selectAll()
      .where('location_id', '=', locationId)
      .executeTakeFirstOrThrow();
  const latest = async (): Promise<MenuDocument> => {
    const v = await menus.getLatestPublished(locationId);
    if (v === undefined) throw new Error('not published');
    return v.document;
  };

  const employee = async (role: string, name: string): Promise<string> => {
    const id = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id,
        location_id: locationId,
        display_name: name,
        role_id: role,
        pin_hash: 'x',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    return id;
  };
  const approval = async (challenge: string, permission = 'MENU_PUBLISH'): Promise<string> => {
    const id = systemIdGen.next();
    await db
      .insertInto('manager_overrides')
      .values({
        id,
        location_id: locationId,
        approved_by_employee_id: managerId,
        requested_by_session_id: sessionId,
        device_id: deviceId,
        permission,
        reason: 'Sold out',
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 120_000),
        consumed_at: null,
        challenge,
      })
      .execute();
    return id;
  };

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_database_menu_avail_q80');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-menu-avail-q80' });
    await resetAndMigrate(db);
    menus = new MenuStore(db, clock, systemIdGen);
  });
  beforeEach(async () => {
    locationId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: `avail_q80_${++n}`,
        name: 'Availability Q-80',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    deviceId = systemIdGen.next();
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
    actorId = await employee('CASHIER', 'Casey');
    managerId = await employee('MANAGER', 'Morgan');
    sessionId = systemIdGen.next();
    await db
      .insertInto('staff_sessions')
      .values({
        id: sessionId,
        location_id: locationId,
        employee_id: actorId,
        device_id: deviceId,
        token_hash: sessionId,
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 900,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
  });
  afterAll(async () => {
    await db.destroy();
  });

  describe('a topping', () => {
    const set = (modifierId: string, available: boolean) =>
      setModifierAvailability(db, locationId, { modifierId, available, actorId, deviceId }, deps());

    it('publishes the latest published menu with only that topping changed, never draft edits', async () => {
      const before = await latest();
      const edited = placeholderMenuInput(locationId);
      edited.name = 'Unpublished draft name';
      await menus.saveDraft(locationId, edited, { expectedRevision: 1, updatedBy: null });
      const eventsBefore = (await menuEvents()).length;

      const result = await set('mushroom', false);
      expect(result).toMatchObject({
        modifierId: 'mushroom',
        available: false,
        version: 2,
        changed: true,
      });
      const expected: MenuDocument = {
        ...before,
        modifiers: before.modifiers.map((m) =>
          m.id === 'mushroom' ? { ...m, available: false } : m,
        ),
      };
      const all = await versions();
      expect(MenuDocumentSchema.parse(all.at(-1)?.document)).toEqual(expected);
      expect(all.at(-1)?.checksum).toBe(menuChecksum(expected));
      expect(all.at(-1)?.notes).toBe('Mushroom: sold out');
      expect((await menuEvents()).length).toBe(eventsBefore + 1);

      // The draft has the flag and keeps its own edits; its revision moves on.
      const draft = await draftRow();
      expect(draft.revision).toBe(3);
      const raw = draft.document as {
        name: string;
        modifiers: { id: string; available?: boolean }[];
      };
      expect(raw.name).toBe('Unpublished draft name');
      expect(raw.modifiers.find((m) => m.id === 'mushroom')?.available).toBe(false);
      // The editor's next Publish keeps it sold out.
      const published = await menus.publish(locationId);
      expect(published.document.modifiers.find((m) => m.id === 'mushroom')?.available).toBe(false);

      const back = await set('mushroom', true);
      expect(back).toMatchObject({ available: true, changed: true });
      expect((await latest()).modifiers.find((m) => m.id === 'mushroom')?.available).toBe(true);
    });

    it('audits who did it, and a repeat tap does nothing', async () => {
      const result = await set('onion', false);
      const again = await set('onion', false);
      expect(again).toEqual({ ...result, changed: false });
      const rows = await audits('MENU_MODIFIER_AVAILABILITY');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_employee_id: actorId,
        device_id: deviceId,
        target_type: 'menu_modifier',
        target_id: 'onion',
        details: { modifierId: 'onion', from: true, to: false, version: result.version },
      });
      expect(await versions()).toHaveLength(2);
    });

    it('answers MODIFIER_NOT_FOUND for a topping the published menu does not have', async () => {
      await expect(set('no_such_topping', false)).rejects.toMatchObject({
        kind: 'MODIFIER_NOT_FOUND',
      });
      expect(await versions()).toHaveLength(1);
    });
  });

  describe('a size', () => {
    const set = (sizeKey: string, available: boolean) =>
      setSizeAvailability(db, locationId, { sizeKey, available, actorId, deviceId }, deps());

    it('marks the size out on every item that comes in it, and back to exactly the old menu', async () => {
      const before = await latest();
      const result = await set('large', false);
      const carrying = before.items
        .filter((i) => i.variants.some((v) => v.sizeKey === 'large'))
        .map((i) => i.id);
      expect(carrying.length).toBeGreaterThan(1);
      expect(result).toMatchObject({ sizeKey: 'large', available: false, changed: true });
      expect(result.itemIds).toEqual(carrying);
      const now = await latest();
      for (const item of now.items)
        for (const v of item.variants)
          expect(variantAvailable(v), `${item.id}/${v.id}`).toBe(v.sizeKey !== 'large');
      expect((await versions()).at(-1)?.notes).toBe('Large 14": sold out');

      const raw = (await draftRow()).document as {
        items: { variants: { sizeKey: string; available?: boolean }[] }[];
      };
      for (const item of raw.items)
        for (const v of item.variants)
          expect(v.available).toBe(v.sizeKey === 'large' ? false : undefined);

      await set('large', true);
      // Absent means in stock, so the document is exactly the first one again.
      expect(await latest()).toEqual(before);
      const rawBack = (await draftRow()).document as typeof raw;
      expect(rawBack.items.every((i) => i.variants.every((v) => !('available' in v)))).toBe(true);
    });

    /** Publishes the placeholder menu with Large turned off for these items, as the editor does. */
    const largeOffInBackOffice = async (...itemIds: string[]) => {
      const draft = placeholderMenuInput(locationId);
      for (const item of draft.items) {
        if (itemIds.length > 0 && !itemIds.includes(item.id)) continue;
        for (const v of item.variants) if (v.sizeKey === 'large') v.available = false;
      }
      await menus.saveDraft(locationId, draft, { expectedRevision: 1, updatedBy: null });
      await menus.publish(locationId);
      return latest();
    };
    const larges = (doc: MenuDocument) =>
      doc.items.flatMap((i) =>
        i.variants.filter((v) => v.sizeKey === 'large').map((v) => ({ item: i.id, ...v })),
      );

    it('a size turned off for one item in the back office stays off when the size comes back (R-89)', async () => {
      const before = await largeOffInBackOffice('pizza_combination');
      const out = await set('large', false);
      expect(out).toMatchObject({ available: false, changed: true });
      for (const v of larges(await latest())) {
        expect(v.available, v.item).toBe(false);
        // Only what the tap turned off carries its mark.
        expect(v.soldOutByTap, v.item).toBe(v.item === 'pizza_combination' ? undefined : true);
      }

      const back = await set('large', true);
      expect(back).toMatchObject({ available: true, changed: true });
      // Exactly the menu from before the tap: the combination's Large is still off.
      expect(await latest()).toEqual(before);
      expect(
        larges(await latest())
          .filter((v) => v.available === false)
          .map((v) => v.item),
      ).toEqual(['pizza_combination']);
      // The draft the same: its own "off for this item" is kept, the tap's marks are gone.
      const raw = (await draftRow()).document as {
        items: { id: string; variants: Record<string, unknown>[] }[];
      };
      for (const item of raw.items)
        for (const v of item.variants) {
          expect('soldOutByTap' in v, item.id).toBe(false);
          if (v['sizeKey'] === 'large')
            expect(v['available'], item.id).toBe(
              item.id === 'pizza_combination' ? false : undefined,
            );
        }
    });

    it('a size selling on the other items counts as in stock: it can be marked out, and "back" with nothing marked does nothing', async () => {
      await largeOffInBackOffice('pizza_combination');
      const count = (await versions()).length;
      // Nothing was tapped out: there is nothing to bring back, and nothing is published.
      expect(await set('large', true)).toMatchObject({ available: true, changed: false });
      expect(await versions()).toHaveLength(count);
      expect(await audits('MENU_SIZE_AVAILABILITY')).toHaveLength(0);
      // One item's Large being off does not stop the tap for the rest.
      expect(await set('large', false)).toMatchObject({ available: false, changed: true });
      expect(await versions()).toHaveLength(count + 1);
      expect((await audits('MENU_SIZE_AVAILABILITY'))[0]?.details).toMatchObject({
        from: true,
        to: false,
      });
    });

    it('a size turned off on every item in the back office is not the tap`s to change', async () => {
      await largeOffInBackOffice();
      const count = (await versions()).length;
      // Still out after "back": the answer says so, and the terminal tells the manager where.
      expect(await set('large', true)).toMatchObject({ available: false, changed: false });
      expect(await set('large', false)).toMatchObject({ available: false, changed: false });
      expect(await versions()).toHaveLength(count);
      expect(larges(await latest()).every((v) => v.soldOutByTap === undefined)).toBe(true);
    });

    it('an item brought back in the editor while the size is out can be marked out again, and all come back together', async () => {
      const before = await latest();
      await set('large', false);
      // The editor turns one item's Large back on and publishes (flag and mark both go).
      const draft = structuredClone((await draftRow()).document) as MenuDocument;
      const combo = draft.items.find((i) => i.id === 'pizza_combination');
      const variant = combo?.variants.find((v) => v.sizeKey === 'large');
      if (variant === undefined) throw new Error('no large combination');
      delete variant.available;
      delete variant.soldOutByTap;
      await menus.saveDraft(locationId, draft, {
        expectedRevision: (await draftRow()).revision,
        updatedBy: null,
      });
      await menus.publish(locationId);
      // Some tapped out, one selling: both taps have work to do.
      expect(await set('large', false)).toMatchObject({ available: false, changed: true });
      expect(larges(await latest()).every((v) => v.soldOutByTap === true)).toBe(true);
      expect(await set('large', true)).toMatchObject({ available: true, changed: true });
      expect(await latest()).toEqual(before);
    });

    it('audits the size with who, and refuses a size nobody has', async () => {
      const result = await set('medium', false);
      const rows = await audits('MENU_SIZE_AVAILABILITY');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_employee_id: actorId,
        target_type: 'menu_size',
        target_id: 'medium',
        details: { sizeKey: 'medium', from: true, to: false, menuVersionId: result.menuVersionId },
      });
      await expect(set('jumbo', false)).rejects.toMatchObject({ kind: 'SIZE_NOT_FOUND' });
    });

    it('refuses to mark out a size no pizza comes in (every drink and side), publishing nothing', async () => {
      const before = (await versions()).length;
      await expect(set('regular', false)).rejects.toMatchObject({ kind: 'SIZE_NOT_PIZZA' });
      expect(await versions()).toHaveLength(before);
      // Bringing one back is still accepted (an older mark can be undone); here: nothing to do.
      expect((await set('regular', true)).changed).toBe(false);
    });
  });

  describe("a manager's approval on a cashier's terminal", () => {
    it('is spent by the tap, recorded with who approved, and good once', async () => {
      const challenge = 'c'.repeat(64);
      const overrideId = await approval(challenge);
      const input = {
        sizeKey: 'large',
        available: false,
        actorId,
        deviceId,
        approval: { overrideId, sessionId, challenge },
      };
      const result = await setSizeAvailability(db, locationId, input, deps());
      expect(result.changed).toBe(true);
      const [row] = await audits('MENU_SIZE_AVAILABILITY');
      expect(row).toMatchObject({
        actor_employee_id: actorId,
        details: { approvedBy: managerId, overrideId },
      });
      const [used] = await audits('MANAGER_OVERRIDE_USED');
      expect(used).toMatchObject({
        actor_employee_id: managerId,
        target_type: 'menu_size',
        target_id: 'large',
      });
      expect((await versions()).at(-1)?.published_by).toBe(managerId);
      // Spent: the same approval cannot do a second tap.
      await expect(
        setSizeAvailability(db, locationId, { ...input, available: true }, deps()),
      ).rejects.toMatchObject({ kind: 'APPROVAL_SPENT' });
    });

    it('is refused for another change, another permission or another session', async () => {
      const good = 'a'.repeat(64);
      const wrongChallenge = await approval('b'.repeat(64));
      const wrongPermission = await approval(good, 'NO_SALE');
      const someoneElse = await approval(good);
      const tries = [
        { overrideId: wrongChallenge, sessionId, challenge: good },
        { overrideId: wrongPermission, sessionId, challenge: good },
        { overrideId: someoneElse, sessionId: systemIdGen.next(), challenge: good },
      ];
      for (const a of tries)
        await expect(
          setModifierAvailability(
            db,
            locationId,
            { modifierId: 'mushroom', available: false, actorId, deviceId, approval: a },
            deps(),
          ),
        ).rejects.toMatchObject({ kind: 'APPROVAL_SPENT' });
      expect(await versions()).toHaveLength(1);
    });

    it('works for an item tap too', async () => {
      const challenge = 'd'.repeat(64);
      const overrideId = await approval(challenge);
      const result = await setItemAvailability(
        db,
        locationId,
        {
          itemId: 'wings',
          available: false,
          actorId,
          deviceId,
          approval: { overrideId, sessionId, challenge },
        },
        deps(),
      );
      expect(result.changed).toBe(true);
      expect((await audits('MENU_ITEM_AVAILABILITY'))[0]).toMatchObject({
        details: { approvedBy: managerId },
      });
    });
  });
});
