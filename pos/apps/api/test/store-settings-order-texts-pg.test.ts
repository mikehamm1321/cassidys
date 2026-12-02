import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { StoreSettingsSchema } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { FakeMessageProvider } from '../src/messages';
import type { OrderingClient } from '../src/online/intake';
import { seedStaff, type StaffFixture } from './helpers/staff';

/** Each shown section carries its revision (backlog 11); its value is the hub's own. */
const ANY_REVISION: unknown = expect.any(String);

/**
 * The admin Settings tab, order texts section, through the hub: only the owner switches
 * texts on (STAFF_MANAGE), a manager with CUSTOMER_PRIVACY may switch them off, a cashier
 * does neither and is not shown the section. A save rewrites only `customerMessages`, is
 * audited once with before and after, one press is one change, and the hub's next
 * heartbeat to the ordering service says what was saved. Only the provider's name is shown.
 */
const base = testDatabaseBaseUrl();

/** Keys other features keep next to order texts, with values jsonb must not reshape. */
const OTHER_KEYS = {
  onlineOrderingPaused: false,
  aiTranscripts: { enabled: false, retentionDays: 30 },
  staffing: { ordersPerPersonHour: 9, minimumStaff: 2, weeksOfHistory: 6 },
  loyalty: { pointsPerDollar: 1.5, tiers: ['Bronze', 'Crème'], note: null },
  zeta: { nested: { deeper: [1, 2.25, { x: 'y' }] } },
};
const ON = { enabled: true };
const OFF = { enabled: false };

