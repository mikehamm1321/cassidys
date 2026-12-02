import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { hashPin, verifyPin } from '../src/staff/crypto';
import { createFirstOwner, ensureLocation, obviousPin, SetupError } from '../src/staff/setup';

/** M10-T03b (threat T-07, risk R-26): the first owner on a production hub, with their own PIN. */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('hub setup: location and first owner (M10-T03b)', () => {
  let db: Db;
  const now = new Date('2026-11-10T08:00:00.000Z');
  const location = (slug: string) =>
    ensureLocation(db, {
      slug,
      name: "Cassidy's Pizza",
      timeZone: 'America/Los_Angeles',
      cutoff: '04:00',
      ids: systemIdGen,
    });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hub_setup'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('creates the location once and never changes it', async () => {
    const first = await location('shop_main');
    expect(first.created).toBe(true);
    const again = await ensureLocation(db, {
      slug: 'shop_main',
      name: 'Another name',
      timeZone: 'UTC',
      cutoff: '05:00',
      ids: systemIdGen,
    });
    expect(again).toEqual({ id: first.id, created: false });
    const row = await db
      .selectFrom('locations')
      .select(['name', 'timezone', 'business_day_cutoff'])
      .where('id', '=', first.id)
      .executeTakeFirstOrThrow();
    expect(row.name).toBe("Cassidy's Pizza");
    expect(row.timezone).toBe('America/Los_Angeles');
  });

  it.each([
    [{ slug: 'Bad Slug' }, /location id/],
    [{ timeZone: 'Mars/Olympus' }, /time zone/],
    [{ cutoff: '4am' }, /cutoff/],
    [{ name: '   ' }, /shop name/],
  ])('refuses a bad location detail %o', async (bad, message) => {
    await expect(
      ensureLocation(db, {
        slug: 'shop_bad',
        name: "Cassidy's Pizza",
        timeZone: 'America/Los_Angeles',
        cutoff: '04:00',
        ids: systemIdGen,
        ...bad,
      }),
    ).rejects.toThrow(message);
  });

  it('creates the first owner with their PIN (hashed), audited, and only once', async () => {
    const { id } = await location('shop_owner');
    const { employeeId } = await createFirstOwner(db, {
      locationId: id,
      displayName: '  Sam  ',
      pin: '5831',
      now,
      ids: systemIdGen,
    });
    const row = await db
      .selectFrom('employees')
      .selectAll()
      .where('id', '=', employeeId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ display_name: 'Sam', role_id: 'OWNER', active: true });
    // Stored as a salted hash, never the PIN. Not `not.toContain('5831')`: a random hash can
    // hold those four digits by chance (R-116).
    expect(row.pin_hash).not.toBe('5831');
    expect(row.pin_hash.length).toBeGreaterThan(40);
    expect(await verifyPin('5831', row.pin_hash)).toBe(true);
    expect(await verifyPin('5832', row.pin_hash)).toBe(false);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'target_id', 'details'])
      .where('target_id', '=', employeeId)
      .execute();
    // The whole row is pinned: nothing of the PIN can be in it (the id is random and may hold
    // any four digits by chance, so the text is not searched: R-116).
    expect(audit).toEqual([{ action: 'FIRST_OWNER_CREATED', target_id: employeeId, details: {} }]);
    await expect(
      createFirstOwner(db, {
        locationId: id,
        displayName: 'Mallory',
        pin: '7294',
        now,
        ids: systemIdGen,
      }),
    ).rejects.toMatchObject({ kind: 'OWNER_EXISTS' });
  });

  it('refuses a PIN another active employee uses (sign-in is by PIN alone)', async () => {
    const { id } = await location('shop_pin_clash');
    // A cook already uses 5831; the owner left (inactive), so setup runs again.
    for (const [role, active] of [
      ['COOK', true],
      ['OWNER', false],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id: systemIdGen.next(),
          location_id: id,
          display_name: role,
          role_id: role,
          pin_hash: await hashPin('5831'),
          active,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    await expect(
      createFirstOwner(db, {
        locationId: id,
        displayName: 'Sam',
        pin: '5831',
        now,
        ids: systemIdGen,
      }),
    ).rejects.toMatchObject({ kind: 'PIN_IN_USE' });
    await expect(
      createFirstOwner(db, {
        locationId: id,
        displayName: 'Sam',
        pin: '7294',
        now,
        ids: systemIdGen,
      }),
    ).resolves.toBeDefined();
  });

  it('two setups at once make one owner', async () => {
    const { id } = await location('shop_race');
    const results = await Promise.allSettled([
      createFirstOwner(db, {
        locationId: id,
        displayName: 'A',
        pin: '5831',
        now,
        ids: systemIdGen,
      }),
      createFirstOwner(db, {
        locationId: id,
        displayName: 'B',
        pin: '7294',
        now,
        ids: systemIdGen,
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const owners = await db
      .selectFrom('employees')
      .select('id')
      .where('location_id', '=', id)
      .where('role_id', '=', 'OWNER')
      .execute();
    expect(owners).toHaveLength(1);
  });

  it.each(['1234', '0000', '9876', '123456', '12a4', '123', '1234567'])(
    'refuses PIN %s for the owner',
    async (pin) => {
      const { id } = await location('shop_pins');
      await expect(
        createFirstOwner(db, { locationId: id, displayName: 'Sam', pin, now, ids: systemIdGen }),
      ).rejects.toBeInstanceOf(SetupError);
    },
  );

  it('knows an obvious PIN', () => {
    expect(
      ['1111', '4567', '3210', '654321', '7890', '1212', '1122', '2580', '6969'].every(obviousPin),
    ).toBe(true);
    expect(['5831', '1243', '9031', '1357', '274915'].some(obviousPin)).toBe(false);
  });

  it('needs the location to exist', async () => {
    await expect(
      createFirstOwner(db, {
        locationId: systemIdGen.next(),
        displayName: 'Sam',
        pin: '5831',
        now,
        ids: systemIdGen,
      }),
    ).rejects.toMatchObject({ kind: 'NO_LOCATION' });
  });
});
