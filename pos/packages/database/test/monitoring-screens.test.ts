import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SCREEN_QUIET_AFTER_SECONDS, type SupportApp } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import {
  createDb,
  databaseChecks,
  quietScreensCheck,
  quietScreensSentence,
  resetAndMigrate,
  SCREEN_UNUSED_AFTER_HOURS,
  SCREENS_NAMED_MAX,
  StaffStore,
  SupportIncidentStore,
  newToken,
  tokenHash,
  type Db,
  type QuietScreen,
} from '../src';

/**
 * Support S0 "screens gone quiet" (SUPPORT_AGENTS.md §4.1): one `screens` check for every
 * paired screen that stopped checking in without being closed.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: quiet screen check tests skipped');

const screen = (name: string, app: SupportApp = 'KDS'): QuietScreen => ({
  deviceId: systemIdGen.next(),
  name,
  app,
  appVersion: '1.0.0',
  lastAt: '2026-11-16T18:00:00.000Z',
});

describe('quiet screens sentence', () => {
  it('names one screen by what it is and the name staff gave it', () => {
    expect(quietScreensSentence([screen('Kitchen 1')])).toBe(
      "The kitchen screen 'Kitchen 1' has stopped checking in. It may be frozen, switched off without closing, or off the network.",
    );
  });

  it(`names up to ${String(SCREENS_NAMED_MAX)} and counts the rest`, () => {
    expect(SCREENS_NAMED_MAX).toBe(3);
    expect(quietScreensSentence([screen('Kitchen 1'), screen('Front 1', 'POS')])).toBe(
      "The kitchen screen 'Kitchen 1' and the order terminal 'Front 1' have stopped checking in. They may be frozen, switched off without closing, or off the network.",
    );
    expect(
      quietScreensSentence([
        screen('Kitchen 1'),
        screen('Front 1', 'POS'),
        screen('Office', 'ADMIN'),
      ]),
    ).toBe(
      "The kitchen screen 'Kitchen 1', the order terminal 'Front 1' and the back-office screen 'Office' have stopped checking in. They may be frozen, switched off without closing, or off the network.",
    );
    const five = ['A', 'B', 'C', 'D', 'E'].map((n) => screen(n, 'DRIVER'));
    expect(quietScreensSentence(five)).toBe(
      "The driver screen 'A', the driver screen 'B', the driver screen 'C' and 2 more screens have stopped checking in. They may be frozen, switched off without closing, or off the network.",
    );
    expect(quietScreensSentence(five.slice(0, 4))).toMatch(/'C' and 1 more screen have stopped/);
  });

  it('cannot be broken out of its quotes by a name', () => {
    expect(quietScreensSentence([screen("Bob's tablet")])).toContain("'Bob’s tablet'");
  });
});

describe.skipIf(!base)('screens check against the hub database', () => {
  let db: Db, staff: StaffStore, store: SupportIncidentStore;
  const clock = fakeClock('2026-11-16T18:00:00Z');
  const quietFor = (seconds: number) => new Date(clock.now().getTime() - seconds * 1000);
  const loc = systemIdGen.next();

  async function location(id: string, name: string) {
    await db
      .insertInto('locations')
      .values({
        id,
        slug: id,
        name,
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
  }

  async function device(locationId: string, name: string) {
    const id = systemIdGen.next();
    await staff.registerDevice({
      id,
      locationId,
      kind: 'KDS',
      name,
      tokenHash: tokenHash(newToken()),
      now: clock.now(),
    });
    return id;
  }

  const checkIn = (
    locationId: string,
    id: string,
    at: Date,
    closing = false,
    app: SupportApp = 'KDS',
  ) => store.checkIn(locationId, id, app, '1.0.0', closing, at);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_monitoring_screens'),
    });
    await resetAndMigrate(db);
    staff = new StaffStore(db);
    store = new SupportIncidentStore(db, systemIdGen);
    await location(loc, 'Watsonville');
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('is ok with no screen, and warns (never critical) for a screen that went quiet unclosed', async () => {
    expect(await quietScreensCheck(db, clock, systemIdGen)).toEqual({
      id: 'screens',
      severity: 'ok',
      summary: 'Every screen in use is checking in',
    });
    const kitchen = await device(loc, 'Kitchen 1');
    await checkIn(loc, kitchen, quietFor(SCREEN_QUIET_AFTER_SECONDS - 1));
    expect((await quietScreensCheck(db, clock, systemIdGen)).severity).toBe('ok');
    await checkIn(loc, kitchen, quietFor(SCREEN_QUIET_AFTER_SECONDS + 1));
    expect(await quietScreensCheck(db, clock, systemIdGen)).toEqual({
      id: 'screens',
      severity: 'warning',
      summary:
        "The kitchen screen 'Kitchen 1' has stopped checking in. It may be frozen, switched off without closing, or off the network.",
    });
    // It is one of the database checks the monitor collects.
    const all = await databaseChecks(db, clock, systemIdGen);
    expect(all.filter((c) => c.id === 'screens')).toHaveLength(1);
    // Back: ok again.
    await checkIn(loc, kitchen, clock.now());
    expect((await quietScreensCheck(db, clock, systemIdGen)).severity).toBe('ok');
  });

  it('leaves out a screen closed on purpose', async () => {
    const closed = await device(loc, 'Closed tablet');
    await checkIn(loc, closed, quietFor(600), true);
    expect((await quietScreensCheck(db, clock, systemIdGen)).severity).toBe('ok');
    // Opened again and then silent: it counts.
    await checkIn(loc, closed, quietFor(300), false);
    expect((await quietScreensCheck(db, clock, systemIdGen)).summary).toContain("'Closed tablet'");
    await checkIn(loc, closed, quietFor(200), true);
    expect((await quietScreensCheck(db, clock, systemIdGen)).severity).toBe('ok');
  });

  it(`leaves out a screen not used for ${String(SCREEN_UNUSED_AFTER_HOURS)} hours`, async () => {
    expect(SCREEN_UNUSED_AFTER_HOURS).toBe(12);
    const spare = await device(loc, 'Spare');
    await checkIn(loc, spare, quietFor(SCREEN_UNUSED_AFTER_HOURS * 3600 + 1));
    expect((await quietScreensCheck(db, clock, systemIdGen)).severity).toBe('ok');
    await checkIn(loc, spare, quietFor(SCREEN_UNUSED_AFTER_HOURS * 3600));
    expect((await quietScreensCheck(db, clock, systemIdGen)).summary).toContain("'Spare'");
    await checkIn(loc, spare, clock.now());
  });

  it('leaves out a revoked device', async () => {
    const gone = await device(loc, 'Unpaired');
    await checkIn(loc, gone, quietFor(600));
    expect((await quietScreensCheck(db, clock, systemIdGen)).summary).toContain("'Unpaired'");
    await staff.revokeDevice(gone, clock.now());
    expect((await quietScreensCheck(db, clock, systemIdGen)).severity).toBe('ok');
  });

  it('is one check for many screens: three named, the longest quiet first, the rest counted', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const id = await device(loc, `Screen ${String(i)}`);
      ids.push(id);
      await checkIn(loc, id, quietFor(1000 - i * 10), false, 'POS');
    }
    const result = await quietScreensCheck(db, clock, systemIdGen);
    expect(result).toEqual({
      id: 'screens',
      severity: 'warning',
      summary:
        "The order terminal 'Screen 1', the order terminal 'Screen 2', the order terminal 'Screen 3' and 2 more screens have stopped checking in. They may be frozen, switched off without closing, or off the network.",
    });
    for (const id of ids) await checkIn(loc, id, clock.now(), true, 'POS');
  });

  it('names the location when the hub serves more than one', async () => {
    const other = systemIdGen.next();
    await location(other, 'Aptos');
    const tablet = await device(other, 'Pass');
    await checkIn(other, tablet, quietFor(600));
    expect((await quietScreensCheck(db, clock, systemIdGen)).summary).toBe(
      "Aptos: The kitchen screen 'Pass' has stopped checking in. It may be frozen, switched off without closing, or off the network.",
    );
  });
});
