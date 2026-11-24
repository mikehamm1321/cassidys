import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  CustomerCreditChangeSchema,
  CustomerCreditsSchema,
  CustomerExportSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { CustomerStore } from '../src/customers/store';
import { PrivacyStore } from '../src/customers/privacy';
import {
  CustomerCreditError,
  CustomerCreditStore,
  customerCreditWriteError,
} from '../src/customers/credits';

/**
 * ADR-0019 customer credits against PostgreSQL.
 *
 * Part 1, the table's own rules (migration 2026112401), proven with direct inserts: each test
 * names the rule it proves. They passed against the lead's migration the first time they ran:
 * that is their purpose (the database is the last word whatever the code above it does).
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('customer credit ledger (ADR-0019)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_credits'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** A shop with a manager, a cashier, a signed-in session, two customers and a menu. */
  async function shop() {
    const locationId = systemIdGen.next();
    const clock = fakeClock('2026-11-24T20:00:00Z');
    const deviceId = systemIdGen.next();
    const managerId = systemIdGen.next();
    const cashierId = systemIdGen.next();
    const sessionId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Credit shop',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Counter',
        token_hash: deviceId,
      })
      .execute();
    for (const [id, name, role] of [
      [managerId, 'Morgan Manager', 'MANAGER'],
      [cashierId, 'Casey Cashier', 'CASHIER'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: locationId,
          display_name: name,
          role_id: role,
          pin_hash: 'fixture',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    await db
      .insertInto('staff_sessions')
      .values({
        id: sessionId,
        location_id: locationId,
        employee_id: cashierId,
        device_id: deviceId,
        token_hash: sessionId,
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 120,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const actor = { deviceId, employeeId: cashierId };
    const customers = new CustomerStore(db, clock, systemIdGen);
    const customer = async (name: string, phone: string) => {
      const id = systemIdGen.next();
      await customers.save({
        id,
        locationId,
        expectedVersion: 0,
        key: `fixture-${id}`,
        actor,
        details: {
          name,
          notes: '',
          flags: [],
          phones: [{ id: systemIdGen.next(), label: 'Cell', number: phone, primary: true }],
          addresses: [],
        },
      });
      return id;
    };
    const dana = await customer('Dana Credit', '+18315550161');
    const eli = await customer('Eli Other', '+18315550162');
    const orders = new OrderStore(db, clock, systemIdGen);

    /** A draft counter order, for `customerId` when given. */
    async function order(customerId?: string): Promise<string> {
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId,
        revision: 1,
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        fulfillmentStatus: 'DRAFT',
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: '2026-11-24',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: clock.nowIso(),
        submittedAt: null,
        createdBy: actor,
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        ...(customerId === undefined
          ? {}
          : { customer: { customerId, customerVersion: 1, name: 'Fixture', flags: [] } }),
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: 0,
          discountCents: 0,
          feeCents: 0,
          taxCents: 0,
          totalCents: 0,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
      await orders.create({
        snapshot,
        actor,
        occurredAt: clock.now(),
        events: [
          {
            type: 'OrderDrafted',
            channel: 'COUNTER',
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
        ],
      });
      return snapshot.id;
    }

    /** A manager approval of CUSTOMER_CREDIT (or `permission`) for the cashier's session. */
    async function approval(
      challenge: string | null = 'a'.repeat(64),
      permission = 'CUSTOMER_CREDIT',
      options: { session?: string | null; location?: string; expiresInMs?: number } = {},
    ): Promise<string> {
      const id = systemIdGen.next();
      await db
        .insertInto('manager_overrides')
        .values({
          id,
          location_id: options.location ?? locationId,
          approved_by_employee_id: managerId,
          requested_by_session_id: options.session === undefined ? sessionId : options.session,
          device_id: deviceId,
          permission,
          reason: 'Customer credit',
          created_at: clock.now(),
          expires_at: new Date(clock.now().getTime() + (options.expiresInMs ?? 90_000)),
          consumed_at: null,
          challenge,
        })
        .execute();
      return id;
    }

    type Kind = 'GRANT' | 'REMOVE';
    /** A complete row of `kind` (what the kind requires), with `overrides` on top. */
    async function row(kind: Kind, cents: number, overrides: Record<string, unknown> = {}) {
      return {
        id: systemIdGen.next(),
        location_id: locationId,
        customer_id: dana,
        kind,
        cents,
        order_id: null,
        reason: 'Burnt pizza',
        employee_id: cashierId,
        approved_by_employee_id: managerId,
        override_id: await approval(),
        device_id: deviceId,
        request_key: systemIdGen.next(),
        created_at: clock.now(),
        ...overrides,
      };
    }
    const insert = async (
      kind: Kind,
      cents: number,
      overrides: Record<string, unknown> = {},
      on: Db = db,
    ) => {
      const values = await row(kind, cents, overrides);
      await on.insertInto('customer_credit_entries').values(values).execute();
      return values.id;
    };
    const balance = async (customerId = dana) => {
      const r = await sql<{ b: string | number }>`
        SELECT COALESCE(sum(cents), 0) AS b FROM customer_credit_entries
        WHERE location_id = ${locationId} AND customer_id = ${customerId}`.execute(db);
      return Number(r.rows[0]?.b);
    };
    return {
      locationId,
      clock,
      deviceId,
      managerId,
      cashierId,
      sessionId,
      dana,
      eli,
      actor,
      order,
      approval,
      row,
      insert,
      balance,
    };
  }

  // The owner chose credit as a payment (2026-11-24): how USE and RETURN rows link to an order
  // is being redesigned by the lead (order_revision and customer_credit_one_change_per_revision
  // are to be replaced), so their order rules are proven on the lead's next card, not here.

  it('rule: a balance can never go below zero (REMOVE)', async () => {
    const s = await shop();
    await s.insert('GRANT', 1000);
    await expect(s.insert('REMOVE', -1001)).rejects.toThrow(/below zero/);
    // Exactly down to zero is allowed, and not one cent below.
    await s.insert('REMOVE', -600);
    await s.insert('REMOVE', -400);
    expect(await s.balance()).toBe(0);
    await expect(s.insert('REMOVE', -1)).rejects.toThrow(/below zero/);
    // Another customer's credit does not count towards Dana's.
    await s.insert('GRANT', 5000, { customer_id: s.eli });
    await expect(s.insert('REMOVE', -1)).rejects.toThrow(/below zero/);
  });

  it('rule: two REMOVE inserts of the same credit at once, on two connections: exactly one succeeds', async () => {
    const s = await shop();
    await s.insert('GRANT', 1500);
    let inserted!: () => void;
    const firstInserted = new Promise<void>((r) => (inserted = r));
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    // Connection one takes all of it and holds its transaction open.
    let firstId = '';
    const one = db.transaction().execute(async (trx) => {
      firstId = await s.insert('REMOVE', -1500, {}, trx);
      inserted();
      await released;
    });
    await firstInserted;
    // Connection two tries the same credit meanwhile.
    const two = db
      .transaction()
      .execute(async (trx) => {
        await s.insert('REMOVE', -1500, {}, trx);
      })
      .then(
        () => 'committed',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    // It really waits on connection one's customer lock (not a sequential call).
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      const r = await sql<{ n: string | number }>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE '%customer_credit_entries%'`.execute(db);
      waiting = Number(r.rows[0]?.n) > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 20));
    }
    expect(waiting).toBe(true);
    release();
    await one;
    expect(await two).toMatch(/below zero/);
    expect(await s.balance()).toBe(0);
    const removals = await db
      .selectFrom('customer_credit_entries')
      .select('id')
      .where('customer_id', '=', s.dana)
      .where('kind', '=', 'REMOVE')
      .execute();
    expect(removals).toEqual([{ id: firstId }]);
  });

  it('rule: one row per request key (per location)', async () => {
    const s = await shop();
    await s.insert('GRANT', 1000, { request_key: 'same-key' });
    await expect(s.insert('GRANT', 1000, { request_key: 'same-key' })).rejects.toThrow(
      /customer_credit_request/,
    );
    await expect(s.insert('REMOVE', -100, { request_key: 'same-key' })).rejects.toThrow(
      /customer_credit_request/,
    );
    expect(await s.balance()).toBe(1000);
  });

  it('rule: one row per approval', async () => {
    const s = await shop();
    const approval = await s.approval();
    await s.insert('GRANT', 1000, { override_id: approval });
    await expect(s.insert('GRANT', 1000, { override_id: approval })).rejects.toThrow(
      /customer_credit_one_entry_per_approval/,
    );
    await expect(s.insert('REMOVE', -100, { override_id: approval })).rejects.toThrow(
      /customer_credit_one_entry_per_approval/,
    );
    expect(await s.balance()).toBe(1000);
  });

  it("rule: GRANT's and REMOVE's required and forbidden columns (the per-kind CHECKs)", async () => {
    const s = await shop();
    await s.insert('GRANT', 5000);
    const o = await s.order(s.dana);
    const refused = async (
      kind: 'GRANT' | 'REMOVE',
      cents: number,
      overrides: Record<string, unknown>,
    ) => {
      await expect(
        s.insert(kind, cents, overrides),
        `${kind} ${JSON.stringify(overrides)}`,
      ).rejects.toMatchObject({ code: '23514' });
    };
    // No row is ever 0 cents, and the kind is one of the table's.
    await refused('GRANT', 0, {});
    await refused('GRANT', 100, { kind: 'GIFT' });
    // GRANT: positive, a reason, who, who approved, the approval and the request key.
    await refused('GRANT', -100, {});
    for (const column of [
      'reason',
      'employee_id',
      'approved_by_employee_id',
      'override_id',
      'request_key',
    ])
      await refused('GRANT', 100, { [column]: null });
    await refused('GRANT', 100, { reason: '   ' });
    await refused('GRANT', 100, { reason: 'x'.repeat(201) });
    // REMOVE: negative, the same required columns, never an order.
    await refused('REMOVE', 100, {});
    for (const column of [
      'reason',
      'employee_id',
      'approved_by_employee_id',
      'override_id',
      'request_key',
    ])
      await refused('REMOVE', -100, { [column]: null });
    await refused('REMOVE', -100, { order_id: o });
    // The complete rows go in; a grant may name the order it makes good.
    await s.insert('REMOVE', -100);
    await s.insert('GRANT', 100, { order_id: o });
    expect(await s.balance()).toBe(5000);
  });

  it('rule: an entry belongs to a customer and an order of its own location', async () => {
    const s = await shop();
    const other = await shop();
    // Eli of another shop, and an order of another shop.
    await expect(s.insert('GRANT', 100, { customer_id: other.dana })).rejects.toMatchObject({
      code: '23503',
    });
    const foreign = await other.order(other.dana);
    await expect(s.insert('GRANT', 100, { order_id: foreign })).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('rule: UPDATE is refused; DELETE only while cassidys.privacy_erasure is that customer', async () => {
    const s = await shop();
    const id = await s.insert('GRANT', 1000);
    await s.insert('GRANT', 1000, { customer_id: s.eli });
    await expect(
      sql`UPDATE customer_credit_entries SET cents = 99999 WHERE id = ${id}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`UPDATE customer_credit_entries SET reason = 'changed' WHERE id = ${id}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`DELETE FROM customer_credit_entries WHERE id = ${id}`.execute(db),
    ).rejects.toThrow(/append-only/);
    // The erasure switch for another customer does not open Dana's rows.
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('cassidys.privacy_erasure', ${s.eli}, true)`.execute(trx);
        await sql`DELETE FROM customer_credit_entries WHERE customer_id = ${s.dana}`.execute(trx);
      }),
    ).rejects.toThrow(/append-only/);
    // Even under Dana's own switch an UPDATE is refused.
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('cassidys.privacy_erasure', ${s.dana}, true)`.execute(trx);
        await sql`UPDATE customer_credit_entries SET cents = 1 WHERE id = ${id}`.execute(trx);
      }),
    ).rejects.toThrow(/append-only/);
    expect(await s.balance()).toBe(1000);
    // Under Dana's switch, Dana's rows go; the switch is for that transaction only.
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('cassidys.privacy_erasure', ${s.dana}, true)`.execute(trx);
      await sql`DELETE FROM customer_credit_entries WHERE customer_id = ${s.dana}`.execute(trx);
    });
    expect(await s.balance()).toBe(0);
    expect(await s.balance(s.eli)).toBe(1000);
    await expect(
      sql`DELETE FROM customer_credit_entries WHERE customer_id = ${s.eli}`.execute(db),
    ).rejects.toThrow(/append-only/);
  });

  // ---- Part 2: CustomerCreditStore (giving, removing, reading) and privacy ----------------

  const CHALLENGE = 'c'.repeat(64);
  /** The store and a write context for the cashier's session with a fresh approval. */
  function desk(s: Awaited<ReturnType<typeof shop>>) {
    const store = new CustomerCreditStore(db, s.clock, systemIdGen);
    const write = async (
      overrides: { overrideId?: string; challenge?: string; requestKey?: string } = {},
    ) => ({
      actor: { employeeId: s.cashierId, deviceId: s.deviceId, sessionId: s.sessionId },
      approval: {
        overrideId: overrides.overrideId ?? (await s.approval(CHALLENGE)),
        challenge: overrides.challenge ?? CHALLENGE,
      },
      requestKey: overrides.requestKey ?? systemIdGen.next(),
    });
    const entries = () =>
      db
        .selectFrom('customer_credit_entries')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .orderBy('seq')
        .execute();
    const audits = () =>
      db
        .selectFrom('audit_logs')
        .select(['action', 'actor_employee_id', 'target_type', 'target_id', 'reason', 'details'])
        .where('location_id', '=', s.locationId)
        .where('action', 'in', [
          'CUSTOMER_CREDIT_GRANTED',
          'CUSTOMER_CREDIT_REMOVED',
          'MANAGER_OVERRIDE_USED',
        ])
        .orderBy('occurred_at')
        .orderBy('action', 'desc')
        .execute();
    const kind = async (work: Promise<unknown>) => {
      try {
        await work;
        return 'accepted';
      } catch (error) {
        return error instanceof CustomerCreditError ? error.kind : error;
      }
    };
    return { store, write, entries, audits, kind };
  }

  it('grant: spends the approval and writes the entry, the audit rows and the new balance at once', async () => {
    const s = await shop();
    const d = desk(s);
    const ctx = await d.write({ requestKey: 'grant-1' });
    const result = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 1250, reason: '  Burnt pizza, order 1042  ' },
      ctx,
    );
    expect(result.created).toBe(true);
    expect(CustomerCreditChangeSchema.parse(result.change)).toEqual(result.change);
    expect(result.change.balanceCents).toBe(1250);
    expect(typeof result.change.balanceCents).toBe('number');
    const [entry] = await d.entries();
    expect(entry).toMatchObject({
      id: result.change.entryId,
      customer_id: s.dana,
      kind: 'GRANT',
      cents: 1250,
      order_id: null,
      reason: 'Burnt pizza, order 1042',
      employee_id: s.cashierId,
      approved_by_employee_id: s.managerId,
      override_id: ctx.approval.overrideId,
      device_id: s.deviceId,
      request_key: 'grant-1',
    });
    // The approval is spent: it cannot be used a second time.
    const spent = await db
      .selectFrom('manager_overrides')
      .select('consumed_at')
      .where('id', '=', ctx.approval.overrideId)
      .executeTakeFirstOrThrow();
    expect(spent.consumed_at).not.toBeNull();
    expect(
      await d.kind(
        d.store.grant(
          s.locationId,
          s.dana,
          { cents: 1250, reason: 'Burnt pizza, order 1042' },
          { ...ctx, requestKey: 'grant-2' },
        ),
      ),
    ).toBe('APPROVAL_SPENT');
    // Audit: amounts, ids and who; never the reason text, the name or the phone.
    const audit = await d.audits();
    expect(audit).toEqual([
      {
        action: 'MANAGER_OVERRIDE_USED',
        actor_employee_id: s.managerId,
        target_type: 'customer',
        target_id: s.dana,
        reason: null,
        details: {
          overrideId: ctx.approval.overrideId,
          permission: 'CUSTOMER_CREDIT',
          entryId: result.change.entryId,
        },
      },
      {
        action: 'CUSTOMER_CREDIT_GRANTED',
        actor_employee_id: s.cashierId,
        target_type: 'customer',
        target_id: s.dana,
        reason: null,
        details: {
          entryId: result.change.entryId,
          cents: 1250,
          balanceAfterCents: 1250,
          orderId: null,
          approvedByEmployeeId: s.managerId,
          overrideId: ctx.approval.overrideId,
        },
      },
    ]);
    const text = JSON.stringify(audit);
    expect(text).not.toMatch(/Burnt|1042|Dana|5550161/);
  });

  it('a wrong approval is refused and nothing is written: other permission, session, change, location; spent; expired; none', async () => {
    const s = await shop();
    const other = await shop();
    const d = desk(s);
    const otherSession = systemIdGen.next();
    await db
      .insertInto('staff_sessions')
      .values({
        id: otherSession,
        location_id: s.locationId,
        employee_id: s.managerId,
        device_id: s.deviceId,
        token_hash: otherSession,
        created_at: s.clock.now(),
        last_seen_at: s.clock.now(),
        expires_at: new Date(s.clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 120,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    const spent = await s.approval(CHALLENGE);
    await db
      .updateTable('manager_overrides')
      .set({ consumed_at: s.clock.now() })
      .where('id', '=', spent)
      .execute();
    const wrong: Record<string, string> = {
      'another permission': await s.approval(CHALLENGE, 'REFUND'),
      'another session': await s.approval(CHALLENGE, 'CUSTOMER_CREDIT', { session: otherSession }),
      'no session': await s.approval(CHALLENGE, 'CUSTOMER_CREDIT', { session: null }),
      'another change': await s.approval('d'.repeat(64)),
      'bound to nothing': await s.approval(null),
      'already spent': spent,
      expired: await s.approval(CHALLENGE, 'CUSTOMER_CREDIT', { expiresInMs: 0 }),
      'no such approval': systemIdGen.next(),
      'another location': await other.approval(CHALLENGE),
    };
    for (const [why, overrideId] of Object.entries(wrong)) {
      expect(
        await d.kind(
          d.store.grant(
            s.locationId,
            s.dana,
            { cents: 500, reason: 'Cold pizza' },
            await d.write({ overrideId }),
          ),
        ),
        why,
      ).toBe('APPROVAL_SPENT');
      expect(
        await d.kind(
          d.store.remove(
            s.locationId,
            s.dana,
            { cents: 1, reason: 'Mistake' },
            await d.write({ overrideId }),
          ),
        ),
        why,
      ).not.toBe('accepted');
    }
    expect(await d.entries()).toEqual([]);
    expect(await d.audits()).toEqual([]);
    // None of the unspent ones was spent by the refusals.
    const consumed = await db
      .selectFrom('manager_overrides')
      .select('id')
      .where('location_id', '=', s.locationId)
      .where('consumed_at', 'is not', null)
      .execute();
    expect(consumed.map((c) => c.id)).toEqual([spent]);
  });

  it('a repeat with the same request key writes nothing and answers what the first wrote', async () => {
    const s = await shop();
    const d = desk(s);
    const ctx = await d.write({ requestKey: 'same' });
    const first = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 800, reason: 'Late delivery' },
      ctx,
    );
    // Something else changes the balance meanwhile.
    await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 200, reason: 'Wrong topping' },
      await d.write(),
    );
    // The same request again (its approval already spent): the first answer, nothing new.
    const again = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 800, reason: 'Late delivery' },
      ctx,
    );
    expect(again).toEqual({ change: first.change, created: false });
    expect(first.change.balanceCents).toBe(800);
    expect(await d.entries()).toHaveLength(2);
    expect((await d.audits()).filter((a) => a.action === 'CUSTOMER_CREDIT_GRANTED')).toHaveLength(
      2,
    );
    // The same key for a different change is refused.
    for (const work of [
      () => d.store.grant(s.locationId, s.dana, { cents: 801, reason: 'Late delivery' }, ctx),
      () => d.store.grant(s.locationId, s.eli, { cents: 800, reason: 'Late delivery' }, ctx),
      () => d.store.remove(s.locationId, s.dana, { cents: 800, reason: 'Late delivery' }, ctx),
    ])
      expect(await d.kind(work())).toBe('KEY_REUSED');
    // A removal repeated answers its own first answer too.
    const rctx = await d.write({ requestKey: 'remove-once' });
    const removed = await d.store.remove(
      s.locationId,
      s.dana,
      { cents: 300, reason: 'Typo' },
      rctx,
    );
    expect(removed.change.balanceCents).toBe(700);
    expect(
      await d.store.remove(s.locationId, s.dana, { cents: 300, reason: 'Typo' }, rctx),
    ).toEqual({ change: removed.change, created: false });
    expect(await d.entries()).toHaveLength(3);
  });

  it('a grant may name an order of this customer only', async () => {
    const s = await shop();
    const other = await shop();
    const d = desk(s);
    const own = await s.order(s.dana);
    const elis = await s.order(s.eli);
    const nobodys = await s.order();
    const foreign = await other.order(other.dana);
    for (const orderId of [elis, nobodys, foreign, systemIdGen.next()]) {
      const ctx = await d.write();
      expect(
        await d.kind(
          d.store.grant(s.locationId, s.dana, { cents: 500, reason: 'Burnt', orderId }, ctx),
        ),
      ).toBe('ORDER_NOT_FOUND');
    }
    expect(await d.entries()).toEqual([]);
    const ok = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 500, reason: 'Burnt', orderId: own },
      await d.write(),
    );
    expect((await d.entries())[0]).toMatchObject({ id: ok.change.entryId, order_id: own });
    expect(
      (await d.audits()).find((a) => a.action === 'CUSTOMER_CREDIT_GRANTED')?.details,
    ).toMatchObject({ orderId: own });
  });

  it('a grant above the usual limit, approved knowingly, says so on the audit row', async () => {
    const s = await shop();
    const d = desk(s);
    const big = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 15_000, reason: 'Catering order ruined', overLimit: true },
      await d.write(),
    );
    const small = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 100, reason: 'Cold' },
      await d.write(),
    );
    const granted = (await d.audits()).filter((a) => a.action === 'CUSTOMER_CREDIT_GRANTED');
    const of = (id: string) =>
      granted.find((a) => (a.details as { entryId: string }).entryId === id)?.details;
    expect(of(big.change.entryId)).toMatchObject({ cents: 15_000, overLimit: true });
    expect(of(small.change.entryId)).not.toHaveProperty('overLimit');
  });

  it('a customer of another shop, or none, is not found; nothing is written', async () => {
    const s = await shop();
    const other = await shop();
    const d = desk(s);
    for (const customerId of [other.dana, systemIdGen.next()]) {
      expect(
        await d.kind(
          d.store.grant(s.locationId, customerId, { cents: 500, reason: 'x' }, await d.write()),
        ),
      ).toBe('CUSTOMER_NOT_FOUND');
      expect(
        await d.kind(
          d.store.remove(s.locationId, customerId, { cents: 1, reason: 'x' }, await d.write()),
        ),
      ).toBe('CUSTOMER_NOT_FOUND');
      expect(await d.store.read(s.locationId, customerId)).toBeUndefined();
    }
    expect(await d.entries()).toEqual([]);
  });

  it('a removal above the balance is SHORT with the balance; nothing written, the approval not spent', async () => {
    const s = await shop();
    const d = desk(s);
    await d.store.grant(s.locationId, s.dana, { cents: 900, reason: 'Burnt' }, await d.write());
    const ctx = await d.write();
    let refusal: unknown;
    try {
      await d.store.remove(s.locationId, s.dana, { cents: 901, reason: 'Given twice' }, ctx);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(CustomerCreditError);
    expect(refusal).toMatchObject({ kind: 'SHORT', balanceCents: 900 });
    expect(await d.entries()).toHaveLength(1);
    const approval = await db
      .selectFrom('manager_overrides')
      .select('consumed_at')
      .where('id', '=', ctx.approval.overrideId)
      .executeTakeFirstOrThrow();
    expect(approval.consumed_at).toBeNull();
    // All of it may go; the audit row says so, without the reason.
    const removed = await d.store.remove(
      s.locationId,
      s.dana,
      { cents: 900, reason: 'Given twice' },
      ctx,
    );
    expect(removed.change.balanceCents).toBe(0);
    expect((await d.entries())[1]).toMatchObject({ kind: 'REMOVE', cents: -900, order_id: null });
    const audit = (await d.audits()).find((a) => a.action === 'CUSTOMER_CREDIT_REMOVED');
    expect(audit).toMatchObject({
      action: 'CUSTOMER_CREDIT_REMOVED',
      reason: null,
      details: { cents: 900, balanceAfterCents: 0, approvedByEmployeeId: s.managerId },
    });
    expect(JSON.stringify(audit)).not.toContain('Given twice');
  });

  it("the table's own refusal (check_violation) maps to SHORT, never an unknown error", () => {
    expect(customerCreditWriteError({ code: '23514', message: 'below zero' }, 250)).toMatchObject({
      kind: 'SHORT',
      balanceCents: 250,
    });
    const other = new Error('something else');
    expect(customerCreditWriteError(other, 250)).toBe(other);
  });

  it('two removals of the whole balance at once: one is written, the other is SHORT', async () => {
    const s = await shop();
    const d = desk(s);
    await d.store.grant(s.locationId, s.dana, { cents: 600, reason: 'Burnt' }, await d.write());
    const results = await Promise.all(
      [await d.write(), await d.write()].map((ctx) =>
        d.kind(d.store.remove(s.locationId, s.dana, { cents: 600, reason: 'Twice' }, ctx)),
      ),
    );
    expect(results.sort()).toEqual(['SHORT', 'accepted']);
    expect(await s.balance()).toBe(0);
  });

  it('read: the balance and the newest 100 entries, with the order number and the two names', async () => {
    const s = await shop();
    const d = desk(s);
    const o = await s.order(s.dana);
    await db.updateTable('orders').set({ display_number: 1042 }).where('id', '=', o).execute();
    const grant = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 2000, reason: 'Burnt pizza', orderId: o },
      await d.write(),
    );
    s.clock.advance(1000);
    const removed = await s.insert('REMOVE', -500, { reason: 'Given twice' });
    const credits = await d.store.read(s.locationId, s.dana);
    expect(credits).toBeDefined();
    expect(CustomerCreditsSchema.parse({ ...credits, maxGrantCents: 10_000 })).toMatchObject({
      customerId: s.dana,
      balanceCents: 1500,
    });
    expect(typeof credits?.balanceCents).toBe('number');
    expect(credits?.entries.map((e) => [e.id, e.kind, e.cents])).toEqual([
      [removed, 'REMOVE', -500],
      [grant.change.entryId, 'GRANT', 2000],
    ]);
    expect(credits?.entries.every((e) => typeof e.cents === 'number')).toBe(true);
    expect(credits?.entries[1]).toEqual({
      id: grant.change.entryId,
      kind: 'GRANT',
      cents: 2000,
      orderId: o,
      orderNumber: 1042,
      reason: 'Burnt pizza',
      enteredBy: { id: s.cashierId, displayName: 'Casey Cashier' },
      approvedBy: { id: s.managerId, displayName: 'Morgan Manager' },
      createdAt: '2026-11-24T20:00:00.000Z',
    });
    expect(credits?.entries[0]).toMatchObject({
      orderId: null,
      orderNumber: null,
      reason: 'Given twice',
      enteredBy: { id: s.cashierId, displayName: 'Casey Cashier' },
      createdAt: '2026-11-24T20:00:01.000Z',
    });
    // Newest 100 only (by insert order), the balance still counts every entry.
    for (let i = 0; i < 102; i++) await s.insert('GRANT', 1);
    const many = await d.store.read(s.locationId, s.dana);
    expect(many?.entries).toHaveLength(100);
    expect(many?.balanceCents).toBe(1602);
    expect(many?.entries.some((e) => e.id === grant.change.entryId)).toBe(false);
    // Another customer's file is empty, not Dana's.
    expect(await d.store.read(s.locationId, s.eli)).toEqual({
      customerId: s.eli,
      balanceCents: 0,
      entries: [],
    });
  });

  it('privacy: the export has every entry with its reason; erasure removes the GRANT and REMOVE rows', async () => {
    const s = await shop();
    const d = desk(s);
    const grant = await d.store.grant(
      s.locationId,
      s.dana,
      { cents: 3000, reason: 'Burnt pizza' },
      await d.write(),
    );
    await d.store.remove(
      s.locationId,
      s.dana,
      { cents: 500, reason: 'Given twice' },
      await d.write(),
    );
    await d.store.grant(s.locationId, s.eli, { cents: 100, reason: 'Eli' }, await d.write());
    const privacy = new PrivacyStore(db, s.clock, systemIdGen);
    const exported = await privacy.export(s.locationId, s.dana);
    expect(CustomerExportSchema.parse(exported).customerCredits).toEqual(exported?.customerCredits);
    expect(exported?.customerCredits?.balanceCents).toBe(2500);
    expect(exported?.customerCredits?.entries.map((e) => [e.kind, e.cents, e.reason])).toEqual([
      ['REMOVE', -500, 'Given twice'],
      ['GRANT', 3000, 'Burnt pizza'],
    ]);
    expect(exported?.customerCredits?.entries[1]).toEqual({
      id: grant.change.entryId,
      kind: 'GRANT',
      cents: 3000,
      orderId: null,
      orderNumber: null,
      reason: 'Burnt pizza',
      employeeId: s.cashierId,
      approvedByEmployeeId: s.managerId,
      at: '2026-11-24T20:00:00.000Z',
    });
    const erased = await privacy.erase({
      locationId: s.locationId,
      customerId: s.dana,
      reason: 'CUSTOMER_REQUEST',
      actor: s.actor,
    });
    expect(erased.alreadyErased).toBe(false);
    const left = await db
      .selectFrom('customer_credit_entries')
      .select(['customer_id'])
      .where('location_id', '=', s.locationId)
      .execute();
    expect(left).toEqual([{ customer_id: s.eli }]);
    expect(await d.store.read(s.locationId, s.dana)).toBeUndefined();
    // The audit rows stay, and they never held the reasons.
    const audit = JSON.stringify(await d.audits());
    expect(audit).toContain(s.dana);
    expect(audit).not.toMatch(/Burnt|Given twice/);
    // The erasure switch is off again afterwards.
    await expect(
      sql`DELETE FROM customer_credit_entries WHERE customer_id = ${s.eli}`.execute(db),
    ).rejects.toThrow(/append-only/);
    // Re-applying the erasure after a restore finds nothing to do and does not fail.
    expect(await privacy.reapply(s.locationId)).toBeGreaterThan(0);
  });
});
