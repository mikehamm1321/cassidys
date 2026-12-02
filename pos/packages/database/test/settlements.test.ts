import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { SYNTHETIC_BATCH_V1_COLUMNS, systemIdGen } from '@cassidys/domain';
import type { SettlementBatch } from '@cassidys/contracts';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { TenderCorrectionStore } from '../src/accounting/tender-correction';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { DailyCloseStore } from '../src/reports/daily-close';
import { SettlementError, SettlementStore } from '../src/reports/settlements';
import { businessDayFixture } from './helpers/business-day-fixture';

const base = testDatabaseBaseUrl();
const batch = (over: Partial<SettlementBatch> = {}): SettlementBatch => ({
  terminal: 'T1',
  batchRef: null,
  salesCount: 0,
  salesCents: 0,
  refundsCount: 0,
  refundsCents: 0,
  feesCents: null,
  deposit: null,
  ...over,
});

describe.skipIf(!base)('card settlement store (M6-T13)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_settlements'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function fixture(at?: string) {
    const f = await businessDayFixture(db, at);
    const store = new SettlementStore(db, f.clock, systemIdGen);
    const context = (key = systemIdGen.next()) => ({ actor: f.actor, key, canEnter: true });
    const tenderContext = () => ({
      actor: f.actor,
      key: systemIdGen.next(),
      canRecord: true,
      canRefund: true,
    });
    return { ...f, store, context, tenderContext };
  }
  const refusal = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      return error;
    }
    throw new Error('Expected a refusal');
  };

  it('counts Credit exactly as the daily close does: undos, returned money, corrections, refunds', async () => {
    const f = await fixture();
    const date = '2026-11-10';
    // A: Credit $10.00 -> +1 sale, +1000.
    await f.record(await f.order(1000), 'CREDIT');
    // B: Credit $20.00 pressed by mistake, undone (wrong button) -> +1 -1, +2000 -2000.
    const b = await f.order(2000);
    const bPaid = await f.record(b, 'CREDIT');
    await f.tenders.undo(
      f.locationId,
      { paymentId: bPaid.paymentId, orderId: b.id, expectedRevision: 2, reason: 'WRONG_BUTTON' },
      f.tenderContext(),
    );
    // C: Credit $30.00, then refunded on the terminal (undo, money returned) -> +1 sale +3000,
    // +1 refund +3000.
    const c = await f.order(3000);
    const cPaid = await f.record(c, 'CREDIT');
    await f.tenders.undo(
      f.locationId,
      { paymentId: cPaid.paymentId, orderId: c.id, expectedRevision: 2, reason: 'MONEY_RETURNED' },
      f.tenderContext(),
    );
    // D: Cash $40.00 corrected to Credit -> +1 sale, +4000.
    const d = await f.order(4000);
    const dPaid = await f.record(d, 'CASH');
    await f.complete(d.id);
    await new TenderCorrectionStore(db, f.clock, systemIdGen).correct(
      f.locationId,
      {
        paymentId: dPaid.paymentId,
        orderId: d.id,
        expectedRevision: 3,
        tender: 'CREDIT',
        reason: 'Synthetic card slip found',
      },
      { actor: f.actor, key: systemIdGen.next(), canCorrect: true },
    );
    // E: Credit $50.00, completed, $15.00 refunded -> +1 sale +5000, +1 refund +1500.
    const e = await f.order(5000);
    const ePaid = await f.record(e, 'CREDIT');
    await f.complete(e.id);
    await new TenderRefundStore(db, f.clock, systemIdGen).refund(
      f.locationId,
      {
        paymentId: ePaid.paymentId,
        orderId: e.id,
        expectedRevision: 3,
        amountCents: 1500,
        reason: 'Synthetic complaint',
      },
      { actor: f.actor, key: systemIdGen.next(), canRefund: true },
    );
    // F: Cash $6.00 -> not Credit.
    await f.record(await f.order(600), 'CASH');
    // Sales 1 + 0 + 1 + 1 + 1 = 4; 1000 + 0 + 3000 + 4000 + 5000 = 13000.
    // Refunds 1 + 1 = 2; 3000 + 1500 = 4500.
    const day = await f.store.day(f.locationId, date);
    expect(day.pos).toEqual({
      salesCount: 4,
      salesCents: 13_000,
      refundsCount: 2,
      refundsCents: 4_500,
    });
    const close = await new DailyCloseStore(db).preview(f.locationId, date, f.clock.now());
    expect(close.totals.tenders.credit.receivedCents).toBe(day.pos.salesCents);
    expect(close.totals.tenders.credit.refundedCents).toBe(day.pos.refundsCents);
    expect(day.online).toEqual({ status: 'NOT_AVAILABLE', receivedCents: 0, refundedCents: 0 });
    expect(day.reconciliation.status).toBe('NO_BATCH');
    const matched = await f.store.enter(
      f.locationId,
      date,
      {
        expectedRevision: 0,
        batches: [
          batch({ salesCount: 4, salesCents: 13_000, refundsCount: 2, refundsCents: 4_500 }),
        ],
      },
      f.context(),
    );
    expect(matched.reconciliation.status).toBe('MATCHED');
  });

  it('takes the business day from the existing rule: a sale at 00:30 belongs to the day before', async () => {
    // 2026-11-10T08:30Z is 00:30 PST on Nov 10; the shop's day starts at 04:00, so Nov 9.
    const f = await fixture('2026-11-10T08:30:00Z');
    await f.record(await f.order(2345), 'CREDIT');
    expect((await f.store.day(f.locationId, '2026-11-09')).pos).toMatchObject({
      salesCount: 1,
      salesCents: 2345,
    });
    // Nov 10 has not started at the shop yet.
    expect(await refusal(f.store.day(f.locationId, '2026-11-10'))).toMatchObject({
      kind: 'FUTURE_DAY',
    });
    f.clock.set('2026-11-10T12:30:00Z'); // 04:30: Nov 10 now.
    await f.record(await f.order(1111), 'CREDIT');
    expect((await f.store.day(f.locationId, '2026-11-09')).pos.salesCents).toBe(2345);
    expect((await f.store.day(f.locationId, '2026-11-10')).pos.salesCents).toBe(1111);
  });

  it('keeps every revision: a correction needs the current revision and a reason, and is audited', async () => {
    const f = await fixture();
    const date = '2026-11-09';
    const first = await f.store.enter(
      f.locationId,
      date,
      { expectedRevision: 0, batches: [batch({ salesCount: 2, salesCents: 500 })] },
      f.context(),
    );
    expect(first.entry).toMatchObject({
      revision: 1,
      source: 'MANUAL',
      fileDigest: null,
      reason: null,
      employeeId: f.actor.employeeId,
      employeeName: 'Synthetic manager',
      enteredAt: f.clock.now().toISOString(),
    });
    expect(first.reconciliation.differences).toEqual([{ kind: 'BATCH_WITHOUT_POS' }]);
    // Stale revision and a missing reason are refused; nothing is written.
    expect(
      await refusal(
        f.store.enter(f.locationId, date, { expectedRevision: 0, batches: [batch()] }, f.context()),
      ),
    ).toMatchObject({ kind: 'STALE_REVISION' });
    expect(
      await refusal(
        f.store.enter(f.locationId, date, { expectedRevision: 1, batches: [batch()] }, f.context()),
      ),
    ).toBeInstanceOf(Error);
    const key = systemIdGen.next();
    const request = { expectedRevision: 1, reason: 'Typed the wrong day', batches: [batch()] };
    const second = await f.store.enter(f.locationId, date, request, f.context(key));
    expect(second.entry).toMatchObject({ revision: 2, reason: 'Typed the wrong day' });
    expect(second.history).toHaveLength(1);
    expect(second.history[0]).toEqual(first.entry);
    expect(second.reconciliation.status).toBe('MATCHED');
    // The same press again answers without writing; the key on another request is refused.
    expect(await f.store.enter(f.locationId, date, request, f.context(key))).toEqual(second);
    expect(
      await refusal(
        f.store.enter(f.locationId, date, { ...request, reason: 'Other' }, f.context(key)),
      ),
    ).toMatchObject({ kind: 'KEY_REUSED' });
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'reason', 'actor_employee_id'])
      .where('location_id', '=', f.locationId)
      .where('target_type', '=', 'card_settlement')
      .orderBy('occurred_at')
      .orderBy('action', 'desc')
      .execute();
    expect(audit.map((a) => a.action).sort()).toEqual([
      'CARD_SETTLEMENT_CORRECTED',
      'CARD_SETTLEMENT_ENTERED',
    ]);
    // The table itself is append-only.
    await expect(
      sql`UPDATE card_settlements SET reason='x' WHERE location_id=${f.locationId}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`DELETE FROM card_settlements WHERE location_id=${f.locationId}`.execute(db),
    ).rejects.toThrow(/append-only/);
    expect(
      await refusal(
        f.store.enter(
          f.locationId,
          date,
          { expectedRevision: 2, reason: 'x', batches: [batch()] },
          { ...f.context(), canEnter: false },
        ),
      ),
    ).toMatchObject({ kind: 'FORBIDDEN' });
    expect(
      await refusal(
        f.store.enter(
          f.locationId,
          '2026-11-11',
          { expectedRevision: 0, batches: [batch()] },
          f.context(),
        ),
      ),
    ).toMatchObject({ kind: 'FUTURE_DAY' });
  });

  it('refuses card data in a manual entry before anything is stored', async () => {
    const f = await fixture();
    for (const over of [
      { terminal: '4111 1111 1111 1111' },
      { batchRef: '4111111111111111' },
      { deposit: { date: '2026-11-10', amountCents: 1, reference: '5500-0000-0000-0004' } },
    ])
      expect(
        await refusal(
          f.store.enter(
            f.locationId,
            '2026-11-10',
            { expectedRevision: 0, batches: [batch(over)] },
            f.context(),
          ),
        ),
      ).toBeInstanceOf(Error);
    expect(
      await refusal(
        f.store.enter(
          f.locationId,
          '2026-11-10',
          { expectedRevision: 0, batches: [batch()], cardholder: 'A Person' },
          f.context(),
        ),
      ),
    ).toBeInstanceOf(Error);
    const rows = await db
      .selectFrom('card_settlements')
      .select('id')
      .where('location_id', '=', f.locationId)
      .execute();
    expect(rows).toHaveLength(0);
  });

  it('imports a strict synthetic file: refused files store nothing, accepted ones keep only a digest', async () => {
    const f = await fixture();
    const header = SYNTHETIC_BATCH_V1_COLUMNS.join(',');
    const bad = `${header}\n2026-11-10,T1,,1,1.00,0,0.00,,,,\n2026-11-10,T2,4111111111111111,1,1.00,0,0.00,,,,`;
    const refused = await refusal(
      f.store.importFile(
        f.locationId,
        '2026-11-10',
        { expectedRevision: 0, format: 'synthetic-batch-v1', csv: bad },
        f.context(),
      ),
    );
    expect(refused).toBeInstanceOf(SettlementError);
    expect(refused).toMatchObject({ kind: 'IMPORT_REFUSED', line: 3 });
    expect((refused as Error).message).not.toMatch(/4111/);
    const good = `${header}\n2026-11-10,T1,0412,11,269.12,1,8.99,,,,\n2026-11-10,T2,0388,6,144.25,1,6.99,,,,\n`;
    const day = await f.store.importFile(
      f.locationId,
      '2026-11-10',
      { expectedRevision: 0, format: 'synthetic-batch-v1', csv: good },
      f.context(),
    );
    expect(day.entry?.source).toBe('synthetic-batch-v1');
    expect(day.entry?.fileDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(day.reconciliation.batchTotals).toMatchObject({ salesCount: 17, salesCents: 41_337 });
    const stored = await db
      .selectFrom('card_settlements')
      .select(sql<string>`row_to_json(card_settlements)::text`.as('row'))
      .where('location_id', '=', f.locationId)
      .execute();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.row).not.toContain('269.12'); // the file text is not kept
  });

  it('checks one deposit across two days from the entries of both', async () => {
    const f = await fixture();
    const deposit = { date: '2026-11-10', amountCents: 39_515, reference: 'DEP-1112' };
    // 21300 - 690 = 20610 on Nov 8; 19600 - 300 - 395 = 18905 on Nov 9; total 39515.
    await f.store.enter(
      f.locationId,
      '2026-11-08',
      {
        expectedRevision: 0,
        batches: [batch({ salesCount: 9, salesCents: 21_300, feesCents: 690, deposit })],
      },
      f.context(),
    );
    const alone = await f.store.day(f.locationId, '2026-11-08');
    expect(alone.reconciliation.deposits[0]).toMatchObject({
      status: 'DIFFERS',
      differenceCents: 18_905,
    });
    const both = await f.store.enter(
      f.locationId,
      '2026-11-09',
      {
        expectedRevision: 0,
        batches: [
          batch({
            salesCount: 8,
            salesCents: 19_600,
            refundsCount: 1,
            refundsCents: 300,
            feesCents: 395,
            deposit,
          }),
        ],
      },
      f.context(),
    );
    const check = {
      status: 'MATCHED',
      expectedCents: 39_515,
      businessDates: ['2026-11-08', '2026-11-09'],
    };
    expect(both.reconciliation.deposits[0]).toMatchObject(check);
    expect(
      (await f.store.day(f.locationId, '2026-11-08')).reconciliation.deposits[0],
    ).toMatchObject(check);
    const range = await f.store.range(f.locationId, { from: '2026-11-07', to: '2026-11-10' });
    expect(range.days.map((d) => [d.businessDate, d.status, d.revision])).toEqual([
      ['2026-11-07', 'NO_ACTIVITY', 0],
      ['2026-11-08', 'DIFFERENCES', 1], // a batch with no POS Credit that day
      ['2026-11-09', 'DIFFERENCES', 1],
      ['2026-11-10', 'NO_ACTIVITY', 0],
    ]);
    expect((await f.store.range(f.locationId, {})).days).toHaveLength(14);
    expect(
      await refusal(f.store.range(f.locationId, { from: '2026-08-01', to: '2026-11-10' })),
    ).toMatchObject({ kind: 'RANGE_TOO_LONG' });
    expect(await refusal(f.store.range(f.locationId, { to: '2026-11-11' }))).toMatchObject({
      kind: 'FUTURE_DAY',
    });
  });

  it('never changes the daily close, the saved close, the ledger or any payment', async () => {
    const f = await fixture();
    const sale = await f.order(2500);
    await f.record(sale, 'CREDIT');
    await f.complete(sale.id);
    const closed = await f.close();
    const counts = async () =>
      (
        await sql<Record<string, string>>`SELECT
          (SELECT count(*) FROM payments WHERE location_id=${f.locationId})::text AS payments,
          (SELECT count(*) FROM journal_transactions WHERE location_id=${f.locationId})::text AS journals,
          (SELECT count(*) FROM journal_postings p JOIN journal_transactions j ON j.id=p.transaction_id
            WHERE j.location_id=${f.locationId})::text AS postings,
          (SELECT coalesce(sum(p.delta_cents),0) FROM journal_postings p JOIN journal_transactions j ON j.id=p.transaction_id
            WHERE j.location_id=${f.locationId})::text AS balance,
          (SELECT count(*) FROM tender_refunds WHERE location_id=${f.locationId})::text AS refunds,
          (SELECT count(*) FROM order_revisions r JOIN orders o ON o.id=r.order_id WHERE o.location_id=${f.locationId})::text AS revisions,
          (SELECT string_agg(report::text, '') FROM business_days WHERE location_id=${f.locationId}) AS saved`.execute(
          db,
        )
      ).rows[0];
    const before = await counts();
    const preview = await new DailyCloseStore(db).preview(
      f.locationId,
      '2026-11-10',
      f.clock.now(),
    );
    // A closed day still takes its settlement: deposits arrive days later.
    const day = await f.store.enter(
      f.locationId,
      '2026-11-10',
      {
        expectedRevision: 0,
        batches: [
          batch({
            salesCount: 1,
            salesCents: 2_400,
            feesCents: 75,
            deposit: { date: '2026-11-12', amountCents: 2_325, reference: 'DEP-9' },
          }),
        ],
      },
      f.context(),
    );
    expect(day.closed).toBe(true);
    expect(day.reconciliation.differences).toEqual([
      { kind: 'SALES_CENTS', pos: 2_500, batch: 2_400, difference: -100 },
    ]);
    await f.store.importFile(
      f.locationId,
      '2026-11-10',
      {
        expectedRevision: 1,
        reason: 'Batch report reread',
        format: 'synthetic-batch-v1',
        csv: `${SYNTHETIC_BATCH_V1_COLUMNS.join(',')}\n2026-11-10,T1,,1,25.00,0,0.00,,,,`,
      },
      f.context(),
    );
    expect(await counts()).toEqual(before);
    expect(
      await new DailyCloseStore(db).preview(f.locationId, '2026-11-10', f.clock.now()),
    ).toEqual(preview);
    expect((await f.review()).close).toEqual(
      expect.objectContaining({ id: closed.id, closedAt: closed.closedAt }),
    );
  });
});
