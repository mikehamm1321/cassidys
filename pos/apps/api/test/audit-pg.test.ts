import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AUDIT_PAGE_SIZE,
  AuditLogDetailSchema,
  AuditLogPageSchema,
  type AuditLogPage,
} from '@cassidys/contracts';
import { createDb, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M6-T10 through the hub: who may read the audit log (a cashier nothing, a manager all but
 * the owner's staff entries, the owner everything), each filter, business-date windows and
 * the 62-day limit, paging that stays put while new entries are written, only this shop's
 * rows, details only on one entry with secret-looking values withheld, and that reading
 * writes nothing.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('audit log search (M6-T10)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();
  const otherLocation = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_audit'),
    });
    await resetAndMigrate(db);
    const shop = (id: string, slug: string) => ({
      id,
      slug,
      name: slug,
      timezone: 'UTC',
      business_day_cutoff: '04:00',
      currency: 'USD',
      settings: '{}',
    });
    await db
      .insertInto('locations')
      .values([shop(location, 'audit_shop'), shop(otherLocation, 'audit_other')])
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'audit_shop' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  interface Put {
    action: string;
    at: string;
    actor?: string | null;
    device?: string | null;
    targetType?: string | null;
    targetId?: string | null;
    reason?: string | null;
    details?: Record<string, unknown>;
    locationId?: string;
  }
  const put = async (p: Put): Promise<string> => {
    const id = systemIdGen.next();
    await db
      .insertInto('audit_logs')
      .values({
        id,
        location_id: p.locationId ?? location,
        occurred_at: new Date(p.at),
        actor_employee_id: p.actor ?? null,
        device_id: p.device ?? null,
        action: p.action,
        target_type: p.targetType ?? null,
        target_id: p.targetId ?? null,
        reason: p.reason ?? null,
        details: JSON.stringify(p.details ?? {}),
        request_id: null,
      })
      .execute();
    return id;
  };
  const list = async (
    headers: Record<string, string>,
    query: Record<string, string>,
  ): Promise<{ status: number; page: AuditLogPage | undefined; code: string | undefined }> => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/audit?${new URLSearchParams(query).toString()}`,
      headers,
    });
    if (res.statusCode !== 200)
      return {
        status: res.statusCode,
        page: undefined,
        code: res.json<{ error: { code: string } }>().error.code,
      };
    return { status: 200, page: AuditLogPageSchema.parse(res.json()), code: undefined };
  };
  const ok = async (headers: Record<string, string>, query: Record<string, string>) => {
    const r = await list(headers, query);
    if (r.page === undefined) throw new Error(`audit list ${String(r.status)} ${r.code ?? ''}`);
    return r.page;
  };
  const detail = (headers: Record<string, string>, id: string) =>
    app.inject({ method: 'GET', url: `/v1/audit/${id}`, headers });

  it('a cashier cannot read the log; without a sign-in nothing is answered', async () => {
    const q = { from: '2025-03-01', to: '2025-03-01' };
    expect((await list(staff.cashier.headers, q)).status).toBe(403);
    expect((await list({}, q)).status).toBe(401);
    const id = await put({ action: 'NO_SALE', at: '2025-03-01T12:00:00Z' });
    expect((await detail(staff.cashier.headers, id)).statusCode).toBe(403);
  });

  it('a manager sees the shop but none of the owner’s staff, PIN or role entries', async () => {
    const at = '2025-03-02T12:00:00Z';
    const visible = [
      await put({ action: 'MENU_PUBLISHED', at, actor: staff.owner.employeeId }),
      await put({ action: 'NO_SALE', at, actor: staff.cashier.employeeId }),
      await put({ action: 'MANAGER_OVERRIDE_USED', at }),
    ];
    const ownerOnly = [
      await put({ action: 'STAFF_RENAMED', at, targetType: 'employee', targetId: 'x' }),
      await put({ action: 'STAFF_PIN_SET', at, targetType: 'employee', targetId: 'x' }),
      await put({ action: 'PIN_REJECTED', at, device: staff.deviceId }),
      await put({ action: 'DEVICE_LOCKED', at }),
      await put({ action: 'OVERRIDE_DENIED', at }),
      await put({ action: 'MANAGER_OVERRIDE', at, targetType: 'employee', targetId: 'x' }),
      await put({ action: 'FIRST_OWNER_CREATED', at }),
      // Not written today: hidden by the word rule and the employee target alone.
      await put({ action: 'ROLE_PERMISSIONS_EDITED', at }),
      await put({ action: 'EMPLOYEE_NOTE_ADDED', at, targetType: 'employee', targetId: 'y' }),
    ];
    const q = { from: '2025-03-02', to: '2025-03-02' };
    const manager = (await ok(staff.manager.headers, q)).entries.map((e) => e.id);
    expect(new Set(manager)).toEqual(new Set(visible));
    const owner = (await ok(staff.owner.headers, q)).entries.map((e) => e.id);
    expect(new Set(owner)).toEqual(new Set([...visible, ...ownerOnly]));
    // A direct look-up of the owner's entry says it is not there, not that it is hidden.
    for (const id of ownerOnly) {
      expect((await detail(staff.manager.headers, id)).statusCode).toBe(404);
      expect((await detail(staff.owner.headers, id)).statusCode).toBe(200);
    }
    // Asking for staff actions by name does not get round it.
    expect((await ok(staff.manager.headers, { ...q, action: 'STAFF_*' })).entries).toEqual([]);
  });

  it('each entry says when, what in plain English, who, on which device, the target and why', async () => {
    const at = '2025-03-03T15:30:00.123Z';
    const id = await put({
      action: 'TENDER_REFUNDED',
      at,
      actor: staff.manager.employeeId,
      device: staff.deviceId,
      targetType: 'order',
      targetId: 'order-1',
      reason: 'Burnt pizza',
      details: { amountCents: 1299, customerName: 'Dana' },
    });
    const unknown = await put({ action: 'SOMETHING_NEW', at: '2025-03-03T15:00:00Z' });
    const page = await ok(staff.manager.headers, { from: '2025-03-03', to: '2025-03-03' });
    const entry = page.entries.find((e) => e.id === id);
    expect(entry).toEqual({
      id,
      occurredAt: '2025-03-03T15:30:00.123000Z',
      action: 'TENDER_REFUNDED',
      label: 'Payment refunded',
      employeeId: staff.manager.employeeId,
      employeeName: 'Manager',
      deviceId: staff.deviceId,
      deviceName: 'Test terminal',
      targetType: 'order',
      targetId: 'order-1',
      reason: 'Burnt pizza',
    });
    // Unknown actions show their code.
    expect(page.entries.find((e) => e.id === unknown)?.label).toBe('SOMETHING_NEW');
    // The list never carries details (personal data); one entry does.
    expect(JSON.stringify(page)).not.toContain('Dana');
    const res = await detail(staff.manager.headers, id);
    expect(res.statusCode).toBe(200);
    const one = AuditLogDetailSchema.parse(res.json());
    expect(one.entry).toEqual(entry);
    expect(one.details).toEqual({ amountCents: 1299, customerName: 'Dana' });
    expect(one.withheld).toEqual([]);
  });

  it('withholds and names anything in the details that looks like a PIN, key, token or digest', async () => {
    const digest = 'a'.repeat(64);
    const id = await put({
      action: 'SOMETHING_ODD',
      at: '2025-03-04T12:00:00Z',
      details: {
        pinOwnerId: staff.cashier.employeeId,
        tokenHash: 'abc',
        nested: { pin: '1234', name: 'Front' },
        list: [{ apiKey: 'k' }, 'plain'],
        checksum: digest,
        orderId: staff.owner.employeeId,
      },
    });
    const one = AuditLogDetailSchema.parse((await detail(staff.owner.headers, id)).json());
    expect(one.details).toEqual({
      pinOwnerId: staff.cashier.employeeId,
      tokenHash: '[withheld]',
      nested: { pin: '[withheld]', name: 'Front' },
      list: [{ apiKey: '[withheld]' }, 'plain'], // secret-scan: allow (the withheld marker, not a value)
      checksum: '[withheld]',
      orderId: staff.owner.employeeId,
    });
    expect(one.withheld.sort()).toEqual(['checksum', 'list[0].apiKey', 'nested.pin', 'tokenHash']);
    // The secret values are gone from what the row says. Searched in the details and the
    // list of withheld names only: the row's ids and times are random and may hold any four
    // digits by chance (R-116).
    expect(JSON.stringify([one.details, one.withheld])).not.toContain('1234');
  });

  it('filters by action (exact or prefix), by who did it and by target', async () => {
    const at = '2025-03-05T12:00:00Z';
    const entered = await put({
      action: 'CARD_SETTLEMENT_ENTERED',
      at,
      targetType: 'card_settlement',
      targetId: 's1',
    });
    const corrected = await put({
      action: 'CARD_SETTLEMENT_CORRECTED',
      at,
      actor: staff.manager.employeeId,
      targetType: 'card_settlement',
      targetId: 's2',
    });
    // `_` is a literal here, not a one-character wildcard.
    await put({ action: 'CARDXSETTLEMENT_ENTERED', at });
    const noSale = await put({ action: 'NO_SALE', at, actor: staff.cashier.employeeId });
    const q = { from: '2025-03-05', to: '2025-03-05' };
    const ids = async (extra: Record<string, string>) =>
      new Set((await ok(staff.manager.headers, { ...q, ...extra })).entries.map((e) => e.id));
    expect(await ids({ action: 'NO_SALE' })).toEqual(new Set([noSale]));
    expect(await ids({ action: 'CARD_SETTLEMENT_*' })).toEqual(new Set([entered, corrected]));
    expect(await ids({ action: 'CARD_SETTLEMENT' })).toEqual(new Set());
    expect(await ids({ employeeId: staff.cashier.employeeId })).toEqual(new Set([noSale]));
    expect(await ids({ targetType: 'card_settlement' })).toEqual(new Set([entered, corrected]));
    expect(await ids({ targetType: 'card_settlement', targetId: 's2' })).toEqual(
      new Set([corrected]),
    );
    expect(
      await ids({ action: 'CARD_SETTLEMENT_*', employeeId: staff.manager.employeeId }),
    ).toEqual(new Set([corrected]));
    // Strict input: unknown parameters and malformed filters are refused.
    expect((await list(staff.manager.headers, { ...q, action: 'no sale' })).status).toBe(400);
    expect((await list(staff.manager.headers, { ...q, employeeId: 'bob' })).status).toBe(400);
    expect((await list(staff.manager.headers, { ...q, details: 'x' })).status).toBe(400);
    expect((await list(staff.manager.headers, { ...q, cursor: 'bm9wZQ' })).code).toBe(
      'AUDIT_CURSOR_INVALID',
    );
  });

  it('dates are business dates (cutoff 04:00), at most 62 of them, start before end', async () => {
    const lateNight = await put({ action: 'NO_SALE', at: '2025-04-11T03:59:00Z' });
    const morning = await put({ action: 'NO_SALE', at: '2025-04-11T04:00:00Z' });
    const day = async (d: string) =>
      (await ok(staff.manager.headers, { from: d, to: d })).entries.map((e) => e.id);
    expect(await day('2025-04-10')).toEqual([lateNight]);
    expect(await day('2025-04-11')).toEqual([morning]);
    expect(
      (await list(staff.manager.headers, { from: '2025-01-01', to: '2025-03-03' })).status,
    ).toBe(200);
    const tooLong = await list(staff.manager.headers, { from: '2025-01-01', to: '2025-03-04' });
    expect([tooLong.status, tooLong.code]).toEqual([400, 'AUDIT_RANGE_INVALID']);
    const backwards = await list(staff.manager.headers, { from: '2025-01-02', to: '2025-01-01' });
    expect([backwards.status, backwards.code]).toEqual([400, 'AUDIT_RANGE_INVALID']);
  });

  it('pages newest first, 50 at a time, without repeats or gaps while new entries arrive', async () => {
    const want: string[] = [];
    // 120 entries; ten share each second so the id breaks ties.
    for (let i = 0; i < 120; i++)
      want.push(
        await put({
          action: 'PAGE_TEST',
          at: new Date(
            Date.parse('2025-05-01T12:00:00Z') + Math.floor(i / 10) * 1000,
          ).toISOString(),
        }),
      );
    const q = { from: '2025-05-01', to: '2025-05-01', action: 'PAGE_TEST' };
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: AuditLogPage = await ok(staff.manager.headers, {
        ...q,
        ...(cursor === null ? {} : { cursor }),
      });
      pages++;
      expect(page.entries.length).toBeLessThanOrEqual(AUDIT_PAGE_SIZE);
      seen.push(...page.entries.map((e) => e.id));
      // Written between pages: newer than everything listed, so never on a later page.
      await put({ action: 'PAGE_TEST', at: '2025-05-01T13:00:00Z' });
      await put({ action: 'PAGE_TEST', at: '2025-05-01T12:00:30Z' });
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen.length).toBe(120);
    expect(new Set(seen)).toEqual(new Set(want));
    // Newest first, ties by id descending.
    const rows = await db
      .selectFrom('audit_logs')
      .select('id')
      .where('id', 'in', want)
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it('never shows another shop’s entries', async () => {
    const other = await put({
      action: 'NO_SALE',
      at: '2025-06-01T12:00:00Z',
      locationId: otherLocation,
    });
    const page = await ok(staff.owner.headers, { from: '2025-06-01', to: '2025-06-01' });
    expect(page.entries.map((e) => e.id)).not.toContain(other);
    expect((await detail(staff.owner.headers, other)).statusCode).toBe(404);
  });

  it('staff actions store no PIN, key or token, and the owner can read them', async () => {
    const owner = staff.owner.headers;
    const post = async (url: string, payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url, headers: owner, payload });
      expect(res.statusCode, `${url} ${res.body}`).toBeLessThan(300);
      return res;
    };
    const created = (
      await post('/v1/staff', { displayName: 'Robin', roleId: 'CASHIER', pin: '482913' })
    ).json<{ id: string }>();
    await post(`/v1/staff/${created.id}/pin`, { pin: '573920' });
    await post(`/v1/staff/${created.id}/name`, { displayName: 'Robin K' });
    await post(`/v1/staff/${created.id}/role`, { roleId: 'COOK' });
    await post(`/v1/staff/${created.id}/deactivate`, {});
    await post(`/v1/staff/${created.id}/reactivate`, { pin: '640271' });
    // A wrong PIN at sign-in leaves a trace (never the PIN).
    await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': staff.deviceToken },
      payload: { pin: '918273' },
    });
    // Staff rows are stamped by the database clock: search around today.
    const today = new Date(Date.now() - 4 * 3_600_000);
    const q = {
      from: new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10),
      to: new Date(today.getTime() + 86_400_000).toISOString().slice(0, 10),
    };
    const page = await ok(owner, { ...q, targetId: created.id });
    expect(page.entries.map((e) => e.action).sort()).toEqual(
      [
        'STAFF_CREATED',
        'STAFF_DEACTIVATED',
        'STAFF_PIN_SET',
        'STAFF_REACTIVATED',
        'STAFF_RENAMED',
        'STAFF_ROLE_CHANGED',
      ].sort(),
    );
    const rejected = await ok(owner, { ...q, action: 'PIN_REJECTED' });
    const ids = [...page.entries, ...rejected.entries].map((e) => e.id);
    expect(rejected.entries.length).toBeGreaterThan(0);
    for (const id of ids) {
      const one = AuditLogDetailSchema.parse((await detail(owner, id)).json());
      expect(one.withheld, one.entry.action).toEqual([]);
      const text = JSON.stringify(one);
      for (const pin of ['482913', '573920', '640271', '918273']) expect(text).not.toContain(pin);
    }
    // None of it reaches a manager.
    expect((await ok(staff.manager.headers, { ...q, targetId: created.id })).entries).toEqual([]);
    expect((await ok(staff.manager.headers, { ...q, action: 'PIN_REJECTED' })).entries).toEqual([]);
  });

  it('reading the log writes nothing', async () => {
    const id = await put({ action: 'NO_SALE', at: '2025-07-01T12:00:00Z' });
    const count = async () =>
      Number(
        (await sql<{ n: string }>`SELECT count(*)::text AS n FROM audit_logs`.execute(db)).rows[0]
          ?.n,
      );
    const outbox = async () =>
      Number(
        (await sql<{ n: string }>`SELECT count(*)::text AS n FROM outbox_events`.execute(db))
          .rows[0]?.n,
      );
    const [a, o] = [await count(), await outbox()];
    await ok(staff.owner.headers, { from: '2025-07-01', to: '2025-07-01' });
    await ok(staff.manager.headers, { from: '2025-07-01', to: '2025-07-01', action: 'NO_*' });
    expect((await detail(staff.owner.headers, id)).statusCode).toBe(200);
    expect((await detail(staff.manager.headers, id)).statusCode).toBe(200);
    expect([await count(), await outbox()]).toEqual([a, o]);
  });
});
