import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemClock, systemIdGen } from '@cassidys/domain';
import {
  cassidysMenu,
  cassidysMenuInput,
  ensureTestDatabase,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  describeMenu,
  FIRST_MENU_FILE_LOCATION,
  FirstMenuRefused,
  loadFirstMenu,
} from '../src/menu/first-menu';
import { MenuStore, MenuValidationError } from '../src/menu/store';
import { ensureLocation } from '../src/staff/setup';

/**
 * R-100 (2026-11-23): nothing put the shop's menu on a production hub. `hub:setup menu --file`
 * loads a menu file as the hub's first menu, once, and never over a menu that is there.
 */
const FILE = resolve(import.meta.dirname, '../seed/cassidys-menu.json');
const shopFile = (): unknown => JSON.parse(readFileSync(FILE, 'utf8'));

describe('the shop’s menu file (packages/database/seed/cassidys-menu.json)', () => {
  it('is the code’s Cassidy’s menu, exactly (run `pnpm --filter @cassidys/database menu:export` after a menu change)', () => {
    const fromCode: unknown = JSON.parse(
      JSON.stringify(cassidysMenuInput(FIRST_MENU_FILE_LOCATION)),
    );
    expect(shopFile()).toEqual(fromCode);
  });

  it('says in plain lines what a hub gets: counts, hours, tax, delivery', () => {
    const doc = cassidysMenu('loc');
    expect(describeMenu(doc)).toEqual([
      `Menu: Cassidy's Pizza menu (owner-supplied 2026-11-07; open items per Q-26…Q-30)`,
      `${String(doc.categories.length)} categories, ${String(doc.items.length)} items, ${String(doc.modifiers.length)} toppings and choices, ${String(doc.combos.length)} specials, ${String(doc.coupons.length)} coupons`,
      'Tax: Prepared food 9.75%, Beverage 9.75%',
      'Opening hours: SUN 11:00–22:00, MON 11:00–22:00, TUE 11:00–22:00, WED 11:00–22:00, THU 11:00–22:00, FRI 11:00–23:00, SAT 11:00–23:00',
      'Last orders: SUN 21:50 (delivery 21:00), MON 21:50 (delivery 21:00), TUE 21:50 (delivery 21:00), WED 21:50 (delivery 21:00), THU 21:50 (delivery 21:00), FRI 22:50 (delivery 22:00), SAT 22:50 (delivery 22:00)',
      'Delivery: Within 2 miles of the shop (fee $7.00, minimum $25.00). The delivery fee is taxed.',
      'Prices are marked "placeholder": the owner has not confirmed every price yet.',
    ]);
    expect(doc.categories.length).toBeGreaterThan(5);
    expect(doc.items.length).toBeGreaterThan(30);
  });

  it('names the delivery areas, no hours and an untaxed fee when that is what the menu has', () => {
    const doc = cassidysMenu('loc');
    doc.hours = {};
    doc.lastOrder = {};
    doc.status = 'verified';
    doc.delivery = {
      feeTaxable: false,
      zones: [
        {
          id: 'radius',
          name: 'Within 2 miles of the shop',
          feeCents: 700,
          minimumSubtotalCents: 2500,
          shape: { kind: 'RADIUS_MILES', miles: 2, center: { latitude: 36.9, longitude: -121.7 } },
          active: true,
        },
        { id: 'old', name: 'Old area', feeCents: 500, minimumSubtotalCents: 0, active: false },
      ],
    };
    const lines = describeMenu(doc);
    expect(lines).toContain(
      'Opening hours: none, so the website and the phone agent take orders at any hour.',
    );
    expect(lines).toContain(
      'Delivery: Within 2 miles of the shop (fee $7.00, minimum $25.00); switched off: Old area. The delivery fee is not taxed.',
    );
    doc.delivery.zones = [];
    expect(describeMenu(doc)).toContain(
      'Delivery: no delivery area yet, so delivery orders are refused until one is drawn in the back office (Editor, Delivery). The delivery fee is not taxed.',
    );
    expect(lines.some((l) => l.startsWith('Last orders'))).toBe(false);
    expect(lines.some((l) => l.includes('placeholder'))).toBe(false);
  });
});

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('hub:setup menu: the first menu of a hub (R-100)', () => {
  let db: Db;
  let store: MenuStore;
  let n = 0;
  let locationId = '';
  const load = (document: unknown) =>
    loadFirstMenu(db, {
      locationId,
      document,
      source: 'cassidys-menu.json',
      clock: systemClock,
      ids: systemIdGen,
    });
  const versions = async () =>
    (
      await db
        .selectFrom('menu_versions')
        .select(['version', 'notes'])
        .where('location_id', '=', locationId)
        .orderBy('version')
        .execute()
    ).map((v) => ({ version: v.version, notes: v.notes }));

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_first_menu'),
    });
    await resetAndMigrate(db);
    store = new MenuStore(db, systemClock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  beforeEach(async () => {
    n += 1;
    locationId = (
      await ensureLocation(db, {
        slug: `first_menu_${String(n)}`,
        name: "Cassidy's Pizza",
        timeZone: 'America/Los_Angeles',
        cutoff: '04:00',
        ids: systemIdGen,
      })
    ).id;
  });

  it('loads the shop’s file as version 1, with the owner’s hours and the taxed fee, and tells the screens', async () => {
    const result = await load(shopFile());
    expect(result).toMatchObject({ status: 'LOADED', version: 1 });
    const published = await store.getLatestPublished(locationId);
    // The file's own location is a marker: the hub's is used.
    expect(published?.document).toEqual(cassidysMenu(locationId));
    expect(published?.document.hours.SUN).toEqual([{ open: '11:00', close: '22:00' }]);
    expect(published?.document.hours.FRI).toEqual([{ open: '11:00', close: '23:00' }]);
    expect(published?.document.delivery.feeTaxable).toBe(true);
    expect(await versions()).toEqual([
      { version: 1, notes: 'First menu, loaded by hub:setup menu from cassidys-menu.json' },
    ]);
    // The back office opens on the same menu as its draft.
    expect((await store.getDraft(locationId))?.document).toEqual(published?.document);
    expect(result.lines).toEqual(describeMenu(cassidysMenu(locationId)));
    // Screens already open are told, as on any publish.
    const told = await db
      .selectFrom('outbox_events')
      .select(['event_type'])
      .where('location_id', '=', locationId)
      .execute();
    expect(told.map((t) => t.event_type)).toEqual(['menu.changed']);
  });

  it('run again with the same file, it changes nothing and says so', async () => {
    await load(shopFile());
    const draft = await store.getDraft(locationId);
    const again = await load(shopFile());
    expect(again).toMatchObject({ status: 'ALREADY_LOADED', version: 1 });
    expect(await versions()).toHaveLength(1);
    expect((await store.getDraft(locationId))?.revision).toBe(draft?.revision);
  });

  it('never replaces a menu the hub already has: another file is refused, nothing changes', async () => {
    await load(shopFile());
    const other = cassidysMenuInput('x');
    other.name = 'Another menu';
    const refused = await load(other).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(FirstMenuRefused);
    expect((refused as FirstMenuRefused).reason).toBe('HAS_MENU');
    expect((refused as FirstMenuRefused).message).toBe(
      'This hub already has a menu (version 1). Nothing was changed: a menu is changed in the back office (Editor, then Changes).',
    );
    expect(await versions()).toHaveLength(1);
    expect((await store.getLatestPublished(locationId))?.document.name).toBe(
      cassidysMenu('x').name,
    );
  });

  it('a menu changed in the back office since is not "already loaded": the same file is refused', async () => {
    await load(shopFile());
    const edited = cassidysMenuInput(locationId);
    edited.hours = { MON: [{ open: '12:00', close: '20:00' }] };
    await store.saveDraft(locationId, edited, { updatedBy: null });
    await store.publish(locationId);
    const refused = await load(shopFile()).catch((e: unknown) => e);
    expect((refused as FirstMenuRefused).reason).toBe('HAS_MENU');
    expect((refused as FirstMenuRefused).message).toContain('(version 2)');
    expect((await store.getLatestPublished(locationId))?.document.hours).toEqual({
      MON: [{ open: '12:00', close: '20:00' }],
    });
  });

  it('a draft someone started in the back office is not written over', async () => {
    const started = cassidysMenuInput(locationId);
    started.name = 'Typed by hand';
    await store.saveDraft(locationId, started, { updatedBy: null });
    const refused = await load(shopFile()).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(FirstMenuRefused);
    expect((refused as FirstMenuRefused).reason).toBe('HAS_DRAFT');
    expect((refused as FirstMenuRefused).message).toBe(
      'This hub has a menu draft that was started in the back office and never published. Nothing was changed: publish that draft in the back office (Changes), or load the file on a hub with no draft.',
    );
    expect(await versions()).toEqual([]);
    expect((await store.getDraft(locationId))?.document.name).toBe('Typed by hand');
  });

  it('a first try that saved the draft and stopped before publishing is finished by the next', async () => {
    await store.saveDraft(locationId, cassidysMenuInput(locationId), { updatedBy: null });
    const result = await load(shopFile());
    expect(result).toMatchObject({ status: 'LOADED', version: 1 });
    expect((await store.getDraft(locationId))?.revision).toBe(1);
    expect((await store.getLatestPublished(locationId))?.document).toEqual(
      cassidysMenu(locationId),
    );
  });

  it.each([
    ['not a menu at all', ['a', 'list'], /root|expected object/i],
    ['a price in dollars and cents', 'FLOAT', /items\.0\.variants\.0\.priceCents/],
    ['no tax category', 'NO_TAX', /taxCategories/],
    ['an hour that is not a time', 'BAD_HOUR', /hours\.MON\.0\.open/],
  ])('refuses %s, names the place, and saves nothing', async (_name, kind, where) => {
    const doc = cassidysMenuInput('x') as unknown as Record<string, unknown>;
    let file: unknown = doc;
    if (kind === 'FLOAT') {
      const items = doc['items'] as { variants: { priceCents: number }[] }[];
      const first = items[0]?.variants[0];
      if (first) first.priceCents = 7.19;
    } else if (kind === 'NO_TAX') doc['taxCategories'] = [];
    else if (kind === 'BAD_HOUR') doc['hours'] = { MON: [{ open: '11am', close: '22:00' }] };
    else file = kind;
    const refused = await load(file).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(MenuValidationError);
    expect((refused as MenuValidationError).message).toMatch(where);
    expect(await versions()).toEqual([]);
    expect(await store.getDraft(locationId)).toBeUndefined();
  });
});
