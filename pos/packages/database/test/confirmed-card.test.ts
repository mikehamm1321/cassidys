import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { DispatchCommand, OrderSnapshot } from '@cassidys/contracts';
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
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchStore } from '../src/delivery/dispatch';
import { CashStore } from '../src/accounting/cash';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { VerifiedCardInboxStore } from '../src/accounting/card-inbox';
import { LedgerStore } from '../src/accounting/ledger';
import { OutboxQueue } from '../src/outbox/queue';
import { clockInDriver, readyDriver } from './helpers/ready-driver';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('internal confirmed card facts and successful delivery tips', () => {
  let db: Db,
    url: string,
    menuId: string,
    cards: ConfirmedCardStore,
    orders: OrderStore,
    shifts: DriverShiftStore,
    dispatch: DispatchStore,
    cash: CashStore;
  const location = systemIdGen.next(),
    actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() },
    clock = fakeClock('2026-11-08T20:00:00Z');
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_confirmed_card');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    cards = new ConfirmedCardStore(db, clock, systemIdGen);
    orders = new OrderStore(db, clock, systemIdGen);
    shifts = new DriverShiftStore(db, clock, systemIdGen);
    dispatch = new DispatchStore(db, clock, systemIdGen);
    cash = new CashStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  const run = (command: DispatchCommand, key: string = systemIdGen.next()) =>
    dispatch.execute(location, command, { actor, key, canManage: true });
  /** `ownBank`: the test issues the bank itself (it must, before the driver leaves). */
  async function driver(ownBank = false) {
    const id = systemIdGen.next(),
      shiftId = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id,
        location_id: location,
        display_name: 'Synthetic driver',
        role_id: 'DRIVER',
        active: true,
        pin_hash: 'test',
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await shifts.execute(
      location,
      { type: 'OPEN', shiftId, employeeId: id, bankCents: 2000 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    // Q-82: a driver leaves only clocked in and with a bank ($0: no cash moves).
    if (ownBank) await clockInDriver(db, { locationId: location, employeeId: id, clock });
    else await readyDriver(db, { locationId: location, shiftId, employeeId: id, clock });
    return { id, shiftId };
  }
  async function fixture(totalCents = 10000, type: 'DELIVERY' | 'PICKUP' | 'DINE_IN' = 'DELIVERY') {
    const orderId = systemIdGen.next();
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-08',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: clock.now().toISOString(),
      submittedAt: clock.now().toISOString(),
      createdBy: actor,
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: totalCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await orders.create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    const fact = {
      status: 'CAPTURED' as const,
      orderId,
      expectedRevision: 1,
      providerAccountId: 'synthetic-account',
      providerRef: systemIdGen.next(),
      amountCents: totalCents,
      tipCents: 3500,
      capturedAt: clock.now().toISOString(),
    };
    return { orderId, fact };
  }
  it('books counter card captures without a tip and refuses a counter tip until the policy exists (M6-T05)', async () => {
    for (const type of ['PICKUP', 'DINE_IN'] as const) {
      const f = await fixture(2189, type);
      // Q-10 is open: only the delivery driver-tip flow is defined.
      await expect(cards.record(location, f.fact, { actor })).rejects.toMatchObject({
        kind: 'ORDER_UNAVAILABLE',
      });
      await cards.record(location, { ...f.fact, tipCents: 0 }, { actor });
      expect(await orders.get(f.orderId)).toMatchObject({ paymentStatus: 'PAID' });
      const rows = await db
        .selectFrom('payments')
        .select(['amount_cents', 'tip_cents'])
        .where('order_id', '=', f.orderId)
        .execute();
      expect(rows).toEqual([{ amount_cents: 2189, tip_cents: 0 }]);
    }
  });
  it('isolates identical references across processor, environment, account and legacy namespaces', async () => {
    const ref = systemIdGen.next();
    const identities = [
      {},
      { providerScope: { provider: 'stripe', environment: 'TEST' as const } },
      { providerScope: { provider: 'alternate', environment: 'TEST' as const } },
      { providerScope: { provider: 'stripe', environment: 'LIVE' as const } },
      {
        providerScope: { provider: 'stripe', environment: 'TEST' as const },
        providerAccountId: 'another-account',
      },
    ];
    const paymentIds = [];
    for (const identity of identities) {
      const f = await fixture(1000);
      const fact = { ...f.fact, tipCents: 0, providerRef: ref, ...identity };
      const saved = await cards.record(location, fact, { actor });
      paymentIds.push(saved.paymentId);
      const reopenedDb = createDb({ connectionString: url });
      try {
        await expect(
          new ConfirmedCardStore(reopenedDb, clock, systemIdGen).record(location, fact, { actor }),
        ).resolves.toEqual(saved);
      } finally {
        await reopenedDb.destroy();
      }
      const row = await db
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', saved.paymentId)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        provider_name: identity.providerScope?.provider ?? null,
        provider_environment: identity.providerScope?.environment ?? null,
      });
      await expect(
        cards.record(location, { ...fact, tipCents: 1 }, { actor }),
      ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
      const other = await fixture(1000);
      await expect(
        cards.record(location, { ...fact, orderId: other.orderId }, { actor }),
      ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    }
    expect(new Set(paymentIds).size).toBe(5);
  });

  it('rolls back a capture and its caller marker together when the outer inbox transaction fails', async () => {
    const f = await fixture();
    const fact = {
      ...f.fact,
      tipCents: 0,
      providerScope: { provider: 'stripe', environment: 'TEST' as const },
    };
    const marker = systemIdGen.next();
    const before = await db
      .selectFrom('journal_transactions')
      .select('id')
      .where('location_id', '=', location)
      .execute();
    await expect(
      db.transaction().execute(async (trx) => {
        await cards.recordInTransaction(trx, location, fact, { actor });
        await OutboxQueue.enqueue(trx, {
          id: marker,
          locationId: location,
          topic: `money.${location}`,
          eventType: 'test.inbox-applied',
          payload: { orderId: f.orderId },
        });
        throw new Error('outer inbox failure');
      }),
    ).rejects.toThrow('outer inbox failure');
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('money_commands')
        .select('id')
        .where(sql<string>`request->>'orderId'`, '=', f.orderId)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('order_revisions')
        .select('revision')
        .where('order_id', '=', f.orderId)
        .execute(),
    ).toEqual([{ revision: 1 }]);
    expect(
      await db.selectFrom('outbox_events').select('id').where('id', '=', marker).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('outbox_events')
        .select('id')
        .where('event_type', '=', 'card.capture-recorded')
        .where(sql<string>`payload->>'orderId'`, '=', f.orderId)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('journal_transactions')
        .select('id')
        .where('location_id', '=', location)
        .execute(),
    ).toEqual(before);
    await expect(cards.record(location, fact, { actor })).resolves.toMatchObject({
      orderRevision: 2,
    });
  });

  it('commits an outer marker with a capture and replays without duplicating accounting', async () => {
    const f = await fixture();
    const fact = {
      ...f.fact,
      tipCents: 0,
      providerScope: { provider: 'stripe', environment: 'TEST' as const },
    };
    const marker = systemIdGen.next();
    const result = await db.transaction().execute(async (trx) => {
      const saved = await cards.recordInTransaction(trx, location, fact, { actor });
      expect(await cards.recordInTransaction(trx, location, fact, { actor })).toEqual(saved);
      await OutboxQueue.enqueue(trx, {
        id: marker,
        locationId: location,
        topic: `money.${location}`,
        eventType: 'test.inbox-applied',
        payload: { paymentId: saved.paymentId },
      });
      return saved;
    });
    expect(await cards.record(location, fact, { actor })).toEqual(result);
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([{ id: result.paymentId }]);
    expect(
      (
        await db
          .selectFrom('outbox_events')
          .select('payload')
          .where('id', '=', marker)
          .executeTakeFirstOrThrow()
      ).payload,
    ).toEqual({ paymentId: result.paymentId });
    expect(
      await db
        .selectFrom('order_revisions')
        .select('revision')
        .where('order_id', '=', f.orderId)
        .orderBy('revision')
        .execute(),
    ).toEqual([{ revision: 1 }, { revision: 2 }]);
  });

  it('durably saves verified captures before accounting and deduplicates both observations and captures', async () => {
    const f = await fixture();
    const capture = {
      ...f.fact,
      tipCents: 0,
      providerScope: { provider: 'stripe', environment: 'TEST' as const },
    };
    const input = { source: 'WEBHOOK' as const, eventRef: systemIdGen.next(), capture, actor };
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    const [first, same] = await Promise.all([
      inbox.observe(location, input),
      inbox.observe(location, input),
    ]);
    expect(first).toEqual(same);
    expect(first.state).toBe('PENDING');
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
    const reopened = createDb({ connectionString: url });
    try {
      const worker = new VerifiedCardInboxStore(reopened, clock, systemIdGen);
      expect(await worker.pending(location)).toContain(first.id);
      const [a, b] = await Promise.all([
        worker.apply(location, first.id),
        inbox.apply(location, first.id),
      ]);
      expect(a).toEqual(b);
      expect(a.state).toBe('APPLIED');
      const polled = await inbox.observe(location, {
        ...input,
        source: 'POLL',
        eventRef: systemIdGen.next(),
      });
      expect((await inbox.apply(location, polled.id)).result).toEqual(a.result);
      expect(await inbox.pending(location)).not.toContain(first.id);
      expect(
        await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
      ).toHaveLength(1);
      await expect(
        inbox.observe(location, { ...input, capture: { ...capture, amountCents: 1 } }),
      ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    } finally {
      await reopened.destroy();
    }
  });

  // Risk R-14 (playbook PM-02, OF-06): the same capture reported three times (two webhooks
  // and a poll) and applied newest first still makes one payment, and every copy gets the
  // same answer.
  it('makes one payment from three reports of one capture applied in reverse order', async () => {
    const f = await fixture();
    const capture = {
      ...f.fact,
      tipCents: 0,
      providerScope: { provider: 'stripe', environment: 'TEST' as const },
    };
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    const reports = [];
    for (const source of ['WEBHOOK', 'WEBHOOK', 'POLL'] as const)
      reports.push(
        await inbox.observe(location, { source, eventRef: systemIdGen.next(), capture, actor }),
      );
    const applied = [];
    for (const r of [...reports].reverse()) applied.push(await inbox.apply(location, r.id));
    expect(applied.every((a) => a.state === 'APPLIED')).toBe(true);
    expect(new Set(applied.map((a) => JSON.stringify(a.result))).size).toBe(1);
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
  });

  it('retains a stale verified capture as a reconciliation exception rather than losing it', async () => {
    const f = await fixture();
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    const input = {
      source: 'POLL' as const,
      eventRef: systemIdGen.next(),
      actor,
      capture: {
        ...f.fact,
        tipCents: 0,
        expectedRevision: 2,
        providerScope: { provider: 'stripe', environment: 'TEST' as const },
      },
    };
    const saved = await inbox.observe(location, input);
    expect(await inbox.apply(location, saved.id)).toMatchObject({
      state: 'EXCEPTION',
      failureCode: 'CONFLICT',
      result: null,
    });
    expect(await inbox.observe(location, input)).toMatchObject({
      id: saved.id,
      state: 'EXCEPTION',
    });
    expect(
      (
        await db
          .selectFrom('verified_card_inbox')
          .select('observation')
          .where('id', '=', saved.id)
          .executeTakeFirstOrThrow()
      ).observation,
    ).toEqual(input);
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
  });

  it('keeps the saved observation pending after infrastructure failure and recovers once', async () => {
    const f = await fixture();
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    const saved = await inbox.observe(location, {
      source: 'POLL',
      eventRef: systemIdGen.next(),
      actor,
      capture: {
        ...f.fact,
        tipCents: 0,
        providerScope: { provider: 'stripe', environment: 'TEST' },
      },
    });
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockRejectedValueOnce(new Error('inbox outage'));
    try {
      await expect(inbox.apply(location, saved.id)).rejects.toThrow('inbox outage');
    } finally {
      spy.mockRestore();
    }
    expect(await inbox.get(location, saved.id)).toMatchObject({
      state: 'PENDING',
      result: null,
      failureCode: null,
    });
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
    expect(await inbox.apply(location, saved.id)).toMatchObject({ state: 'APPLIED' });
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
    await expect(
      sql`UPDATE verified_card_inbox SET observation='{}'::jsonb WHERE id=${saved.id}`.execute(db),
    ).rejects.toThrow(/immutable/i);
    await expect(
      sql`UPDATE verified_card_inbox SET state='PENDING',result=NULL,finished_at=NULL WHERE id=${saved.id}`.execute(
        db,
      ),
    ).rejects.toThrow(/terminal/i);
    await expect(
      sql`DELETE FROM verified_card_inbox WHERE id=${saved.id}`.execute(db),
    ).rejects.toThrow();
    expect(await inbox.get(systemIdGen.next(), saved.id)).toBeNull();
    await expect(inbox.apply(systemIdGen.next(), saved.id)).rejects.toMatchObject({
      kind: 'NOT_FOUND',
    });
  });

  it('requires explicit provider scope and rejects extra provider/card payload fields before saving', async () => {
    const f = await fixture();
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    for (const capture of [
      f.fact,
      { ...f.fact, providerScope: { provider: 'stripe', environment: 'TEST' }, rawProvider: {} },
    ]) {
      await expect(
        inbox.observe(location, { source: 'POLL', eventRef: systemIdGen.next(), actor, capture }),
      ).rejects.toThrow();
    }
  });

  it('separates equal inbox event references by provider identity and rejects forged applied markers', async () => {
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    const eventRef = systemIdGen.next();
    const rows = [];
    for (const provider of ['stripe', 'alternate']) {
      const f = await fixture();
      rows.push(
        await inbox.observe(location, {
          source: 'WEBHOOK',
          eventRef,
          actor,
          capture: { ...f.fact, tipCents: 0, providerScope: { provider, environment: 'TEST' } },
        }),
      );
    }
    expect(rows[0]!.id).not.toBe(rows[1]!.id);
    const real = await inbox.apply(location, rows[0]!.id);
    await expect(
      sql`UPDATE verified_card_inbox SET state='APPLIED',result=${JSON.stringify(real.result)}::jsonb,finished_at=now()
      WHERE id=${rows[1]!.id}`.execute(db),
    ).rejects.toThrow('Verified card application must match its captured payment');
    expect(await inbox.get(location, rows[1]!.id)).toMatchObject({
      state: 'PENDING',
      result: null,
    });
    await inbox.apply(location, rows[1]!.id);
    for (const invalid of [0, -1, 1.5, 101, NaN])
      await expect(inbox.pending(location, invalid)).rejects.toThrow('Invalid inbox batch limit');
  });

  it('preserves the original legacy command key, fact hash and receipt shape', async () => {
    const f = await fixture();
    f.fact.tipCents = 0;
    const saved = await cards.record(location, f.fact, { actor });
    const receipt = await db
      .selectFrom('money_commands')
      .selectAll()
      .where('id', '=', saved.commandId)
      .executeTakeFirstOrThrow();
    const digest = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    expect(receipt.command_key).toBe(
      `card:${digest([f.fact.providerAccountId, f.fact.providerRef])}`,
    );
    expect(receipt.command_hash).toBe(digest(f.fact));
    expect(receipt.request).toEqual({ type: 'RECORD_CARD_CAPTURE', ...f.fact });
    expect(await cards.record(location, f.fact, { actor })).toEqual(saved);
  });

  it('rolls back a scoped capture completely on notification failure and can retry its original source', async () => {
    const f = await fixture();
    const fact = {
      ...f.fact,
      tipCents: 0,
      providerScope: { provider: 'stripe', environment: 'TEST' as const },
    };
    const spy = vi
      .spyOn(OutboxQueue, 'enqueue')
      .mockRejectedValueOnce(new Error('scoped rollback'));
    try {
      await expect(cards.record(location, fact, { actor })).rejects.toThrow('scoped rollback');
    } finally {
      spy.mockRestore();
    }
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('money_commands')
        .select('id')
        .where(sql<string>`request->>'orderId'`, '=', f.orderId)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('orders')
        .select('revision')
        .where('id', '=', f.orderId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revision: 1 });
    await expect(cards.record(location, fact, { actor })).resolves.toMatchObject({
      orderRevision: 2,
    });
  });

  it('rejects a payment whose provider scope differs from its immutable receipt', async () => {
    const f = await fixture();
    const fact = {
      ...f.fact,
      tipCents: 0,
      providerScope: { provider: 'stripe', environment: 'TEST' as const },
    };
    try {
      // Fault injection: corrupt identity before insert, without changing the receipt.
      await sql`CREATE FUNCTION test_scope_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.provider_name := 'other'; RETURN NEW; END $$;
        CREATE TRIGGER test_scope_rewrite BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION test_scope_rewrite();`.execute(
        db,
      );
      await expect(cards.record(location, fact, { actor })).rejects.toThrow(/provider scope/i);
    } finally {
      await sql`DROP TRIGGER IF EXISTS test_scope_rewrite ON payments; DROP FUNCTION IF EXISTS test_scope_rewrite();`.execute(
        db,
      );
    }
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
  });

  it('pays full captured tips separately, allocates partial retries once and settles the owner example to the cent', async () => {
    const card = await fixture(),
      sale = await fixture(18000),
      d = await driver(true),
      runId = systemIdGen.next(),
      drawerId = systemIdGen.next(),
      emptyDrawer = systemIdGen.next();
    const context = (key: string = systemIdGen.next()) => ({ actor, key, canManage: true });
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: 'Payout drawer', openingCents: 10000 },
      context(),
    );
    await cash.execute(
      location,
      {
        type: 'CREATE_DRAWER',
        drawerId: emptyDrawer,
        name: 'Empty payout drawer',
        openingCents: 0,
      },
      context(),
    );
    await cash.execute(
      location,
      {
        type: 'ISSUE_BANK',
        shiftId: d.shiftId,
        expectedVersion: 0,
        drawerId,
        amountCents: 2000,
        reason: 'Actual starting bank',
      },
      context(),
    );
    await cards.record(location, card.fact, { actor });
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [
        { orderId: card.orderId, expectedRevision: 2 },
        { orderId: sale.orderId, expectedRevision: 1 },
      ],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: card.orderId,
      expectedRevision: 3,
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 2,
      orderId: sale.orderId,
      expectedRevision: 2,
    });
    await run({ type: 'RETURN', runId, expectedVersion: 3 });
    const beforeCollection = await cash.view(location, d.shiftId, d.id);
    expect(beforeCollection).toMatchObject({ activeRun: false, cash: { version: 2 } });
    expect(beforeCollection!.orders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderId: sale.orderId,
          revision: 3,
          totalCents: 18000,
          capturedCents: 0,
          dueCents: 18000,
          collectible: true,
        }),
        expect.objectContaining({
          orderId: card.orderId,
          totalCents: 10000,
          capturedCents: 10000,
          dueCents: 0,
          collectible: false,
        }),
      ]),
    );
    expect(await cash.view(location, d.shiftId, systemIdGen.next())).toBeUndefined();
    await cash.execute(
      location,
      {
        type: 'CAPTURE_CASH',
        shiftId: d.shiftId,
        expectedVersion: 2,
        orderId: sale.orderId,
        expectedRevision: 3,
        amountCents: 18000,
        tenderedCents: 20000,
      },
      context(),
    );
    expect(
      (await cash.view(location, null, d.id))!.orders.find((o) => o.orderId === sale.orderId),
    ).toMatchObject({ revision: 4, capturedCents: 18000, dueCents: 0, collectible: false });
    await cash.execute(
      location,
      { type: 'DECLARE_CASH_TIPS', shiftId: d.shiftId, expectedVersion: 3, amountCents: 1200 },
      { ...context(), actor: { ...actor, employeeId: d.id }, canManage: false },
    );
    await cash.execute(
      location,
      {
        type: 'HAND_IN',
        shiftId: d.shiftId,
        expectedVersion: 4,
        drawerId,
        amountCents: 19500,
        reason: 'Counted cash received',
      },
      context(),
    );
    const tipEntryId = (await cash.get(location, d.shiftId))!.projection.unpaidCardTips[0]!
      .tipEntryId;
    const payout = {
      type: 'PAY_CARD_TIPS' as const,
      shiftId: d.shiftId,
      expectedVersion: 5,
      drawerId,
      allocations: [{ tipEntryId: tipEntryId.toUpperCase(), amountCents: 1000 }],
    };
    await expect(
      cash.execute(location, payout, { ...context('pay-tip'), canManage: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    const [first, retry] = await Promise.all([
      cash.execute(location, payout, context('pay-tip')),
      cash.execute(location, payout, context('pay-tip')),
    ]);
    expect(first).toEqual(retry);
    await expect(
      cash.execute(location, payout, { ...context('pay-tip'), canManage: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 6,
      projection: { cashBalanceCents: 500, cardTipsOwedCents: 2500, declaredCashTipsCents: 1200 },
    });
    await expect(
      cash.execute(
        location,
        { ...payout, allocations: [{ tipEntryId, amountCents: 1001 }] },
        context('pay-tip'),
      ),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    await expect(
      cash.execute(
        location,
        { ...payout, expectedVersion: 6, allocations: [{ tipEntryId, amountCents: 2501 }] },
        context(),
      ),
    ).rejects.toMatchObject({ kind: 'TIP_ALLOCATION_INVALID' });
    await expect(
      cash.execute(location, { ...payout, expectedVersion: 6, drawerId: emptyDrawer }, context()),
    ).rejects.toMatchObject({ kind: 'INSUFFICIENT_CASH' });
    await expect(
      cash.execute(
        location,
        {
          ...payout,
          expectedVersion: 6,
          allocations: [{ tipEntryId: systemIdGen.next(), amountCents: 1 }],
        },
        context(),
      ),
    ).rejects.toMatchObject({ kind: 'TIP_ALLOCATION_INVALID' });
    const finalPayout = {
      ...payout,
      expectedVersion: 6,
      allocations: [{ tipEntryId, amountCents: 2500 }],
    };
    const before = await cash.get(location, d.shiftId),
      balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    const original = OutboxQueue.enqueue.bind(OutboxQueue),
      spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
        if (input.eventType === 'cash.changed') throw new Error('Payout notification failed');
        return original(trx, input);
      });
    try {
      await expect(cash.execute(location, finalPayout, context('final-tip'))).rejects.toThrow(
        'Payout notification failed',
      );
    } finally {
      spy.mockRestore();
    }
    expect(await cash.get(location, d.shiftId)).toEqual(before);
    expect(await new LedgerStore(db, clock, systemIdGen).balances(location)).toEqual(balances);
    expect(
      await db
        .selectFrom('driver_tip_allocations')
        .selectAll()
        .where('shift_id', '=', d.shiftId)
        .execute(),
    ).toHaveLength(1);
    const final = await cash.execute(location, finalPayout, context('final-tip'));
    await cash.execute(
      location,
      {
        type: 'SETTLE',
        shiftId: d.shiftId.toUpperCase(),
        expectedVersion: 7,
        expectedBalanceCents: 500,
        receiptsReceived: true,
        allCashReceived: true,
        varianceReason: 'Manager accepted five-dollar counted shortage',
      },
      context(),
    );
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      status: 'SETTLED',
      version: 8,
      projection: { cashBalanceCents: 0, cardTipsOwedCents: 0, declaredCashTipsCents: 1200 },
      settlement: {
        bankIssuedCents: 2000,
        cashCapturedCents: 18000,
        cashHandedInCents: 19500,
        cardTipsEarnedCents: 3500,
        cardTipsPaidCents: 3500,
        declaredCashTipsCents: 1200,
        varianceCents: -500,
      },
    });
    expect((await cash.drawers(location)).find((d) => d.id === drawerId)?.balanceCents).toBe(24000);
    expect(await cash.execute(location, finalPayout, context('final-tip'))).toEqual(final);
    await expect(
      db.deleteFrom('driver_tip_allocations').where('shift_id', '=', d.shiftId).execute(),
    ).rejects.toThrow();
    expect(await orders.get(sale.orderId)).toMatchObject({
      paymentStatus: 'PAID',
      quote: { totalCents: 18000 },
    });
  });
  it('rejects a structurally balanced journal that overallocates a captured tip at the database boundary', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next(),
      drawerId = systemIdGen.next();
    await cards.record(location, f.fact, { actor });
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 2 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
    });
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: drawerId, openingCents: 10000 },
      { actor, key: drawerId, canManage: true },
    );
    const tipEntryId = (await cash.get(location, d.shiftId))!.projection.unpaidCardTips[0]!
      .tipEntryId;
    await expect(
      db.transaction().execute(async (trx) => {
        const commandId = systemIdGen.next(),
          allocations = [{ tipEntryId, amountCents: 3501 }];
        const journal = await new LedgerStore(db, clock, systemIdGen).postInTransaction(
          trx,
          location,
          {
            sourceType: 'CARD_TIP_PAID',
            sourceId: commandId,
            reason: 'Synthetic overallocated payout',
            postings: [
              { account: { kind: 'DRIVER_TIPS_PAYABLE', shiftId: d.shiftId }, deltaCents: 3501 },
              { account: { kind: 'DRAWER_CASH', drawerId }, deltaCents: -3501 },
            ],
          },
          { actor, key: commandId },
        );
        await trx
          .insertInto('money_commands')
          .values({
            id: commandId,
            location_id: location,
            shift_id: d.shiftId,
            command_key: commandId,
            command_hash: '0'.repeat(64),
            type: 'PAY_CARD_TIPS',
            request: JSON.stringify({
              type: 'PAY_CARD_TIPS',
              shiftId: d.shiftId,
              expectedVersion: 1,
              drawerId,
              allocations,
            }),
            result: '{}',
            actor_id: actor.employeeId,
            device_id: actor.deviceId,
            recorded_at: clock.now(),
          })
          .execute();
        await trx
          .insertInto('driver_cash_movements')
          .values({
            id: systemIdGen.next(),
            location_id: location,
            shift_id: d.shiftId,
            driver_id: d.id,
            command_id: commandId,
            journal_id: journal.transactionId,
            drawer_id: drawerId,
            payment_id: null,
            payload: JSON.stringify({ type: 'CARD_TIP_PAID', drawerId, allocations }),
            recorded_at: clock.now(),
          })
          .execute();
      }),
    ).rejects.toThrow('Payout must match its command and unpaid earned tips');
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 2,
      projection: { cardTipsOwedCents: 3500 },
    });
    expect((await cash.drawers(location)).find((d) => d.id === drawerId)?.balanceCents).toBe(10000);
  });
  it('holds tips before driver assignment, then attributes them once to successful delivery', async () => {
    const f = await fixture(),
      d = await driver();
    const [a, b] = await Promise.all([
      cards.record(location, f.fact, { actor }),
      cards.record(location, f.fact, { actor }),
    ]);
    expect(a).toEqual(b);
    expect(await orders.get(f.orderId)).toMatchObject({
      revision: 2,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'READY',
      quote: { totalCents: 10000 },
    });
    const balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    expect(balances.find((b) => b.kind === 'TIPS_HELD')?.balanceCents).toBe(-3500);
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      status: 'OPEN',
      projection: { cardTipsOwedCents: 0 },
    });
    const runId = systemIdGen.next();
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 2 }],
    });
    const deliver = {
      type: 'DELIVER' as const,
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
    };
    const saved = await run(deliver, 'deliver-tip');
    expect(await run(deliver, 'deliver-tip')).toEqual(saved);
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 2,
      projection: { cashBalanceCents: 0, cardTipsOwedCents: 3500 },
    });
    expect(
      (await new LedgerStore(db, clock, systemIdGen).balances(location)).find(
        (b) => b.kind === 'TIPS_HELD',
      )?.balanceCents,
    ).toBe(0);
    await run({ type: 'RETURN', runId, expectedVersion: 2 });
    await expect(
      cash.execute(
        location,
        {
          type: 'SETTLE',
          shiftId: d.shiftId,
          expectedVersion: 2,
          expectedBalanceCents: 0,
          receiptsReceived: true,
          allCashReceived: true,
        },
        { actor, key: 'tips-unpaid', canManage: true },
      ),
    ).rejects.toMatchObject({ kind: 'TIPS_OWED' });
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new ConfirmedCardStore(restarted, clock, systemIdGen).record(location, f.fact, {
          actor,
        }),
      ).toEqual(a);
    } finally {
      await restarted.destroy();
    }
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('driver_cash_movements')
        .select('id')
        .where('payment_id', '=', a.paymentId)
        .execute(),
    ).toHaveLength(1);
  });
  it('keeps a failed attempt from earning the successful replacement driver’s tip', async () => {
    const f = await fixture(),
      a = await driver(),
      b = await driver(),
      first = systemIdGen.next(),
      second = systemIdGen.next();
    await cards.record(location, f.fact, { actor });
    await run({
      type: 'DEPART',
      runId: first,
      shiftId: a.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 2 }],
    });
    await run({
      type: 'REPORT_FAILURE',
      runId: first,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
      reason: 'No answer',
    });
    expect(await cash.view(location, a.shiftId, a.id)).toMatchObject({
      activeRun: true,
      orders: [],
    });
    await run({
      type: 'RESOLVE_RETRY',
      runId: first,
      expectedVersion: 2,
      orderId: f.orderId,
      expectedRevision: 4,
      reason: 'Retry confirmed',
      foodReady: true,
    });
    await run({
      type: 'DEPART',
      runId: second,
      shiftId: b.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 5 }],
    });
    await run({
      type: 'DELIVER',
      runId: second,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 6,
    });
    expect(await cash.get(location, a.shiftId)).toMatchObject({
      version: 1,
      projection: { cardTipsOwedCents: 0 },
    });
    expect(await cash.get(location, b.shiftId)).toMatchObject({
      version: 2,
      projection: { cardTipsOwedCents: 3500 },
    });
    expect((await cash.view(location, a.shiftId, a.id))!.orders).toEqual([]);
    expect((await cash.view(location, b.shiftId, b.id))!.orders).toHaveLength(1);
  });
  it('attributes capture after delivery and rejects changed source facts, stale orders and overpayment', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next();
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 1 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 2,
    });
    await expect(cards.record(location, f.fact, { actor })).rejects.toMatchObject({
      kind: 'CONFLICT',
    });
    await expect(
      cards.record(location, { ...f.fact, expectedRevision: 3, amountCents: 10001 }, { actor }),
    ).rejects.toMatchObject({ kind: 'AMOUNT_EXCEEDS_DUE' });
    const fact = { ...f.fact, expectedRevision: 3 };
    await cards.record(location, fact, { actor });
    await expect(
      cards.record(location, { ...fact, tipCents: 3501 }, { actor }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 2,
      projection: { cardTipsOwedCents: 3500 },
    });
  });
  it('allocates tips from multiple partial captures once, and records a zero-tip capture without zero postings', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next();
    await cards.record(location, { ...f.fact, amountCents: 4000, tipCents: 1500 }, { actor });
    expect(await orders.get(f.orderId)).toMatchObject({ paymentStatus: 'PARTIALLY_PAID' });
    await cards.record(
      location,
      {
        ...f.fact,
        providerRef: systemIdGen.next(),
        expectedRevision: 2,
        amountCents: 6000,
        tipCents: 2000,
      },
      { actor },
    );
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 3 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 4,
    });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 3,
      projection: { cardTipsOwedCents: 3500 },
    });
    expect((await cash.get(location, d.shiftId))?.projection.unpaidCardTips).toHaveLength(2);
    const zero = await fixture();
    const saved = await cards.record(location, { ...zero.fact, tipCents: 0 }, { actor });
    const payment = await db
      .selectFrom('payments')
      .select('journal_id')
      .where('id', '=', saved.paymentId)
      .executeTakeFirstOrThrow();
    expect(
      await db
        .selectFrom('journal_postings')
        .select('delta_cents')
        .where('transaction_id', '=', payment.journal_id)
        .execute(),
    ).toHaveLength(2);
    await expect(
      cards.record(location, { ...zero.fact, providerRef: f.fact.providerRef }, { actor }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });
  it('rejects a confirmed-card event and revision that overstate actual captured payment', async () => {
    const f = await fixture(),
      original = orders.reviseInTransaction.bind(orders);
    const spy = vi
      .spyOn(OrderStore.prototype, 'reviseInTransaction')
      .mockImplementation((trx, id, revision, write, options) =>
        original(
          trx,
          id,
          revision,
          {
            ...write,
            snapshot: { ...write.snapshot, paymentStatus: 'PAID' },
            events: write.events.map((e) =>
              e.type === 'OrderCardCaptured' ? { ...e, capturedCents: 10000 } : e,
            ),
          },
          options,
        ),
      );
    try {
      await expect(
        cards.record(location, { ...f.fact, amountCents: 3000 }, { actor }),
      ).rejects.toThrow('Card capture needs its matching payment event and revision');
    } finally {
      spy.mockRestore();
    }
    expect(await orders.get(f.orderId)).toMatchObject({ revision: 1, paymentStatus: 'UNPAID' });
  });
  it('rolls back capture, order, source receipt and earned tip when its final notification fails', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next();
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 1 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 2,
    });
    const fact = { ...f.fact, expectedRevision: 3 },
      balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    const original = OutboxQueue.enqueue.bind(OutboxQueue),
      spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
        if (input.eventType === 'card.capture-recorded')
          throw new Error('Capture notification failed');
        return original(trx, input);
      });
    try {
      await expect(cards.record(location, fact, { actor })).rejects.toThrow(
        'Capture notification failed',
      );
    } finally {
      spy.mockRestore();
    }
    expect(await orders.get(f.orderId)).toMatchObject({ revision: 3, paymentStatus: 'UNPAID' });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 1,
      projection: { cardTipsOwedCents: 0 },
    });
    expect(await new LedgerStore(db, clock, systemIdGen).balances(location)).toEqual(balances);
    expect(await cards.record(location, fact, { actor })).toHaveProperty('paymentId');
  });
});
