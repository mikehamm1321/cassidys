import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot } from '@cassidys/contracts';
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
import { TenderStore } from '../src/accounting/tender';
import { TenderCorrectionStore } from '../src/accounting/tender-correction';
import { TenderCorrectionListStore } from '../src/accounting/tender-correction-list';
import { LedgerStore } from '../src/accounting/ledger';
import { DailyCloseStore } from '../src/reports/daily-close';
import { JournalExportStore } from '../src/reports/journal';
import { OutboxQueue } from '../src/outbox/queue';
import { movesOnlyMoney } from '../src/production/routing';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('completed counter tender corrections', () => {
  let db: Db, url: string;
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_tender_correction');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });
  async function fixture(
    tender: 'CASH' | 'CREDIT' = 'CASH',
    type: 'PICKUP' | 'DELIVERY' = 'PICKUP',
    complete = true,
  ) {
    const locationId = systemIdGen.next(),
      clock = fakeClock('2026-11-10T20:00:00Z');
    const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Synthetic correction',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Synthetic correction',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: locationId,
        display_name: 'Synthetic manager',
        role_id: 'MANAGER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const orders = new OrderStore(db, clock, systemIdGen),
      tenders = new TenderStore(db, clock, systemIdGen);
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-10',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: clock.nowIso(),
      submittedAt: clock.nowIso(),
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [
          {
            lineId: 'l1',
            itemId: 'synthetic',
            itemName: 'Synthetic item',
            variantId: 'regular',
            variantName: 'Regular',
            sizeKey: 'regular',
            quantity: 1,
            taxCategoryId: 'food',
            components: [],
            unitCents: 2189,
            extendedCents: 2189,
            discountCents: 0,
            taxableCents: 2189,
            toppingCount: 0,
            kitchen: { name: 'Synthetic item', modifiers: [] },
          },
        ],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 2189,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 2189,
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
    const receipt = await tenders.record(
      locationId,
      {
        orderId: snapshot.id,
        expectedRevision: 1,
        tender,
        amountCents: 2189,
        ...(tender === 'CASH' ? { tenderedCents: 3000 } : {}),
      },
      { actor, key: systemIdGen.next(), canRecord: true },
    );
    if (complete) {
      const paid = await orders.get(snapshot.id);
      if (!paid) throw new Error('Missing fixture');
      await orders.revise(snapshot.id, 2, {
        snapshot: { ...paid, revision: 3, fulfillmentStatus: 'COMPLETED' },
        actor,
        occurredAt: clock.now(),
        events: [{ type: 'OrderCompleted' }],
      });
    }
    const store = new TenderCorrectionStore(db, clock, systemIdGen);
    const request = {
      paymentId: receipt.paymentId,
      orderId: snapshot.id,
      expectedRevision: complete ? 3 : 2,
      tender: tender === 'CASH' ? ('CREDIT' as const) : ('CASH' as const),
      reason: 'Synthetic wrong button correction',
    };
    const context = { actor, key: systemIdGen.next(), canCorrect: true };
    return {
      locationId,
      clock,
      actor,
      orders,
      tenders,
      store,
      request,
      context,
      payments: () =>
        db.selectFrom('payments').selectAll().where('order_id', '=', snapshot.id).execute(),
      correct: () => store.correct(locationId, request, context),
    };
  }
  it('reclassifies the whole receipt both ways, replays after restart and preserves paid/completed state and original history', async () => {
    const f = await fixture();
    const before = await f.payments();
    const first = await f.correct();
    expect(first).toMatchObject({
      from: 'CASH',
      to: 'CREDIT',
      amountCents: 2189,
      orderRevision: 4,
    });
    expect((await f.tenders.forOrder(f.locationId, f.request.orderId))?.payments[0]).toMatchObject({
      originalTender: 'CASH',
      tender: 'CREDIT',
      canUndo: false,
    });
    // Corrected to credit: the receipt shows no cash handed over or change.
    expect(
      (await f.tenders.forOrder(f.locationId, f.request.orderId))?.payments[0],
    ).not.toHaveProperty('tenderedCents');
    expect(await f.orders.get(f.request.orderId)).toMatchObject({
      paymentStatus: 'PAID',
      fulfillmentStatus: 'COMPLETED',
      revision: 4,
    });
    const second = await f.store.correct(
      f.locationId,
      { ...f.request, expectedRevision: 4, tender: 'CASH', reason: 'Synthetic corrected again' },
      { ...f.context, key: systemIdGen.next() },
    );
    expect(second).toMatchObject({ from: 'CREDIT', to: 'CASH', orderRevision: 5 });
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new TenderCorrectionStore(restarted, f.clock, systemIdGen).correct(
          f.locationId,
          f.request,
          f.context,
        ),
      ).toEqual(first);
    } finally {
      await restarted.destroy();
    }
    expect(await f.payments()).toEqual(before);
    const listed = await f.tenders.forOrder(f.locationId, f.request.orderId);
    expect(listed?.payments[0]).toMatchObject({
      originalTender: 'CASH',
      tender: 'CASH',
      canUndo: false,
      corrections: [
        { correctionId: first.correctionId, from: 'CASH', to: 'CREDIT', reason: f.request.reason },
        {
          correctionId: second.correctionId,
          from: 'CREDIT',
          to: 'CASH',
          reason: 'Synthetic corrected again',
        },
      ],
    });
    expect((await f.orders.get(f.request.orderId))?.revision).toBe(5);
    const rows = await db
      .selectFrom('tender_corrections')
      .selectAll()
      .where('order_id', '=', f.request.orderId)
      .orderBy('order_revision')
      .execute();
    expect(rows.map((r) => [r.from_tender, r.to_tender, r.amount_cents])).toEqual([
      ['CASH', 'CREDIT', 2189],
      ['CREDIT', 'CASH', 2189],
    ]);
    expect(movesOnlyMoney([{ type: 'OrderTenderCorrected' }])).toBe(true);
    expect(
      await db
        .selectFrom('drawer_opens')
        .select('id')
        .where('location_id', '=', f.locationId)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('location_id', '=', f.locationId)
        .where('action', '=', 'TENDER_CORRECTED')
        .execute(),
    ).toHaveLength(2);
  });
  it('moves classifications on the correction day with no new sale, refund or lost prior-day receipt', async () => {
    const f = await fixture();
    const close = new DailyCloseStore(db);
    const before = await close.preview(f.locationId, '2026-11-10', f.clock.now());
    f.clock.set('2026-11-11T20:00:00Z');
    await f.correct();
    expect((await close.preview(f.locationId, '2026-11-10', f.clock.now())).totals).toEqual(
      before.totals,
    );
    const current = (await close.preview(f.locationId, '2026-11-11', f.clock.now())).totals;
    expect(current.tenders.cash).toEqual({
      receivedCents: -2189,
      refundedCents: 0,
      netCents: -2189,
      tipCents: 0,
    });
    expect(current.tenders.credit).toEqual({
      receivedCents: 2189,
      refundedCents: 0,
      netCents: 2189,
      tipCents: 0,
    });
    expect(current.tenders.shopNetCents).toBe(0);
    expect(current.sales.orders).toBe(0);
    expect(current.earlierOrderChanges.orders).toBe(0);
    expect(current.register.movementCents).toBe(-2189);
  });
  it('enforces authority, location, reviewed revision, real change and exact key content', async () => {
    const f = await fixture();
    await expect(
      f.store.correct(f.locationId, f.request, { ...f.context, canCorrect: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(f.store.correct(systemIdGen.next(), f.request, f.context)).rejects.toMatchObject({
      kind: 'NOT_FOUND',
    });
    await expect(
      f.store.correct(f.locationId, { ...f.request, expectedRevision: 2 }, f.context),
    ).rejects.toMatchObject({ kind: 'CONFLICT' });
    await expect(
      f.store.correct(f.locationId, { ...f.request, tender: 'CASH' }, f.context),
    ).rejects.toMatchObject({ kind: 'NO_CHANGE' });
    await f.correct();
    await expect(
      f.store.correct(f.locationId, { ...f.request, reason: 'Different correction' }, f.context),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    await expect(
      f.store.correct(f.locationId, f.request, { ...f.context, canCorrect: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
  });
  it('uses one command timestamp even while the real clock advances between its writes', async () => {
    const f = await fixture();
    let time = f.clock.now().getTime();
    const advancing = {
      now: () => new Date(time++),
      nowMs: () => time++,
      nowIso: () => new Date(time++).toISOString(),
    };
    await expect(
      new TenderCorrectionStore(db, advancing, systemIdGen).correct(
        f.locationId,
        f.request,
        f.context,
      ),
    ).resolves.toMatchObject({ orderRevision: 4 });
  });
  it.each(['CASH', 'CREDIT'] as const)(
    'exports a correction-only day for original %s without new sales or undefined descriptions',
    async (tender) => {
      const f = await fixture(tender);
      f.clock.set('2026-11-11T20:00:00Z');
      await f.correct();
      const report = await new JournalExportStore(db).export(
        f.locationId,
        { from: '2026-11-11', to: '2026-11-11' },
        new Date('2026-11-12T05:00:00Z'),
      );
      const entry = report.days[0]?.entry;
      expect(entry?.lines).toHaveLength(2);
      expect(entry?.lines.map((l) => l.account).sort()).toEqual(['CARD_TERMINAL', 'CASH']);
      for (const line of entry?.lines ?? []) expect(line.memo).toContain('tender correction');
    },
  );
  it('refuses open orders and all delivery corrections, protecting driver settlement', async () => {
    const open = await fixture('CASH', 'PICKUP', false);
    await expect(open.correct()).rejects.toMatchObject({ kind: 'NOT_CORRECTABLE' });
    const delivery = await fixture('CREDIT', 'DELIVERY');
    await expect(delivery.correct()).rejects.toMatchObject({ kind: 'NOT_CORRECTABLE' });
  });
  it('serializes competing keys and rolls every fact back if the outbox fails', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([
      f.correct(),
      f.store.correct(f.locationId, f.request, { ...f.context, key: systemIdGen.next() }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const g = await fixture();
    const enqueue = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation((trx, input) => {
      if (input.eventType === 'tender.corrected') throw new Error('Synthetic outbox failure');
      return enqueue(trx, input);
    });
    try {
      await expect(g.correct()).rejects.toThrow('Synthetic outbox failure');
    } finally {
      spy.mockRestore();
    }
    expect((await g.orders.get(g.request.orderId))?.revision).toBe(3);
    expect(
      await db
        .selectFrom('tender_corrections')
        .select('id')
        .where('location_id', '=', g.locationId)
        .execute(),
    ).toEqual([]);
    expect(await g.correct()).toMatchObject({ orderRevision: 4 });
  });
  it('refuses mutation/deletion and a forged correction that reuses committed facts', async () => {
    const f = await fixture();
    const result = await f.correct();
    await expect(
      db
        .updateTable('tender_corrections')
        .set({ to_tender: 'CASH' })
        .where('id', '=', result.correctionId)
        .execute(),
    ).rejects.toThrow(/append|immutable/i);
    await expect(
      db.deleteFrom('tender_corrections').where('id', '=', result.correctionId).execute(),
    ).rejects.toThrow(/append|immutable/i);
    await expect(
      sql`INSERT INTO tender_corrections(id,location_id,order_id,payment_id,command_id,journal_id,order_revision,from_tender,to_tender,amount_cents,recorded_at)
      SELECT ${systemIdGen.next()},location_id,order_id,payment_id,command_id,journal_id,order_revision+1,'CREDIT','CASH',amount_cents,recorded_at FROM tender_corrections WHERE id=${result.correctionId}`.execute(
        db,
      ),
    ).rejects.toThrow();
  });
  it.each([
    'fulfillmentStatus',
    'paymentStatus',
    'fulfillmentType',
    'snapshotIdentity',
    'projection',
  ] as const)('the database refuses forged correction history with invalid %s', async (fault) => {
    const f = await fixture();
    const original = await f.orders.get(f.request.orderId);
    if (!original) throw new Error('Missing fixture');
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .selectFrom('orders')
          .select('id')
          .where('id', '=', original.id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const correctionId = systemIdGen.next(),
          commandId = systemIdGen.next(),
          now = f.clock.now();
        const result = {
          correctionId,
          paymentId: f.request.paymentId,
          orderId: original.id,
          orderRevision: 5,
          from: 'CASH',
          to: 'CREDIT',
          amountCents: 2189,
        };
        const malformed: Record<string, unknown> = { ...original };
        if (fault === 'fulfillmentStatus') delete malformed['fulfillmentStatus'];
        if (fault === 'paymentStatus') delete malformed['paymentStatus'];
        if (fault === 'fulfillmentType') malformed['fulfillment'] = {};
        if (fault === 'snapshotIdentity') malformed['id'] = systemIdGen.next();
        for (const revision of [4, 5])
          await trx
            .insertInto('order_revisions')
            .values({
              order_id: original.id,
              revision,
              snapshot: JSON.stringify({ ...malformed, revision }),
              device_id: f.actor.deviceId,
              employee_id: f.actor.employeeId,
              created_at: now,
            })
            .execute();
        if (fault !== 'projection')
          await trx
            .updateTable('orders')
            .set({ revision: 5 })
            .where('id', '=', original.id)
            .execute();
        const journal = await new LedgerStore(db, f.clock, systemIdGen).postInTransaction(
          trx,
          f.locationId,
          {
            sourceType: 'TENDER_CORRECTED',
            sourceId: correctionId,
            reason: f.request.reason,
            postings: [
              { account: { kind: 'REGISTER_CASH' }, deltaCents: -2189 },
              { account: { kind: 'EXTERNAL_CARD' }, deltaCents: 2189 },
            ],
          },
          { actor: f.actor, key: systemIdGen.next() },
        );
        await trx
          .insertInto('money_commands')
          .values({
            id: commandId,
            location_id: f.locationId,
            shift_id: null,
            command_key: systemIdGen.next(),
            command_hash: 'a'.repeat(64),
            type: 'CORRECT_TENDER',
            request: JSON.stringify({ type: 'CORRECT_TENDER', ...f.request, expectedRevision: 4 }),
            result: JSON.stringify(result),
            actor_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            recorded_at: now,
          })
          .execute();
        await trx
          .insertInto('order_events')
          .values({
            id: systemIdGen.next(),
            order_id: original.id,
            location_id: f.locationId,
            revision: 5,
            seq: 4,
            type: 'OrderTenderCorrected',
            payload: JSON.stringify({
              type: 'OrderTenderCorrected',
              correctionId,
              paymentId: f.request.paymentId,
              from: 'CASH',
              to: 'CREDIT',
              amountCents: 2189,
            }),
            device_id: f.actor.deviceId,
            employee_id: f.actor.employeeId,
            occurred_at: now,
            recorded_at: now,
          })
          .execute();
        await trx
          .insertInto('audit_logs')
          .values({
            id: systemIdGen.next(),
            location_id: f.locationId,
            actor_employee_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            action: 'TENDER_CORRECTED',
            target_type: 'payment',
            target_id: f.request.paymentId,
            reason: f.request.reason,
            details: JSON.stringify(result),
            request_id: null,
          })
          .execute();
        await trx
          .insertInto('tender_corrections')
          .values({
            id: correctionId,
            location_id: f.locationId,
            order_id: original.id,
            payment_id: f.request.paymentId,
            command_id: commandId,
            journal_id: journal.transactionId,
            order_revision: 5,
            from_tender: 'CASH',
            to_tender: 'CREDIT',
            amount_cents: 2189,
            recorded_at: now,
          })
          .execute();
      }),
    ).rejects.toThrow(/correction/);
    expect((await f.orders.get(original.id))?.revision).toBe(3);
  });

  it('the database refuses a balanced transfer in the wrong direction even if the writer is wrong', async () => {
    const f = await fixture();
    // Retain the original implementation; the spy calls it with its actual receiver below.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const post = LedgerStore.prototype.postInTransaction;
    const spy = vi.spyOn(LedgerStore.prototype, 'postInTransaction').mockImplementation(function (
      this: LedgerStore,
      trx,
      location,
      input,
      context,
    ) {
      return post.call(
        this,
        trx,
        location,
        { ...input, postings: input.postings.map((p) => ({ ...p, deltaCents: -p.deltaCents })) },
        context,
      );
    });
    try {
      await expect(f.correct()).rejects.toThrow('must transfer equal cents');
    } finally {
      spy.mockRestore();
    }
    expect((await f.orders.get(f.request.orderId))?.revision).toBe(3);
    expect(await f.correct()).toMatchObject({ orderRevision: 4 });
  });
  it.each([false, true])(
    'the database refuses a correction without its matching internal event (preserve fields: %s)',
    async (preserveFields) => {
      const f = await fixture();
      // Retain the original implementation; the spy calls it with its actual receiver below.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const revise = OrderStore.prototype.reviseInTransaction;
      const spy = vi
        .spyOn(OrderStore.prototype, 'reviseInTransaction')
        .mockImplementation(function (this: OrderStore, trx, id, version, write) {
          return revise.call(this, trx, id, version, {
            ...write,
            events: preserveFields
              ? write.events.map((e) => ({ ...e, type: 'OrderCompleted' as const }))
              : [{ type: 'OrderCompleted' }],
          });
        });
      try {
        await expect(f.correct()).rejects.toThrow('needs its matching event and audit');
      } finally {
        spy.mockRestore();
      }
      expect((await f.orders.get(f.request.orderId))?.revision).toBe(3);
    },
  );
  it('pages completed counter receipts by original payment day without duplicates or cross-location records', async () => {
    const f = await fixture();
    const original = await f.orders.get(f.request.orderId);
    if (!original) throw new Error('Missing fixture');
    for (let index = 0; index < 51; index++) {
      const snapshot = {
        ...original,
        id: systemIdGen.next(),
        revision: 1,
        fulfillmentStatus: 'READY' as const,
        paymentStatus: 'UNPAID' as const,
      };
      await f.orders.create({
        snapshot,
        actor: f.actor,
        occurredAt: f.clock.now(),
        events: [
          {
            type: 'OrderDrafted',
            channel: snapshot.channel,
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
        ],
      });
      await f.tenders.record(
        f.locationId,
        { orderId: snapshot.id, expectedRevision: 1, tender: 'CREDIT', amountCents: 2189 },
        { actor: f.actor, key: systemIdGen.next(), canRecord: true },
      );
      const paid = await f.orders.get(snapshot.id);
      if (!paid) throw new Error('Missing fixture');
      await f.orders.revise(snapshot.id, 2, {
        snapshot: { ...paid, revision: 3, fulfillmentStatus: 'COMPLETED' },
        actor: f.actor,
        occurredAt: f.clock.now(),
        events: [{ type: 'OrderCompleted' }],
      });
    }
    await f.correct();
    const store = new TenderCorrectionListStore(db);
    const first = await store.list(f.locationId, { date: '2026-11-10' }, f.clock.now());
    expect(first.payments).toHaveLength(50);
    expect(first.nextCursor).not.toBeNull();
    expect(first.payments.find((p) => p.paymentId === f.request.paymentId)).toMatchObject({
      originalTender: 'CASH',
      tender: 'CREDIT',
      orderRevision: 4,
    });
    const second = await store.list(
      f.locationId,
      { date: '2026-11-10', after: first.nextCursor ?? undefined },
      f.clock.now(),
    );
    expect(second.payments).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.payments, ...second.payments].map((p) => p.paymentId)).size).toBe(52);
    expect(
      (await store.list(f.locationId, { date: '2026-11-09' }, f.clock.now())).payments,
    ).toEqual([]);
    const other = await fixture('CREDIT', 'DELIVERY');
    expect(
      (await store.list(other.locationId, { date: '2026-11-10' }, f.clock.now())).payments,
    ).toEqual([]);
  });
});
