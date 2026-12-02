import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { createMigrator, migrateToLatest, resetAndMigrate } from '../src/migrate';
import { TillError, TillStore } from '../src/reports/till';
import { businessDayFixture } from './helpers/business-day-fixture';

/**
 * RPT-S4 (owner, 2026-12-01): the register's opening and closing till. The fixture's clock is
 * Tuesday 2026-11-10, noon in Watsonville (business day 2026-11-10).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('the till: opening, closing, difference', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({ connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_till') });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  const setup = async () => {
    const f = await businessDayFixture(db);
    const store = new TillStore(db, f.clock, systemIdGen);
    const context = { actor: f.actor, canSave: true };
    const save = (
      businessDate: string,
      openingCents: number | null,
      closingCents: number | null,
      expectedVersion: number,
      ctx = context,
    ) =>
      store.save(f.locationId, { businessDate, openingCents, closingCents, expectedVersion }, ctx);
    return { f, store, save };
  };
  const kind = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      return error instanceof TillError ? error.kind : String(error);
    }
    return 'saved';
  };

  it('records the two counts, works out the difference and suggests the next opening', async () => {
    const { f, save } = await setup();
    expect((await f.review()).till).toEqual({
      saved: null,
      suggestedOpeningCents: null,
      suggestedFrom: null,
    });
    // Monday: $200.00 in, $185.00 left for Tuesday: 15.00 less in the register.
    expect(await save('2026-11-09', 20000, 18500, 0)).toMatchObject({
      businessDate: '2026-11-09',
      openingCents: 20000,
      closingCents: 18500,
      differenceCents: -1500,
      version: 1,
      updatedByName: 'Synthetic manager',
    });
    // Tuesday's opening is suggested from Monday's closing till.
    const tuesday = await f.review();
    expect(tuesday.till).toEqual({
      saved: null,
      suggestedOpeningCents: 18500,
      suggestedFrom: '2026-11-09',
    });
    // The morning: the opening alone; no difference until both are typed.
    expect(await save('2026-11-10', 18500, null, 0)).toMatchObject({
      openingCents: 18500,
      closingCents: null,
      differenceCents: null,
      version: 1,
    });
    // A second screen that still saw nothing saved is refused, not written over.
    expect(await kind(save('2026-11-10', 20000, null, 0))).toBe('CHANGED');
    // The night: the closing till over the version seen.
    expect(await save('2026-11-10', 18500, 20000, 1)).toMatchObject({
      differenceCents: 1500,
      version: 2,
    });
    // Saving a till never makes the day's review stale: it is not part of the token.
    const after = await f.review();
    expect(after.reviewToken).toBe(tuesday.reviewToken);
    expect(after.till?.saved).toMatchObject({
      openingCents: 18500,
      closingCents: 20000,
      version: 2,
    });
    // Every save is in the activity log with what it was before.
    const audit = await db
      .selectFrom('audit_logs')
      .select(['details'])
      .where('location_id', '=', f.locationId)
      .where('action', '=', 'TILL_SAVED')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute();
    expect(audit.map((a) => a.details)).toContainEqual({
      businessDate: '2026-11-10',
      before: { openingCents: 18500, closingCents: null },
      after: { openingCents: 18500, closingCents: 20000 },
    });
    expect(audit).toHaveLength(3);
  });

  it('refuses tomorrow, a cashier, a typo-sized amount and an empty save', async () => {
    const { save, f } = await setup();
    expect(await kind(save('2026-11-11', 20000, null, 0))).toBe('FUTURE_DAY');
    expect(await kind(save('2026-11-10', 20000, null, 0, { actor: f.actor, canSave: false }))).toBe(
      'FORBIDDEN',
    );
    expect(await kind(save('2026-11-10', 500001, null, 0))).toMatch(/ZodError|too_big|5000/i);
    expect(await kind(save('2026-11-10', null, null, 0))).toMatch(/opening till, the closing/);
    expect(await kind(save('2026-11-10', -1, null, 0))).toMatch(/ZodError|too_small/i);
  });

  it('freezes the till when the day closes, in the store and in the database', async () => {
    const { f, save } = await setup();
    await save('2026-11-10', 20000, 21000, 0);
    const view = await f.review();
    await f.store.close(
      f.locationId,
      { businessDate: '2026-11-10', reviewToken: view.reviewToken },
      f.context,
    );
    expect(await kind(save('2026-11-10', 20000, 22000, 1))).toBe('ALREADY_CLOSED');
    // Straight into the table, the guard refuses too: a change, a removal, a new row.
    const refused = async (statement: ReturnType<typeof sql>) => {
      try {
        await db.transaction().execute((trx) => statement.execute(trx));
        return 'written';
      } catch (error) {
        return String(error);
      }
    };
    expect(
      await refused(
        sql`UPDATE business_day_tills SET closing_cents = 1 WHERE location_id = ${f.locationId}`,
      ),
    ).toMatch(/closed; its till can no longer change/);
    expect(
      await refused(sql`DELETE FROM business_day_tills WHERE location_id = ${f.locationId}`),
    ).toMatch(/closed; its till can no longer change/);
    // A new row for the closed day: the guard runs before the key is even checked.
    expect(
      await refused(
        sql`INSERT INTO business_day_tills (location_id, business_date, opening_cents, version,
              updated_by_employee_id, updated_at)
            VALUES (${f.locationId}, '2026-11-10', 1, 1, ${f.actor.employeeId}, now())`,
      ),
    ).toMatch(/closed; its till can no longer change/);
    // The closed day still shows its till, and the close's audit entry holds it.
    expect((await f.review('2026-11-10')).till?.saved).toMatchObject({
      openingCents: 20000,
      closingCents: 21000,
      differenceCents: 1000,
    });
    const closed = await db
      .selectFrom('audit_logs')
      .select('details')
      .where('location_id', '=', f.locationId)
      .where('action', '=', 'BUSINESS_DAY_CLOSED')
      .executeTakeFirstOrThrow();
    expect(closed.details['till']).toEqual({ openingCents: 20000, closingCents: 21000 });
  });

  it('reports each day with a till, the days without one and the total difference', async () => {
    const { f, store, save } = await setup();
    await save('2026-11-08', 20000, 20000, 0);
    await save('2026-11-09', 20000, 18500, 0);
    await save('2026-11-10', 18500, null, 0);
    const r = await store.report(
      f.locationId,
      { from: '2026-11-06', to: '2026-11-10' },
      f.clock.now(),
    );
    expect(
      r.days.map((d) => [d.businessDate, d.openingCents, d.closingCents, d.differenceCents]),
    ).toEqual([
      ['2026-11-08', 20000, 20000, 0],
      ['2026-11-09', 20000, 18500, -1500],
      ['2026-11-10', 18500, null, null],
    ]);
    expect(r.days.every((d) => !d.closed && d.updatedByName === 'Synthetic manager')).toBe(true);
    expect(r.missing).toEqual(['2026-11-06', '2026-11-07']);
    // Only the days with both: 0 − 15.00.
    expect(r.differenceCents).toBe(-1500);
    // Days still to come are not missing their till.
    const ahead = await store.report(
      f.locationId,
      { from: '2026-11-09', to: '2026-11-12' },
      f.clock.now(),
    );
    expect(ahead.missing).toEqual([]);
  });

  it('tells the second of two first saves at once that someone saved first', async () => {
    const { save } = await setup();
    const results = await Promise.all([
      kind(save('2026-11-10', 20000, null, 0)),
      kind(save('2026-11-10', 25000, null, 0)),
    ]);
    expect(results.sort()).toEqual(['CHANGED', 'saved']);
  });

  it('rolls back only while no till was typed', async () => {
    const own = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_till_migration'),
    });
    const table = async () =>
      (
        await sql<{
          n: string;
        }>`SELECT count(*)::text AS n FROM pg_tables WHERE tablename = 'business_day_tills'`.execute(
          own,
        )
      ).rows[0]?.n;
    try {
      await resetAndMigrate(own);
      const down = await createMigrator(own).migrateDown();
      expect(down.error).toBeUndefined();
      expect(down.results?.map((r) => r.migrationName)).toEqual(['2026120101_business_day_tills']);
      expect(await table()).toBe('0');
      expect((await migrateToLatest(own)).applied).toEqual(['2026120101_business_day_tills']);
      const f = await businessDayFixture(own);
      await new TillStore(own, f.clock, systemIdGen).save(
        f.locationId,
        { businessDate: '2026-11-10', openingCents: 20000, closingCents: null, expectedVersion: 0 },
        { actor: f.actor, canSave: true },
      );
      const refused = await createMigrator(own).migrateDown();
      expect(String(refused.error)).toMatch(/Till rollback needs an explicit/);
      expect(await table()).toBe('1');
    } finally {
      await own.destroy();
    }
  });
});