describe.skipIf(!base)('shop settings: order texts (admin Settings tab)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const location = systemIdGen.next();
  let beats: { texts: boolean }[] = [];
  const client: OrderingClient = {
    heartbeat: (body) => {
      beats.push(body);
      return Promise.resolve({ menuVersionId: null });
    },
    pushMenu: () => Promise.resolve(),
    orders: () => Promise.resolve([]),
    claim: () => Promise.resolve('GONE'),
    result: () => Promise.resolve('OK'),
  };
  let keyCounter = 0;
  const nextKey = () => `store-settings-order-texts-${String((keyCounter += 1))}`;

  const put = (payload: unknown, headers = staff.owner.headers, key: string | null = nextKey()) =>
    app.inject({
      method: 'PUT',
      url: '/v1/store-settings/order-texts',
      headers: key === null ? headers : { ...headers, 'idempotency-key': key },
      payload: payload as Record<string, unknown>,
    });
  const get = (headers: Record<string, string> = staff.owner.headers, hub = app) =>
    hub.inject({ method: 'GET', url: '/v1/store-settings', headers });
  const stored = async () =>
    (
      await db
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', location)
        .executeTakeFirstOrThrow()
    ).settings['customerMessages'];
  const setStored = (value: unknown) =>
    db
      .updateTable('locations')
      .set({
        settings: JSON.stringify(
          value === undefined ? OTHER_KEYS : { ...OTHER_KEYS, customerMessages: value },
        ),
      })
      .where('id', '=', location)
      .execute();
  /** Every key but order texts, as PostgreSQL prints it. */
  const othersText = async () =>
    (
      await sql<{ others: string }>`
        select (settings - 'customerMessages')::text as others from locations where id = ${location}
      `.execute(db)
    ).rows[0]?.others;
  let earlier = new Set<string>();
  const allAudits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'ORDER_TEXTS_SETTINGS_CHANGED')
      .execute();
  const audits = async () => (await allAudits()).filter((row) => !earlier.has(row.id));
  const errorCode = (res: { json: () => unknown }) =>
    (res.json() as { error: { code: string } }).error.code;
  const pass = () => {
    if (app.onlineIntake === undefined) throw new Error('intake not configured');
    return app.onlineIntake.runOnce();
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(
        base ?? '',
        'cassidys_test_api_store_settings_order_texts',
      ),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'store_settings_order_texts',
        name: "Cassidy's Pizza",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'store_settings_order_texts',
        STORE_PHONE: '555-0100',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
      messages: { provider: new FakeMessageProvider(), loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(async () => {
    await setStored(undefined);
    beats = [];
    earlier = new Set((await allAudits()).map((row) => row.id));
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  describe('who may do what', () => {
    it('the owner sees the section, may switch texts on, and is told the provider by name', async () => {
      const res = await get();
      expect(res.statusCode, res.body).toBe(200);
      expect(StoreSettingsSchema.parse(res.json()).orderTexts).toEqual({
        source: 'DEFAULT',
        revision: ANY_REVISION,
        value: OFF,
        provider: 'FAKE',
        canSwitchOn: true,
      });
      const on = await put(ON);
      expect(on.statusCode, on.body).toBe(200);
      expect(on.json<{ orderTexts: unknown }>().orderTexts).toEqual({
        source: 'SAVED',
        revision: ANY_REVISION,
        value: ON,
        provider: 'FAKE',
        canSwitchOn: true,
      });
      expect(await stored()).toEqual(ON);
    });

    it('a manager sees the section but cannot switch texts on; nothing is saved or logged', async () => {
      expect(
        StoreSettingsSchema.parse((await get(staff.manager.headers)).json()).orderTexts,
      ).toMatchObject({ value: OFF, canSwitchOn: false });
      const res = await put(ON, staff.manager.headers);
      expect(res.statusCode).toBe(403);
      expect(errorCode(res)).toBe('OWNER_ONLY');
      expect(await stored()).toBeUndefined();
      expect(await audits()).toHaveLength(0);
      // Not even over a value nobody can read (which the intake treats as off).
      await setStored({ enabled: true, extra: 1 });
      expect((await put(ON, staff.manager.headers)).statusCode).toBe(403);
      expect(await stored()).toEqual({ enabled: true, extra: 1 });
    });

    it('a manager may switch texts off, and saying "on" while on changes nothing', async () => {
      expect((await put(ON)).statusCode).toBe(200);
      const same = await put(ON, staff.manager.headers);
      expect(same.statusCode, same.body).toBe(200);
      expect(await audits()).toHaveLength(1);
      const off = await put(OFF, staff.manager.headers);
      expect(off.statusCode, off.body).toBe(200);
      expect(await stored()).toEqual(OFF);
      // Once off, the manager cannot put it back on.
      expect((await put(ON, staff.manager.headers)).statusCode).toBe(403);
      expect(await stored()).toEqual(OFF);
    });

    it('a cashier is not shown the section and can switch nothing', async () => {
      expect((await app.inject({ method: 'GET', url: '/v1/store-settings' })).statusCode).toBe(401);
      // A cashier has none of the Settings rights, so the whole answer is refused.
      expect((await get(staff.cashier.headers)).statusCode).toBe(403);
      for (const payload of [ON, OFF]) {
        const saved = await put(payload, staff.cashier.headers);
        expect(saved.statusCode).toBe(403);
        expect(errorCode(saved)).toBe('PERMISSION_DENIED');
      }
      expect(await stored()).toBeUndefined();
    });
  });

  it('a stored value the intake cannot read is shown as unreadable, and off', async () => {
    await setStored({ enabled: 'yes' });
    expect(StoreSettingsSchema.parse((await get()).json()).orderTexts).toMatchObject({
      source: 'UNREADABLE',
      value: OFF,
    });
  });

  it('refuses anything but a plain on or off, saving nothing', async () => {
    for (const payload of [{ enabled: 'true' }, {}, { enabled: true, phone: '+15035550100' }]) {
      const res = await put(payload);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorCode(res)).toBe('VALIDATION_FAILED');
    }
    expect(await stored()).toBeUndefined();
    expect(await audits()).toHaveLength(0);
  });

  it('needs an idempotency key', async () => {
    const res = await put(ON, staff.owner.headers, null);
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('saves only its own key: every other key stays byte-for-byte', async () => {
    const before = await othersText();
    expect((await put(ON)).statusCode).toBe(200);
    expect((await put(OFF, staff.manager.headers)).statusCode).toBe(200);
    expect(await othersText()).toBe(before);
    const all = (
      await db
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', location)
        .executeTakeFirstOrThrow()
    ).settings;
    expect(all).toEqual({ ...OTHER_KEYS, customerMessages: OFF });
  });

  it('puts each change on the audit log with before and after, once', async () => {
    expect((await put(ON)).statusCode).toBe(200);
    expect((await put(ON)).statusCode).toBe(200); // the same again: nothing new
    expect((await put(OFF, staff.manager.headers)).statusCode).toBe(200);
    const rows = await audits();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.actor_employee_id === staff.owner.employeeId)).toMatchObject({
      device_id: staff.deviceId,
      target_type: 'location',
      target_id: location,
      details: { before: null, after: ON },
    });
    expect(rows.find((r) => r.actor_employee_id === staff.manager.employeeId)).toMatchObject({
      details: { before: ON, after: OFF },
    });
  });

  it('the same press sent twice is one change: the second is answered from the first', async () => {
    const key = nextKey();
    const first = await put(ON, staff.owner.headers, key);
    const second = await put(ON, staff.owner.headers, key);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(await audits()).toHaveLength(1);
    expect((await put(OFF, staff.owner.headers, key)).statusCode).toBe(422);
    expect(await stored()).toEqual(ON);
  });

  it('the next heartbeat to the ordering service says what was saved', async () => {
    await pass();
    expect((await put(ON)).statusCode).toBe(200);
    await pass();
    expect((await put(OFF, staff.manager.headers)).statusCode).toBe(200);
    await pass();
    expect(beats.map((b) => b.texts)).toEqual([false, true, false]);
  });

  it('the owner-only check reads the row under its lock: a manager`s "on" waits for an "off" being saved', async () => {
    await setStored(ON);
    // The owner's "off" is written but not yet committed: it holds the row lock.
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const owner = db.transaction().execute(async (trx) => {
      await trx
        .updateTable('locations')
        .set({ settings: sql`settings || ${JSON.stringify({ customerMessages: OFF })}::jsonb` })
        .where('id', '=', location)
        .execute();
      locked();
      await released;
    });
    await isLocked;
    const progress = { answered: false };
    const manager = put(ON, staff.manager.headers).finally(() => {
      progress.answered = true;
    });
    // Wait until the manager's save waits on the row (or, read without the lock, has answered).
    for (let i = 0; i < 300 && !progress.answered; i += 1) {
      const waiting = await sql<{ n: string }>`
        select count(*)::text as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(db);
      if (Number(waiting.rows[0]?.n) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release();
    await owner;
    const res = await manager;
    // Read under the lock, the manager sees texts off and may not switch them back on.
    expect(res.statusCode, res.body).toBe(403);
    expect(await stored()).toEqual(OFF);
    expect(await audits()).toHaveLength(0);
  });

  it('a hub with no provider says so', async () => {
    const plain = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'store_settings_order_texts' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await plain.ready();
    try {
      const res = await get(staff.owner.headers, plain);
      expect(res.statusCode, res.body).toBe(200);
      expect(StoreSettingsSchema.parse(res.json()).orderTexts?.provider).toBe('NONE');
    } finally {
      await plain.close();
    }
  });
});
