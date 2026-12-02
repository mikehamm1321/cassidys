import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../src/idempotency/hash';
import type { FastifyInstance } from 'fastify';
import { NoSaleResultSchema, RegisterStateSchema } from '@cassidys/contracts';
import {
  createDb,
  hashPin,
  resetAndMigrate,
  StaffStore,
  RegisterStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * M6-T11: the register over HTTP. A manager names the printer a terminal's cash drawer hangs
 * on; "No sale" asks for one opening and is always on record with who pressed it.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('the register: drawer set-up and "No sale" (M6-T11)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let cook: Record<string, string>;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next(),
    printer = systemIdGen.next();

  const noSale = (headers: Record<string, string>, payload: object = {}, key?: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/register/no-sale',
      headers: { ...headers, 'idempotency-key': key ?? systemIdGen.next() },
      payload,
    });
  const setDrawer = (headers: Record<string, string>, printerId: string | null) =>
    app.inject({ method: 'PUT', url: '/v1/register/drawer', headers, payload: { printerId } });
  const opens = () =>
    db
      .selectFrom('drawer_opens')
      .select(['id', 'reason', 'employee_id', 'device_id', 'approved_by_employee_id', 'note'])
      .where('location_id', '=', location)
      .orderBy('requested_at')
      .execute();
  const code = (res: Awaited<ReturnType<typeof noSale>>) =>
    res.json<{ error: { code: string } }>().error.code;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_register'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'register_api',
        name: 'Register',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: location,
        name: 'Receipt',
        profile: 'star-graphic',
        transport: 'TCP',
        host: '192.0.2.10',
        port: 9100,
        enabled: true,
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'register_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const { token } = await loginWithPin(app, staff.deviceToken, '4444', cookId);
    cook = staffHeaders(token, staff.deviceToken);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs a signed-in employee, and a manager to set the drawer up', async () => {
    for (const [method, url] of [
      ['GET', '/v1/register'],
      ['PUT', '/v1/register/drawer'],
      ['POST', '/v1/register/no-sale'],
    ] as const)
      expect((await app.inject({ method, url, payload: {} })).statusCode).toBe(401);
    const refused = await setDrawer(staff.cashier.headers, printer);
    expect(refused.statusCode).toBe(403);
    expect(code(refused)).toBe('PERMISSION_DENIED');
  });

  it('without a drawer on this terminal, "No sale" is refused plainly and nothing is logged', async () => {
    const state = await app.inject({
      method: 'GET',
      url: '/v1/register',
      headers: staff.cashier.headers,
    });
    expect(RegisterStateSchema.parse(state.json())).toEqual({ drawer: null });
    const res = await noSale(staff.manager.headers);
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('REGISTER_NO_DRAWER');
    expect(await opens()).toEqual([]);
  });

  it('refuses a Windows queue with REGISTER_PRINTER_UNSUPPORTED (409)', async () => {
    await db
      .updateTable('printers')
      .set({ transport: 'WINDOWS', queue_name: 'Queue', host: null })
      .where('id', '=', printer)
      .execute();
    try {
      const refused = await setDrawer(staff.manager.headers, printer);
      expect(refused.statusCode).toBe(409);
      expect(code(refused)).toBe('REGISTER_PRINTER_UNSUPPORTED');
      expect(await opens()).toEqual([]);
    } finally {
      await db
        .updateTable('printers')
        .set({ transport: 'TCP', queue_name: null, host: '192.0.2.10', port: 9100 })
        .where('id', '=', printer)
        .execute();
    }
  });

  it('a manager names the printer; a printer that does not exist is refused', async () => {
    const unknown = await setDrawer(staff.manager.headers, systemIdGen.next());
    expect(unknown.statusCode).toBe(404);
    expect(code(unknown)).toBe('REGISTER_PRINTER_NOT_FOUND');
    expect((await setDrawer(staff.manager.headers, 'receipt')).statusCode).toBe(400);
    const set = await setDrawer(staff.manager.headers, printer);
    expect(set.statusCode).toBe(200);
    expect(RegisterStateSchema.parse(set.json())).toEqual({
      drawer: { printerId: printer, printerName: 'Receipt', usable: true },
    });
  });

  it('a manager presses "No sale": one opening, logged with who pressed it; a repeat is the same one', async () => {
    const key = systemIdGen.next();
    const res = await noSale(staff.manager.headers, {}, key);
    expect(res.statusCode).toBe(201);
    const opened = NoSaleResultSchema.parse(res.json());
    expect(opened.printerName).toBe('Receipt');
    const again = await noSale(staff.manager.headers, {}, key);
    expect(again.statusCode).toBe(201);
    expect(NoSaleResultSchema.parse(again.json())).toEqual(opened);
    expect(await opens()).toEqual([
      {
        id: opened.drawerOpenId,
        reason: 'NO_SALE',
        employee_id: staff.manager.employeeId,
        device_id: staff.deviceId,
        approved_by_employee_id: null,
        note: null,
      },
    ]);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'target_id'])
      .where('location_id', '=', location)
      .where('action', '=', 'NO_SALE')
      .execute();
    expect(audit).toEqual([
      { actor_employee_id: staff.manager.employeeId, target_id: opened.drawerOpenId },
    ]);
    // A request that is not a "No sale" is refused before anything is written.
    expect((await noSale(staff.manager.headers, { amountCents: 500 })).statusCode).toBe(400);
    expect((await noSale(staff.manager.headers, { note: '' })).statusCode).toBe(400);
    expect(await opens()).toHaveLength(1);
  });

  it('a cashier needs a manager PIN for each opening; the approval is spent with it', async () => {
    const asked = await noSale(staff.cashier.headers);
    expect(asked.statusCode).toBe(403);
    const refusal = asked.json<{
      error: {
        code: string;
        details: { permission: string; overridable: boolean; challenge: string };
      };
    }>().error;
    expect(refusal).toMatchObject({
      code: 'PERMISSION_DENIED',
      message: "A manager's PIN is needed to open the register",
      details: { permission: 'NO_SALE', overridable: true },
    });
    expect(await opens()).toHaveLength(1);
    expect(refusal.details.challenge).toBe(
      createHash('sha256')
        .update(
          canonicalJson({
            permission: 'NO_SALE',
            change: { noSaleAt: staff.deviceId },
          }),
        )
        .digest('hex'),
    );
    const approve = async (permission: string, challenge?: string, pin = PINS.manager) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/override',
        headers: staff.cashier.headers,
        payload: { pin, permission, reason: 'No sale', ...(challenge ? { challenge } : {}) },
      });
    // An approval for something else, or one bound to nothing, opens nothing.
    const refund = (await approve('REFUND', refusal.details.challenge)).json<{
      overrideId: string;
    }>().overrideId;
    const unbound = (await approve('NO_SALE')).json<{ overrideId: string }>().overrideId;
    for (const overrideId of [refund, unbound]) {
      const misuse = await noSale(staff.cashier.headers, { overrideId });
      expect(misuse.statusCode).toBe(403);
      expect(code(misuse)).toBe('REGISTER_APPROVAL_SPENT');
    }
    // A cook is asked the same way.
    expect((await noSale(cook)).statusCode).toBe(403);
    // A cashier's own PIN, or another cashier's, approves nothing (owner, 2026-11-14).
    const self = await approve('NO_SALE', refusal.details.challenge, PINS.cashier);
    expect(self.statusCode).toBe(403);
    expect(await opens()).toHaveLength(1);
    const approved = await approve('NO_SALE', refusal.details.challenge);
    expect(approved.statusCode).toBe(201);
    const overrideId = approved.json<{ overrideId: string }>().overrideId;
    const res = await noSale(staff.cashier.headers, { overrideId, note: 'till check' });
    expect(res.statusCode).toBe(201);
    const opened = NoSaleResultSchema.parse(res.json());
    const row = (await opens()).find((o) => o.id === opened.drawerOpenId);
    expect(row).toMatchObject({
      reason: 'NO_SALE',
      employee_id: staff.cashier.employeeId,
      approved_by_employee_id: staff.manager.employeeId,
      note: 'till check',
    });
    // The same approval does not open it a second time.
    const second = await noSale(staff.cashier.headers, { overrideId });
    expect(second.statusCode).toBe(403);
    expect(code(second)).toBe('REGISTER_APPROVAL_SPENT');
    expect(await opens()).toHaveLength(2);
  });

  it('an ambiguous store failure does not claim that nothing was logged', async () => {
    const store = vi
      .spyOn(RegisterStore.prototype, 'noSale')
      .mockRejectedValueOnce(new Error('commit reply lost'));
    try {
      const response = await noSale(staff.manager.headers);
      expect(response.statusCode).toBe(503);
      expect(response.json<{ error: { message: string } }>().error.message).toBe(
        'The hub could not confirm whether the register request was logged. Check the drawer.',
      );
    } finally {
      store.mockRestore();
    }
  });

  it('a manager takes the drawer off the terminal; "No sale" then opens nothing', async () => {
    const cleared = await setDrawer(staff.manager.headers, null);
    expect(RegisterStateSchema.parse(cleared.json())).toEqual({ drawer: null });
    expect(code(await noSale(staff.manager.headers))).toBe('REGISTER_NO_DRAWER');
    expect(await opens()).toHaveLength(2);
  });
});
