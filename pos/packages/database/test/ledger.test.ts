import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import type { LedgerPost } from '@cassidys/contracts';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { LedgerStore } from '../src/accounting/ledger';
import { OutboxQueue } from '../src/outbox/queue';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('shared immutable money ledger', () => {
  let db: Db, url: string, ledger: LedgerStore;
  const clock = fakeClock('2026-11-08T20:00:00Z'),
    location = systemIdGen.next(),
    otherLocation = systemIdGen.next(),
    drawerId = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const opening = (amount = 20000): LedgerPost => ({
    sourceType: 'DRAWER_OPEN',
    sourceId: systemIdGen.next(),
    reason: 'Synthetic opening',
    postings: [
      { account: { kind: 'DRAWER_CASH', drawerId }, deltaCents: amount },
      { account: { kind: 'OPENING_EQUITY' }, deltaCents: -amount },
    ],
  });
  const post = (input: LedgerPost, key = systemIdGen.next()) =>
    ledger.post(location, input, { actor, key });
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_ledger');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [location, otherLocation])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id,
          name: 'Synthetic ledger',
          timezone: 'America/Los_Angeles',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    await db
      .insertInto('cash_drawers')
      .values({ id: drawerId, location_id: location, name: 'Synthetic register', active: true })
      .execute();
    ledger = new LedgerStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('posts balanced cents once across races and restart with a durable original receipt', async () => {
    const input = opening(),
      key = systemIdGen.next();
    const [first, duplicate] = await Promise.all([post(input, key), post(input, key)]);
    expect(duplicate).toEqual(first);
    expect(
      await ledger.post(location, input, {
        key,
        actor: { deviceId: actor.deviceId, employeeId: actor.employeeId },
      }),
    ).toEqual(first);
    expect(await ledger.balances(location)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'DRAWER_CASH', drawerId, balanceCents: 20000 }),
        expect.objectContaining({ kind: 'OPENING_EQUITY', balanceCents: -20000 }),
      ]),
    );
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new LedgerStore(restarted, clock, systemIdGen).post(location, input, { actor, key }),
      ).toEqual(first);
    } finally {
      await restarted.destroy();
    }
    await expect(post({ ...input, reason: 'Changed' }, key)).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
    await expect(post(input)).rejects.toMatchObject({ kind: 'SOURCE_USED' });
    expect(
      await db
        .selectFrom('journal_transactions')
        .selectAll()
        .where('command_key', '=', key)
        .execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('outbox_events')
        .select('id')
        .where('event_type', '=', 'ledger.posted')
        .execute(),
    ).toHaveLength(1);
  });
  it('rolls back accounts, journal and outbox together on a late enqueue failure', async () => {
    const input: LedgerPost = {
      ...opening(),
      postings: [
        { account: { kind: 'PROCESSOR_CLEARING' }, deltaCents: 300 },
        { account: { kind: 'CASH_VARIANCE' }, deltaCents: -300 },
      ],
    };
    const before = await ledger.balances(location);
    const spy = vi
      .spyOn(OutboxQueue, 'enqueue')
      .mockRejectedValueOnce(new Error('Outbox unavailable'));
    try {
      await expect(post(input)).rejects.toThrow('Outbox unavailable');
    } finally {
      spy.mockRestore();
    }
    expect(await ledger.balances(location)).toEqual(before);
    expect(
      await db
        .selectFrom('journal_transactions')
        .select('id')
        .where('source_id', '=', input.sourceId)
        .execute(),
    ).toEqual([]);
    await post(input);
  });
  it('rejects foreign drawer/shift references and unknown locations without creating accounts', async () => {
    await expect(
      ledger.post(otherLocation, opening(), { actor, key: systemIdGen.next() }),
    ).rejects.toMatchObject({ kind: 'ACCOUNT_NOT_FOUND' });
    await expect(
      post({
        ...opening(),
        postings: [
          { account: { kind: 'DRIVER_CASH', shiftId: systemIdGen.next() }, deltaCents: 100 },
          { account: { kind: 'OPENING_EQUITY' }, deltaCents: -100 },
        ],
      }),
    ).rejects.toMatchObject({ kind: 'ACCOUNT_NOT_FOUND' });
    await expect(
      ledger.post(systemIdGen.next(), opening(), { actor, key: systemIdGen.next() }),
    ).rejects.toMatchObject({ kind: 'NOT_FOUND' });
    expect(await ledger.balances(otherLocation)).toEqual([]);
  });
  it('cannot append new balanced postings to an already committed journal', async () => {
    const txn = await db
      .selectFrom('journal_transactions')
      .select('id')
      .where('location_id', '=', location)
      .where('reason', '=', 'Synthetic opening')
      .orderBy('id')
      .executeTakeFirstOrThrow();
    const unused = await db
      .selectFrom('money_accounts as a')
      .select('a.id')
      .where('a.location_id', '=', location)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('journal_postings as p')
              .select('p.account_id')
              .whereRef('p.account_id', '=', 'a.id')
              .where('p.transaction_id', '=', txn.id),
          ),
        ),
      )
      .orderBy('a.id')
      .limit(2)
      .execute();
    expect(unused).toHaveLength(2);
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .insertInto('journal_postings')
          .values(
            unused.map((a, index) => ({
              location_id: location,
              transaction_id: txn.id,
              position: index + 3,
              account_id: a.id,
              delta_cents: index === 0 ? 100 : -100,
            })),
          )
          .execute();
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect(
      await db
        .selectFrom('journal_postings')
        .select('position')
        .where('transaction_id', '=', txn.id)
        .execute(),
    ).toHaveLength(2);
  });
  it('uses exact database sums and rejects running-balance overflow', async () => {
    const current =
      (await ledger.balances(location)).find((a) => a.drawerId === drawerId)?.balanceCents ?? 0;
    await post(opening(Number.MAX_SAFE_INTEGER - current));
    await expect(post(opening(1))).rejects.toMatchObject({ kind: 'BALANCE_OVERFLOW' });
    expect(
      (await ledger.balances(location)).find((a) => a.drawerId === drawerId)?.balanceCents,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('backs location isolation with database references and dates postings by the shop business day', async () => {
    await expect(
      db
        .insertInto('money_accounts')
        .values({
          id: systemIdGen.next(),
          location_id: otherLocation,
          kind: 'DRAWER_CASH',
          drawer_id: drawerId,
          shift_id: null,
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
    const otherDrawer = systemIdGen.next();
    await db
      .insertInto('cash_drawers')
      .values({ id: otherDrawer, location_id: otherLocation, name: 'Other register', active: true })
      .execute();
    const lateClock = fakeClock('2026-11-09T10:30:00Z'); // 02:30 shop time, before 04:00 cutoff.
    const input: LedgerPost = {
      ...opening(100),
      postings: [
        { account: { kind: 'DRAWER_CASH', drawerId: otherDrawer }, deltaCents: 100 },
        { account: { kind: 'OPENING_EQUITY' }, deltaCents: -100 },
      ],
    };
    const saved = await new LedgerStore(db, lateClock, systemIdGen).post(otherLocation, input, {
      actor,
      key: systemIdGen.next(),
    });
    expect(
      await db
        .selectFrom('journal_transactions')
        .select('business_date')
        .where('id', '=', saved.transactionId)
        .executeTakeFirst(),
    ).toEqual({ business_date: '2026-11-08' });
  });
  it('serializes two different command keys for one business source', async () => {
    const input: LedgerPost = {
      ...opening(),
      postings: [
        { account: { kind: 'PROCESSOR_CLEARING' }, deltaCents: 100 },
        { account: { kind: 'CASH_VARIANCE' }, deltaCents: -100 },
      ],
    };
    const outcomes = await Promise.allSettled([post(input), post(input)]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { kind: 'SOURCE_USED' },
    });
  });
  it('rejects an old repeatable-read snapshot before it can overrun safe account cents', async () => {
    const balance = (await ledger.balances(otherLocation)).find((a) => a.kind === 'DRAWER_CASH');
    if (!balance?.drawerId) throw new Error('Missing other drawer');
    const topUp = (amount: number): LedgerPost => ({
      ...opening(amount),
      postings: [
        { account: { kind: 'DRAWER_CASH', drawerId: balance.drawerId! }, deltaCents: amount },
        { account: { kind: 'OPENING_EQUITY' }, deltaCents: -amount },
      ],
    });
    await ledger.post(otherLocation, topUp(Number.MAX_SAFE_INTEGER - 1 - balance.balanceCents), {
      actor,
      key: systemIdGen.next(),
    });
    await expect(
      db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await trx.selectFrom('locations').select('id').where('id', '=', otherLocation).execute();
          await ledger.post(otherLocation, topUp(1), { actor, key: systemIdGen.next() });
          return ledger.postInTransaction(trx, otherLocation, topUp(1), {
            actor,
            key: systemIdGen.next(),
          });
        }),
    ).rejects.toMatchObject({ kind: 'ISOLATION_REQUIRED' });
    expect(
      (await ledger.balances(otherLocation)).find((a) => a.kind === 'DRAWER_CASH')?.balanceCents,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('enforces immutable accounts and journals and balances direct SQL writes at commit', async () => {
    const txn = await db
      .selectFrom('journal_transactions')
      .selectAll()
      .where('location_id', '=', location)
      .executeTakeFirstOrThrow();
    const account = await db
      .selectFrom('money_accounts')
      .selectAll()
      .where('location_id', '=', location)
      .executeTakeFirstOrThrow();
    await expect(
      db
        .updateTable('money_accounts')
        .set({ kind: 'CASH_VARIANCE' })
        .where('id', '=', account.id)
        .execute(),
    ).rejects.toThrow(/immutable|append.only/i);
    await expect(
      db.deleteFrom('journal_transactions').where('id', '=', txn.id).execute(),
    ).rejects.toThrow(/immutable|append.only/i);
    await expect(
      db
        .updateTable('journal_postings')
        .set({ delta_cents: 1 })
        .where('transaction_id', '=', txn.id)
        .execute(),
    ).rejects.toThrow(/immutable|append.only/i);
    const raw = async (
      amounts: number[],
      isolation: 'read committed' | 'repeatable read' = 'read committed',
    ) =>
      db
        .transaction()
        .setIsolationLevel(isolation)
        .execute(async (trx) => {
          const id = systemIdGen.next();
          await trx
            .insertInto('journal_transactions')
            .values({
              id,
              location_id: location,
              command_key: id,
              command_hash: 'a'.repeat(64),
              source_type: 'DRAWER_OPEN',
              source_id: id,
              reason: 'Direct constraint test',
              business_date: '2026-11-08',
              recorded_at: clock.now(),
              actor_id: actor.employeeId,
              device_id: actor.deviceId,
            })
            .execute();
          const accounts = await trx
            .selectFrom('money_accounts')
            .select('id')
            .where('location_id', '=', location)
            .orderBy('id')
            .limit(2)
            .execute();
          for (let i = 0; i < amounts.length; i++)
            await trx
              .insertInto('journal_postings')
              .values({
                transaction_id: id,
                location_id: location,
                position: i + 1,
                account_id: accounts[i]!.id,
                delta_cents: amounts[i]!,
              })
              .execute();
        });
    await expect(raw([])).rejects.toMatchObject({ code: '23514' });
    await expect(raw([100])).rejects.toMatchObject({ code: '23514' });
    await expect(raw([100, -99])).rejects.toMatchObject({ code: '23514' });
    await expect(raw([1, -1], 'repeatable read')).rejects.toThrow(
      'Money writes require read committed isolation',
    );
    expect(
      (
        await sql<{
          total: string;
        }>`select sum(delta_cents)::text as total from journal_postings where location_id=${location}`.execute(
          db,
        )
      ).rows[0]?.total,
    ).toBe('0');
  });
});
