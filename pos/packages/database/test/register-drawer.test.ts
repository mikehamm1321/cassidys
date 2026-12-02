import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { DRAWER_OPEN_WINDOW_MS, RegisterError, RegisterStore } from '../src/register/drawer';

/**
 * M6-T11: the register's cash drawer. Every opening asked for is on record (who, where,
 * why); it is sent to the printer's drawer port within seconds or never.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('the register drawer (M6-T11)', () => {
  let db: Db, register: RegisterStore;
  const location = systemIdGen.next(),
    elsewhere = systemIdGen.next();
  const cashier = systemIdGen.next(),
    cook = systemIdGen.next(),
    manager = systemIdGen.next();
  const front = systemIdGen.next(),
    phones = systemIdGen.next();
  const receipt = systemIdGen.next(),
    kitchen = systemIdGen.next(),
    foreign = systemIdGen.next();
  const session = systemIdGen.next();
  const clock = fakeClock('2026-11-10T20:00:00Z');
  const press = (employeeId = cashier, key: string = systemIdGen.next(), deviceId = front) => ({
    actor: { employeeId, deviceId },
    key,
    canNoSale: true,
  });
  const opens = () =>
    db.selectFrom('drawer_opens').selectAll().where('location_id', '=', location).execute();
  const kindOf = (error: unknown) => (error instanceof RegisterError ? error.kind : error);
  const refusal = async (work: Promise<unknown>) => {
    try {
      await work;
      return 'accepted';
    } catch (error) {
      return kindOf(error);
    }
  };
  async function approval(challenge: string, permission = 'NO_SALE') {
    const id = systemIdGen.next();
    await db
      .insertInto('manager_overrides')
      .values({
        id,
        location_id: location,
        approved_by_employee_id: manager,
        requested_by_session_id: session,
        device_id: front,
        permission,
        reason: 'No sale',
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 120_000),
        consumed_at: null,
        challenge,
      })
      .execute();
    return id;
  }

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_register_drawer');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [location, elsewhere])
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
    register = new RegisterStore(db, clock, systemIdGen);
    for (const [id, name] of [
      [front, 'Front counter'],
      [phones, 'Phones'],
    ] as const)
      await db
        .insertInto('devices')
        .values({ id, location_id: location, kind: 'TERMINAL', name, token_hash: id })
        .execute();
    for (const [id, name, role] of [
      [cashier, 'Sam', 'CASHIER'],
      [cook, 'Kit', 'COOK'],
      [manager, 'Riley', 'MANAGER'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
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
    await db
      .insertInto('staff_sessions')
      .values({
        id: session,
        location_id: location,
        employee_id: cook,
        device_id: front,
        token_hash: session,
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 900,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    for (const [id, loc, name, profile] of [
      [receipt, location, 'Receipt', 'star-graphic'],
      [kitchen, location, 'Kitchen', 'escpos'],
      [foreign, elsewhere, 'Other shop', 'escpos'],
    ] as const)
      await db
        .insertInto('printers')
        .values({
          id,
          location_id: loc,
          name,
          profile,
          transport: 'TCP',
          host: '192.0.2.10',
          port: 9100,
          enabled: true,
        })
        .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('only managers and the owner hold "No sale" (2026111402); cashiers, cooks and drivers do not', async () => {
    const roles = await db.selectFrom('roles').select(['id', 'permissions']).execute();
    const may = (id: string) => roles.some((r) => r.id === id && r.permissions.includes('NO_SALE'));
    expect(['CASHIER', 'MANAGER', 'OWNER', 'COOK', 'DRIVER'].map(may)).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
  });

  it('a terminal without a drawer opens nothing and logs nothing', async () => {
    expect(await register.state(location, front)).toEqual({ drawer: null });
    expect(await refusal(register.noSale(location, {}, press()))).toBe('NO_DRAWER');
    expect(await opens()).toEqual([]);
    expect(
      await db.selectFrom('audit_logs').select('id').where('action', '=', 'NO_SALE').execute(),
    ).toEqual([]);
  });

  it('refuses a Windows queue for the drawer, including a previously configured printer', async () => {
    const actor = { employeeId: manager, deviceId: front };
    await db
      .updateTable('printers')
      .set({ transport: 'WINDOWS', queue_name: 'Queue', host: null })
      .where('id', '=', receipt)
      .execute();
    try {
      expect(await refusal(register.setDrawer(location, { printerId: receipt }, actor))).toBe(
        'PRINTER_UNSUPPORTED',
      );
      expect(await register.state(location, front)).toEqual({ drawer: null });
      // A printer may have been reconfigured after the terminal was set up.
      await db
        .updateTable('devices')
        .set({ drawer_printer_id: receipt })
        .where('id', '=', front)
        .execute();
      expect(await register.state(location, front)).toEqual({
        drawer: {
          printerId: receipt,
          printerName: 'Receipt',
          usable: false,
        },
      });
      expect(await refusal(register.noSale(location, {}, press()))).toBe('NO_DRAWER');
      expect(await opens()).toEqual([]);
    } finally {
      await db
        .updateTable('devices')
        .set({ drawer_printer_id: null })
        .where('id', '=', front)
        .execute();
      await db
        .updateTable('printers')
        .set({ transport: 'TCP', queue_name: null, host: '192.0.2.10', port: 9100 })
        .where('id', '=', receipt)
        .execute();
    }
  });

  it('a manager names the printer the drawer hangs on, for that terminal only, on record', async () => {
    const actor = { employeeId: manager, deviceId: front };
    expect(await refusal(register.setDrawer(location, { printerId: foreign }, actor))).toBe(
      'PRINTER_NOT_FOUND',
    );
    expect(await register.setDrawer(location, { printerId: receipt }, actor)).toEqual({
      drawer: { printerId: receipt, printerName: 'Receipt', usable: true },
    });
    // Saying the same again is not a change.
    await register.setDrawer(location, { printerId: receipt }, actor);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'target_id', 'details'])
      .where('action', '=', 'REGISTER_DRAWER_SET')
      .execute();
    expect(audit).toEqual([
      { actor_employee_id: manager, target_id: front, details: { from: null, to: receipt } },
    ]);
    expect(await register.state(location, phones)).toEqual({ drawer: null });
  });

  it('"No sale" asks for one opening, good for a few seconds, and says who pressed it', async () => {
    const key = systemIdGen.next();
    const first = await register.noSale(
      location,
      { note: 'change for a twenty' },
      press(cashier, key),
    );
    expect(first.printerName).toBe('Receipt');
    expect(first.requestedAt).toBe(clock.now().toISOString());
    // The same press again (a lost reply) is the same opening, not a second one.
    expect(
      await register.noSale(location, { note: 'change for a twenty' }, press(cashier, key)),
    ).toEqual(first);
    const rows = await opens();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.drawerOpenId,
      printer_id: receipt,
      reason: 'NO_SALE',
      payment_id: null,
      employee_id: cashier,
      device_id: front,
      approved_by_employee_id: null,
      note: 'change for a twenty',
      status: 'QUEUED',
      attempts: 0,
    });
    expect(new Date(rows[0]?.expires_at ?? 0).getTime() - clock.now().getTime()).toBe(
      DRAWER_OPEN_WINDOW_MS,
    );
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'device_id', 'target_type', 'target_id', 'reason', 'details'])
      .where('action', '=', 'NO_SALE')
      .execute();
    expect(audit).toEqual([
      {
        actor_employee_id: cashier,
        device_id: front,
        target_type: 'drawer_open',
        target_id: first.drawerOpenId,
        reason: 'change for a twenty',
        details: { printerId: receipt, approvedBy: null, overrideId: null },
      },
    ]);
    // Someone else's press cannot ride on that key, nor the same press with other words.
    expect(await refusal(register.noSale(location, {}, press(cashier, key)))).toBe('KEY_REUSED');
    expect(
      await refusal(
        register.noSale(location, { note: 'change for a twenty' }, press(manager, key)),
      ),
    ).toBe('KEY_REUSED');
    expect(await opens()).toHaveLength(1);
  });

  it('staff who may not open it need a manager approval for exactly one opening', async () => {
    const before = (await opens()).length;
    const asCook = (extra: object = {}) => ({
      actor: { employeeId: cook, deviceId: front },
      key: systemIdGen.next(),
      canNoSale: false,
      ...extra,
    });
    expect(await refusal(register.noSale(location, {}, asCook()))).toBe('FORBIDDEN');
    const challenge = 'c'.repeat(64);
    // An approval for something else, or for another change, opens nothing.
    const refund = await approval(challenge, 'REFUND');
    const other = await approval('d'.repeat(64));
    for (const overrideId of [refund, other])
      expect(
        await refusal(
          register.noSale(
            location,
            { overrideId },
            asCook({ approval: { overrideId, sessionId: session, challenge } }),
          ),
        ),
      ).toBe('APPROVAL_SPENT');
    const overrideId = await approval(challenge);
    const expired = await approval(challenge);
    await db
      .updateTable('manager_overrides')
      .set({ expires_at: clock.now() })
      .where('id', '=', expired)
      .execute();
    expect(
      await refusal(
        register.noSale(
          location,
          { overrideId: expired },
          asCook({
            approval: { overrideId: expired, sessionId: session, challenge },
          }),
        ),
      ),
    ).toBe('APPROVAL_SPENT');
    // Not from another session.
    expect(
      await refusal(
        register.noSale(
          location,
          { overrideId },
          asCook({ approval: { overrideId, sessionId: systemIdGen.next(), challenge } }),
        ),
      ),
    ).toBe('APPROVAL_SPENT');
    expect((await opens()).length).toBe(before);
    const opened = await register.noSale(
      location,
      { overrideId },
      asCook({ approval: { overrideId, sessionId: session, challenge } }),
    );
    const row = (await opens()).find((o) => o.id === opened.drawerOpenId);
    expect(row).toMatchObject({ employee_id: cook, approved_by_employee_id: manager });
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'details'])
      .where('target_id', '=', opened.drawerOpenId)
      .orderBy('action')
      .execute();
    expect(audit).toEqual([
      {
        action: 'MANAGER_OVERRIDE_USED',
        actor_employee_id: manager,
        details: { overrideId, permission: 'NO_SALE' },
      },
      {
        action: 'NO_SALE',
        actor_employee_id: cook,
        details: { printerId: receipt, approvedBy: manager, overrideId },
      },
    ]);
    // One approval, one opening.
    expect(
      await refusal(
        register.noSale(
          location,
          { overrideId },
          asCook({ approval: { overrideId, sessionId: session, challenge } }),
        ),
      ),
    ).toBe('APPROVAL_SPENT');
    expect((await opens()).length).toBe(before + 1);
  });

  it('the hardware service sends each request once, oldest first', async () => {
    // Two are waiting from the tests above.
    const first = await register.claim(location, 'worker-1', clock.now(), 30_000);
    expect(first).toMatchObject({ status: 'SENDING', attempts: 1, locked_by: 'worker-1' });
    expect(first?.printer).toMatchObject({ id: receipt, profile: 'star-graphic' });
    const second = await register.claim(location, 'worker-1', clock.now(), 30_000);
    expect(second?.id).not.toBe(first?.id);
    expect(
      new Date(first?.requested_at ?? 0).getTime() <= new Date(second?.requested_at ?? 0).getTime(),
    ).toBe(true);
    expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
    if (!first || !second) throw new Error('expected two requests');
    // Another worker's stale handle settles nothing.
    expect(await register.settle({ ...first, locked_by: 'worker-2' }, 'SENT', clock.now())).toBe(
      false,
    );
    expect(await register.settle(first, 'SENT', clock.now())).toBe(true);
    expect(await register.settle(first, 'FAILED', clock.now(), 'LATE')).toBe(false);
    expect(await register.settle(second, 'FAILED', clock.now(), 'PRINTER_OFFLINE')).toBe(true);
    const rows = await opens();
    expect(rows.find((o) => o.id === first.id)).toMatchObject({
      status: 'SENT',
      locked_by: null,
      last_error: null,
    });
    expect(rows.find((o) => o.id === first.id)?.sent_at).not.toBeNull();
    expect(rows.find((o) => o.id === second.id)).toMatchObject({
      status: 'FAILED',
      last_error: 'PRINTER_OFFLINE',
      sent_at: null,
    });
    // Finished is finished: nothing waits.
    expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
  });

  it('a request that could not be sent in time is never sent', async () => {
    const waiting = await register.noSale(location, {}, press());
    clock.advance(DRAWER_OPEN_WINDOW_MS - 1);
    const lateButInTime = await register.claim(location, 'worker-1', clock.now(), 30_000);
    expect(lateButInTime?.id).toBe(waiting.drawerOpenId);
    if (lateButInTime) await register.settle(lateButInTime, 'SENT', clock.now());

    const tooLate = await register.noSale(location, {}, press());
    clock.advance(DRAWER_OPEN_WINDOW_MS);
    expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
    expect((await opens()).find((o) => o.id === tooLate.drawerOpenId)).toMatchObject({
      status: 'EXPIRED',
      attempts: 0,
      last_error: 'NOT_SENT_IN_TIME',
      sent_at: null,
    });
  });

  it('a worker that died while sending leaves it uncertain, never sent again', async () => {
    const open = await register.noSale(location, {}, press());
    const claimed = await register.claim(location, 'worker-1', clock.now(), 30_000);
    expect(claimed?.id).toBe(open.drawerOpenId);
    clock.advance(30_001);
    expect(await register.claim(location, 'worker-2', clock.now(), 30_000)).toBeNull();
    expect((await opens()).find((o) => o.id === open.drawerOpenId)).toMatchObject({
      status: 'UNKNOWN',
      last_error: 'WORKER_LEASE_EXPIRED',
      locked_by: null,
    });
    if (claimed) expect(await register.settle(claimed, 'SENT', clock.now())).toBe(false);
  });

  it('a drawer whose printer is turned off stays shut: "No sale" says so and logs nothing', async () => {
    const waiting = await register.noSale(location, {}, press());
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', receipt).execute();
    const before = (await opens()).length;
    expect(await register.state(location, front)).toEqual({
      drawer: { printerId: receipt, printerName: 'Receipt', usable: false },
    });
    expect(await refusal(register.noSale(location, {}, press()))).toBe('NO_DRAWER');
    expect((await opens()).length).toBe(before);
    // The one asked for just before waits, is not sent to a printer that is off, and expires.
    expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
    clock.advance(DRAWER_OPEN_WINDOW_MS);
    await register.claim(location, 'worker-1', clock.now(), 30_000);
    expect((await opens()).find((o) => o.id === waiting.drawerOpenId)?.status).toBe('EXPIRED');
    await db.updateTable('printers').set({ enabled: true }).where('id', '=', receipt).execute();
    expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
  });

  it('a queued kick is never claimed after its printer changes to a Windows queue', async () => {
    const waiting = await register.noSale(location, {}, press());
    await db
      .updateTable('printers')
      .set({ transport: 'WINDOWS', host: null, queue_name: 'Queue' })
      .where('id', '=', receipt)
      .execute();
    try {
      expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
      clock.advance(DRAWER_OPEN_WINDOW_MS);
      expect(await register.claim(location, 'worker-1', clock.now(), 30_000)).toBeNull();
      expect((await opens()).find((o) => o.id === waiting.drawerOpenId)?.status).toBe('EXPIRED');
    } finally {
      await db
        .updateTable('printers')
        .set({ transport: 'TCP', host: '192.0.2.10', queue_name: null })
        .where('id', '=', receipt)
        .execute();
    }
  });

  it('the database keeps the log as it was written', async () => {
    const open = await register.noSale(location, {}, press());
    const attempt = async (statement: ReturnType<typeof sql>) => {
      try {
        await statement.execute(db);
        return 'accepted';
      } catch (error) {
        return (error as Error).message;
      }
    };
    const id = open.drawerOpenId;
    expect(await attempt(sql`DELETE FROM drawer_opens WHERE id=${id}`)).toMatch(/never deleted/);
    expect(
      await attempt(sql`UPDATE drawer_opens SET employee_id=${manager} WHERE id=${id}`),
    ).toMatch(/cannot be changed/);
    expect(await attempt(sql`UPDATE drawer_opens SET note='x' WHERE id=${id}`)).toMatch(
      /cannot be changed/,
    );
    expect(
      await attempt(
        sql`UPDATE drawer_opens SET expires_at=expires_at + interval '30 seconds' WHERE id=${id}`,
      ),
    ).toMatch(/cannot be changed/);
    // Straight to "sent" without a try, and back to waiting after it finished: both refused.
    expect(
      await attempt(sql`UPDATE drawer_opens SET status='SENT', sent_at=now() WHERE id=${id}`),
    ).toMatch(/cannot go from QUEUED to SENT/);
    const claimed = await register.claim(location, 'worker-1', clock.now(), 30_000);
    if (claimed) await register.settle(claimed, 'SENT', clock.now());
    expect(
      await attempt(
        sql`UPDATE drawer_opens SET status='QUEUED', attempts=0, sent_at=NULL WHERE id=${id}`,
      ),
    ).toMatch(/cannot go from SENT to QUEUED/);
    // A request good for minutes is refused when written.
    expect(
      await attempt(sql`INSERT INTO drawer_opens(id,location_id,printer_id,reason,employee_id,device_id,request_key,requested_at,expires_at)
        VALUES(${systemIdGen.next()},${location},${receipt},'NO_SALE',${cashier},${front},'slow',now(),now() + interval '5 minutes')`),
    ).toMatch(/check constraint/);
    // And one for another shop's printer.
    expect(
      await attempt(sql`INSERT INTO drawer_opens(id,location_id,printer_id,reason,employee_id,device_id,request_key,requested_at,expires_at)
        VALUES(${systemIdGen.next()},${location},${foreign},'NO_SALE',${cashier},${front},'foreign',now(),now() + interval '10 seconds')`),
    ).toMatch(/foreign key/);
  });

  it('a manager can take the drawer off a terminal again', async () => {
    const actor = { employeeId: manager, deviceId: front };
    expect(await register.setDrawer(location, { printerId: null }, actor)).toEqual({
      drawer: null,
    });
    expect(await refusal(register.noSale(location, {}, press()))).toBe('NO_DRAWER');
    await register.setDrawer(location, { printerId: kitchen }, actor);
    expect((await register.state(location, front)).drawer?.printerName).toBe('Kitchen');
  });
});
