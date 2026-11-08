import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { systemIdGen } from '@cassidys/domain';
import type { CashCommand } from '@cassidys/contracts';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { CashStore } from '../src/accounting/cash';
import { LedgerStore } from '../src/accounting/ledger';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { OutboxQueue } from '../src/outbox/queue';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('authorized driver cash movements', () => {
  let db: Db, url: string, cash: CashStore, shifts: DriverShiftStore;
  const location = systemIdGen.next(),
    otherLocation = systemIdGen.next(),
    driver = systemIdGen.next(),
    manager = systemIdGen.next(),
    coworker = systemIdGen.next(),
    drawerId = systemIdGen.next();
  const clock = fakeClock('2026-11-08T20:00:00Z'),
    actor = { deviceId: systemIdGen.next(), employeeId: manager };
  const run = (
    command: CashCommand,
    key: string = systemIdGen.next(),
    canManage = true,
    employeeId = manager,
  ) => cash.execute(location, command, { key, actor: { ...actor, employeeId }, canManage });
  const openShift = async (employeeId = driver) => {
    const id = systemIdGen.next();
    await shifts.execute(
      location,
      { type: 'OPEN', shiftId: id, employeeId, bankCents: 2000 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    return id;
  };
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_cash');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [location, otherLocation])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id,
          name: 'Synthetic cash',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    for (const id of [driver, manager, coworker])
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: 'Synthetic',
          role_id: id === manager ? 'MANAGER' : 'DRIVER',
          active: true,
          pin_hash: 'test',
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    cash = new CashStore(db, clock, systemIdGen);
    shifts = new DriverShiftStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  let shiftId: string;
  it('replays legacy uppercase UUID receipts after canonicalization without accepting changed content or actors', async () => {
    const command = {
      type: 'CREATE_DRAWER' as const,
      drawerId: systemIdGen.next().toUpperCase(),
      name: 'Legacy empty drawer',
      openingCents: 0,
    };
    const key = systemIdGen.next(),
      id = systemIdGen.next();
    const result = { commandId: id, drawerId: command.drawerId };
    await db
      .insertInto('money_commands')
      .values({
        id,
        location_id: location,
        shift_id: null,
        command_key: key,
        command_hash: createHash('sha256')
          .update(
            JSON.stringify({ command, actor: { employeeId: manager, deviceId: actor.deviceId } }),
          )
          .digest('hex'),
        type: command.type,
        request: JSON.stringify(command),
        result: JSON.stringify(result),
        actor_id: manager,
        device_id: actor.deviceId,
        recorded_at: clock.now(),
      })
      .execute();
    expect(await run(command, key)).toEqual({
      ...result,
      drawerId: command.drawerId.toLowerCase(),
    });
    await expect(run({ ...command, openingCents: 1 }, key)).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
    await expect(run(command, key, true, coworker)).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    await expect(
      cash.execute(location, command, {
        key,
        actor: { ...actor, deviceId: systemIdGen.next() },
        canManage: true,
      }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });
  it('requires manager drawer setup and records zero as a count without inventing a posting', async () => {
    const command = {
      type: 'CREATE_DRAWER' as const,
      drawerId,
      name: 'Front',
      openingCents: 10000,
    };
    await expect(run(command, 'forbidden', false, driver)).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    const a = await run(command, 'drawer');
    expect(await run(command, 'drawer')).toEqual(a);
    expect((await cash.drawers(location))[0]).toMatchObject({ id: drawerId, balanceCents: 10000 });
    const zeroId = systemIdGen.next();
    await run({ type: 'CREATE_DRAWER', drawerId: zeroId, name: 'Empty', openingCents: 0 });
    expect((await cash.drawers(location)).find((d) => d.id === zeroId)?.balanceCents).toBe(0);
    expect(
      await db
        .selectFrom('journal_transactions')
        .select('id')
        .where('source_id', '=', zeroId)
        .execute(),
    ).toEqual([]);
  });
  it('distinguishes declared bank from issued cash, restricts ownership and blocks unfunded transfers', async () => {
    shiftId = await openShift();
    expect(await cash.get(location, shiftId, driver)).toMatchObject({
      version: 0,
      projection: { cashBalanceCents: 0 },
    });
    expect(await cash.get(location, shiftId, coworker)).toBeUndefined();
    expect(await cash.get(otherLocation, shiftId)).toBeUndefined();
    const command = {
      type: 'ISSUE_BANK' as const,
      shiftId,
      expectedVersion: 0,
      drawerId,
      amountCents: 2000,
      reason: 'Issued starting bank',
    };
    await expect(run(command, 'own-bank', false, driver)).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    await expect(run({ ...command, amountCents: 10001 })).rejects.toMatchObject({
      kind: 'INSUFFICIENT_CASH',
    });
    const saved = await run(command, 'issue-bank');
    expect(saved).toMatchObject({ shiftId, version: 1 });
    await expect(run(command, 'issue-bank', false)).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(run(command, 'issue-bank', false, driver)).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new CashStore(restarted, clock, systemIdGen).execute(location, command, {
          key: 'issue-bank',
          actor,
          canManage: true,
        }),
      ).toEqual(saved);
    } finally {
      await restarted.destroy();
    }
    expect(await cash.get(location, shiftId, driver)).toMatchObject({
      version: 1,
      projection: { cashBalanceCents: 2000 },
    });
    expect((await cash.drawers(location)).find((d) => d.id === drawerId)?.balanceCents).toBe(8000);
    await expect(
      shifts.execute(
        location,
        { type: 'CLOSE', shiftId, expectedVersion: 1 },
        { actor, key: 'bypass-close', canManage: true },
      ),
    ).rejects.toMatchObject({ kind: 'SETTLEMENT_REQUIRED' });
  });
  it('records actual hand-in and separate retained tips with exact retry and conflict checks', async () => {
    const declaration = {
      type: 'DECLARE_CASH_TIPS' as const,
      shiftId,
      expectedVersion: 1,
      amountCents: 500,
    };
    await expect(run(declaration, 'coworker-tips', false, coworker)).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    await run(declaration, 'tips', false, driver);
    const handIn = {
      type: 'HAND_IN' as const,
      shiftId,
      expectedVersion: 2,
      drawerId,
      amountCents: 1500,
      reason: 'Counted cash received',
    };
    const [a, b] = await Promise.all([run(handIn, 'hand-in'), run(handIn, 'hand-in')]);
    expect(a).toEqual(b);
    await expect(run({ ...handIn, amountCents: 1501 }, 'hand-in')).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
    await expect(run(handIn)).rejects.toMatchObject({ kind: 'CONFLICT' });
    expect(await cash.get(location, shiftId)).toMatchObject({
      version: 3,
      projection: { cashBalanceCents: 500, declaredCashTipsCents: 500, cardTipsOwedCents: 0 },
    });
    expect((await cash.drawers(location)).find((d) => d.id === drawerId)?.balanceCents).toBe(9500);
  });
  it('rolls back movement, journal, receipt and cash version when the final notification fails', async () => {
    const before = await cash.get(location, shiftId),
      balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    const original = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
      if (input.eventType === 'cash.changed') throw new Error('Cash notification unavailable');
      return original(trx, input);
    });
    try {
      await expect(
        run(
          {
            type: 'HAND_IN',
            shiftId,
            expectedVersion: 3,
            drawerId,
            amountCents: 500,
            reason: 'Final cash',
          },
          'rollback',
        ),
      ).rejects.toThrow('Cash notification unavailable');
    } finally {
      spy.mockRestore();
    }
    expect(await cash.get(location, shiftId)).toEqual(before);
    expect(await new LedgerStore(db, clock, systemIdGen).balances(location)).toEqual(balances);
    expect(
      await db
        .selectFrom('money_commands')
        .select('id')
        .where('command_key', '=', 'rollback')
        .execute(),
    ).toEqual([]);
  });
  it('keeps cash-free operational shifts closable and records a zero tip declaration without fake cash', async () => {
    const id = await openShift(coworker);
    await shifts.execute(
      location,
      { type: 'CLOSE', shiftId: id, expectedVersion: 1 },
      { actor, key: 'operational-close', canManage: true },
    );
    await expect(
      run(
        { type: 'DECLARE_CASH_TIPS', shiftId: id, expectedVersion: 0, amountCents: 0 },
        'closed-tips',
        false,
        coworker,
      ),
    ).rejects.toMatchObject({ kind: 'CLOSED' });
    await run(
      { type: 'DECLARE_CASH_TIPS', shiftId, expectedVersion: 3, amountCents: 0 },
      'zero-tips',
      false,
      driver,
    );
    expect(await cash.get(location, shiftId)).toMatchObject({
      version: 4,
      projection: { declaredCashTipsCents: 500, cashBalanceCents: 500 },
    });
  });
  it('rejects malformed movement payloads at the database boundary and preserves immutable history', async () => {
    const receipt = await db
      .selectFrom('money_commands')
      .selectAll()
      .where('command_key', '=', 'zero-tips')
      .executeTakeFirstOrThrow();
    for (const payload of [
      {},
      { type: 'CASH_TIPS_DECLARED' },
      { type: 'CASH_TIPS_DECLARED', amountCents: null },
    ]) {
      await expect(
        db
          .insertInto('driver_cash_movements')
          .values({
            id: systemIdGen.next(),
            location_id: location,
            shift_id: shiftId,
            driver_id: driver,
            command_id: receipt.id,
            payload: JSON.stringify(payload),
            drawer_id: null,
            journal_id: null,
            recorded_at: clock.now(),
          })
          .execute(),
      ).rejects.toThrow();
    }
    await expect(
      db
        .updateTable('money_commands')
        .set({ type: 'HAND_IN' })
        .where('id', '=', receipt.id)
        .execute(),
    ).rejects.toThrow();
    await expect(
      db.deleteFrom('driver_cash_movements').where('shift_id', '=', shiftId).execute(),
    ).rejects.toThrow();
  });
  it('rejects a same-transaction movement that contradicts its receipt or borrows another journal', async () => {
    const bank = await db
      .selectFrom('driver_cash_movements')
      .selectAll()
      .where('journal_id', 'is not', null)
      .executeTakeFirstOrThrow();
    for (const [request, payload, journalId, drawer] of [
      [
        { type: 'DECLARE_CASH_TIPS', amountCents: 0 },
        { type: 'CASH_TIPS_DECLARED', amountCents: 100 },
        null,
        null,
      ],
      [
        { type: 'ISSUE_BANK', amountCents: 100, drawerId },
        { type: 'BANK_ISSUED', amountCents: 100, drawerId },
        bank.journal_id,
        drawerId,
      ],
    ] as const) {
      await expect(
        db.transaction().execute(async (trx) => {
          const id = systemIdGen.next();
          await trx
            .insertInto('money_commands')
            .values({
              id,
              location_id: location,
              shift_id: shiftId,
              command_key: id,
              command_hash: '0'.repeat(64),
              type: request.type,
              request: JSON.stringify({ ...request, shiftId, expectedVersion: 4 }),
              result: '{}',
              actor_id: manager,
              device_id: actor.deviceId,
              recorded_at: clock.now(),
            })
            .execute();
          await trx
            .insertInto('driver_cash_movements')
            .values({
              id: systemIdGen.next(),
              location_id: location,
              shift_id: shiftId,
              driver_id: driver,
              command_id: id,
              payload: JSON.stringify(payload),
              drawer_id: drawer,
              journal_id: journalId,
              recorded_at: clock.now(),
            })
            .execute();
        }),
      ).rejects.toThrow();
    }
  });
  it.each([
    [200, 'ISSUE_BANK', 'Cash fact must match journal postings'],
    [100, 'HAND_IN', 'Cash fact contradicts its command'],
  ] as const)(
    'requires exact command type and journal amount (%s/%s)',
    async (amountCents, requestType, message) => {
      await expect(
        db.transaction().execute(async (trx) => {
          const id = systemIdGen.next();
          const journal = await new LedgerStore(db, clock, systemIdGen).postInTransaction(
            trx,
            location,
            {
              sourceType: 'BANK_ISSUED',
              sourceId: id,
              reason: 'Synthetic mismatch',
              postings: [
                { account: { kind: 'DRIVER_CASH', shiftId }, deltaCents: 100 },
                { account: { kind: 'DRAWER_CASH', drawerId }, deltaCents: -100 },
              ],
            },
            { actor, key: id },
          );
          await trx
            .insertInto('money_commands')
            .values({
              id,
              location_id: location,
              shift_id: shiftId,
              command_key: id,
              command_hash: '0'.repeat(64),
              type: 'ISSUE_BANK',
              request: JSON.stringify({
                type: requestType,
                amountCents,
                drawerId,
                shiftId,
                expectedVersion: 4,
              }),
              result: '{}',
              actor_id: manager,
              device_id: actor.deviceId,
              recorded_at: clock.now(),
            })
            .execute();
          await trx
            .insertInto('driver_cash_movements')
            .values({
              id: systemIdGen.next(),
              location_id: location,
              shift_id: shiftId,
              driver_id: driver,
              command_id: id,
              payload: JSON.stringify({ type: 'BANK_ISSUED', amountCents, drawerId }),
              drawer_id: drawerId,
              journal_id: journal.transactionId,
              recorded_at: clock.now(),
            })
            .execute();
        }),
      ).rejects.toThrow(message);
    },
  );
  it('accepts schema-valid uppercase UUIDs as the same shift identity', async () => {
    await run(
      {
        type: 'DECLARE_CASH_TIPS',
        shiftId: shiftId.toUpperCase(),
        expectedVersion: 4,
        amountCents: 1,
      },
      'uppercase',
      false,
      driver,
    );
    expect(await cash.get(location, shiftId)).toMatchObject({
      version: 5,
      projection: { declaredCashTipsCents: 501 },
    });
  });
  it('settles reviewed discrepancies once, retains the signed summary and permits ordinary shift closure', async () => {
    const command = {
      type: 'SETTLE' as const,
      shiftId,
      expectedVersion: 5,
      expectedBalanceCents: 500,
      receiptsReceived: true as const,
      allCashReceived: true as const,
      varianceReason: 'Manager accepted counted shortage',
    };
    await expect(run(command, 'driver-settle', false, driver)).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    await expect(run({ ...command, expectedBalanceCents: 499 })).rejects.toMatchObject({
      kind: 'CONFLICT',
    });
    const before = await cash.get(location, shiftId),
      balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    const original = OutboxQueue.enqueue.bind(OutboxQueue),
      spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
        if (input.eventType === 'cash.changed') throw new Error('Settlement save failed');
        return original(trx, input);
      });
    try {
      await expect(run(command, 'settlement-failure')).rejects.toThrow('Settlement save failed');
    } finally {
      spy.mockRestore();
    }
    expect(await cash.get(location, shiftId)).toEqual(before);
    expect(await new LedgerStore(db, clock, systemIdGen).balances(location)).toEqual(balances);
    const [a, b] = await Promise.all([run(command, 'settle'), run(command, 'settle')]);
    expect(a).toEqual(b);
    expect(await cash.get(location, shiftId)).toMatchObject({
      version: 6,
      status: 'SETTLED',
      projection: { cashBalanceCents: 0, declaredCashTipsCents: 501 },
      settlement: {
        bankIssuedCents: 2000,
        cashCapturedCents: 0,
        cashHandedInCents: 1500,
        varianceCents: -500,
        varianceReason: command.varianceReason,
      },
    });
    expect((await cash.drawers(location)).find((d) => d.id === drawerId)?.balanceCents).toBe(9500);
    await expect(
      run(
        { type: 'DECLARE_CASH_TIPS', shiftId, expectedVersion: 6, amountCents: 1 },
        'late-tip',
        false,
        driver,
      ),
    ).rejects.toMatchObject({ kind: 'SETTLED' });
    await shifts.execute(
      location,
      { type: 'CLOSE', shiftId, expectedVersion: 1 },
      { actor, key: 'settled-close', canManage: true },
    );
    expect(await run(command, 'settle')).toEqual(a);
    await expect(
      db.deleteFrom('driver_settlements').where('shift_id', '=', shiftId).execute(),
    ).rejects.toThrow();
  });
  it('settles a zero-activity shift without inventing a zero-valued journal', async () => {
    const id = await openShift(coworker);
    const saved = await run({
      type: 'SETTLE',
      shiftId: id,
      expectedVersion: 0,
      expectedBalanceCents: 0,
      receiptsReceived: true,
      allCashReceived: true,
    });
    expect(await cash.get(location, id)).toMatchObject({
      status: 'SETTLED',
      settlement: { varianceCents: 0, bankIssuedCents: 0 },
    });
    expect(
      await db
        .selectFrom('journal_transactions')
        .select('id')
        .where('source_id', '=', saved.commandId)
        .execute(),
    ).toEqual([]);
  });
  it('cannot add new facts after immutable settlement or silently reopen the cash state', async () => {
    await expect(
      db.transaction().execute(async (trx) => {
        const id = systemIdGen.next();
        await trx
          .insertInto('money_commands')
          .values({
            id,
            location_id: location,
            shift_id: shiftId,
            command_key: id,
            command_hash: '0'.repeat(64),
            type: 'DECLARE_CASH_TIPS',
            request: JSON.stringify({
              type: 'DECLARE_CASH_TIPS',
              shiftId,
              expectedVersion: 6,
              amountCents: 1,
            }),
            result: '{}',
            actor_id: manager,
            device_id: actor.deviceId,
            recorded_at: clock.now(),
          })
          .execute();
        await trx
          .insertInto('driver_cash_movements')
          .values({
            id: systemIdGen.next(),
            location_id: location,
            shift_id: shiftId,
            driver_id: driver,
            command_id: id,
            payload: JSON.stringify({ type: 'CASH_TIPS_DECLARED', amountCents: 1 }),
            drawer_id: null,
            journal_id: null,
            recorded_at: clock.now(),
          })
          .execute();
      }),
    ).rejects.toThrow('Settled cash history cannot receive new movements');
  });
  it('records an accepted overage with the opposite variance sign and retains the physical drawer cash', async () => {
    const id = await openShift(driver);
    const before = (await cash.drawers(location)).find((d) => d.id === drawerId)!.balanceCents;
    await run({
      type: 'ISSUE_BANK',
      shiftId: id,
      expectedVersion: 0,
      drawerId,
      amountCents: 100,
      reason: 'Actual bank',
    });
    await run({
      type: 'HAND_IN',
      shiftId: id,
      expectedVersion: 1,
      drawerId,
      amountCents: 150,
      reason: 'Actual counted cash',
    });
    await run({
      type: 'SETTLE',
      shiftId: id,
      expectedVersion: 2,
      expectedBalanceCents: -50,
      receiptsReceived: true,
      allCashReceived: true,
      varianceReason: 'Manager accepted fifty-cent overage',
    });
    expect(await cash.get(location, id)).toMatchObject({
      status: 'SETTLED',
      projection: { cashBalanceCents: 0 },
      settlement: { bankIssuedCents: 100, cashHandedInCents: 150, varianceCents: 50 },
    });
    expect((await cash.drawers(location)).find((d) => d.id === drawerId)?.balanceCents).toBe(
      before + 50,
    );
  });
  it('cannot silently reopen an already-settled cash state', async () => {
    await expect(
      db
        .updateTable('driver_cash_states')
        .set({ settled_at: null })
        .where('shift_id', '=', shiftId)
        .execute(),
    ).rejects.toThrow('Settled cash state is immutable');
  });
  it('cannot attach a later cash fact to a previously committed zero-tip declaration', async () => {
    const receipt = await db
      .selectFrom('money_commands')
      .select('id')
      .where('command_key', '=', 'zero-tips')
      .executeTakeFirstOrThrow();
    await expect(
      db
        .insertInto('driver_cash_movements')
        .values({
          id: systemIdGen.next(),
          location_id: location,
          shift_id: shiftId,
          driver_id: driver,
          command_id: receipt.id,
          payload: JSON.stringify({ type: 'CASH_TIPS_DECLARED', amountCents: 500 }),
          drawer_id: null,
          journal_id: null,
          recorded_at: clock.now(),
        })
        .execute(),
    ).rejects.toThrow();
  });
});
