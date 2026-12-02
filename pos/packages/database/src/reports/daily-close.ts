import { sql, type Transaction } from 'kysely';
import {
  DailyClosePreviewSchema,
  DailyCloseQuerySchema,
  OrderSnapshotSchema,
  type DailyClosePreview,
  type DailyCloseOtherDays,
} from '@cassidys/contracts';
import {
  addDays,
  businessDate,
  dailyCloseTotals,
  zonedInstant,
  type CloseReceipt,
  type CloseSale,
} from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';

function saleOf(snapshot: unknown): CloseSale {
  const order = OrderSnapshotSchema.parse(snapshot);
  if (!order.quote.ok) throw new Error('An order on a business day has no priced quote');
  return {
    status: order.fulfillmentStatus,
    type: order.fulfillment.type,
    grossCents: order.quote.subtotalCents,
    discountCents: order.quote.discountCents,
    taxCents: order.quote.taxCents,
    feeCents: order.quote.feeCents,
    totalCents: order.quote.totalCents,
  };
}

export class DailyCloseError extends Error {
  constructor(readonly kind: 'FUTURE_DAY' | 'LOCATION_NOT_FOUND') {
    super(
      kind === 'FUTURE_DAY' ? 'A future business day cannot be reviewed yet' : 'Location not found',
    );
  }
}

/** Read-only preview. Each query observes one repeatable database snapshot; this is not a Z close. */
export class DailyCloseStore {
  constructor(private readonly db: Db) {}

  async preview(
    locationId: string,
    rawDate: string | undefined,
    now: Date,
  ): Promise<DailyClosePreview> {
    const query = DailyCloseQuerySchema.parse({ date: rawDate });
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.previewInTransaction(trx, locationId, query.date, now));
  }

  /** The closer already excludes concurrent writers; use its transaction and post-lock clock. */
  async previewInTransaction(
    trx: Transaction<Database>,
    locationId: string,
    rawDate: string | undefined,
    now: Date,
  ): Promise<DailyClosePreview> {
    const query = DailyCloseQuerySchema.parse({ date: rawDate });
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirst();
    if (!location) throw new DailyCloseError('LOCATION_NOT_FOUND');
    const date = query.date ?? businessDate(now, location.timezone, location.business_day_cutoff);
    if (date > businessDate(now, location.timezone, location.business_day_cutoff))
      throw new DailyCloseError('FUTURE_DAY');
    const start = zonedInstant(date, location.business_day_cutoff, location.timezone);
    const end = zonedInstant(addDays(date, 1), location.business_day_cutoff, location.timezone);
    const asOf = new Date(Math.min(now.getTime(), end.getTime() - 1));
    // business_date is assigned when the order takes its number. Read its historical
    // snapshot, not today's mutable relational projection, before the exclusive cutoff.
    const revisions = await sql<{ snapshot: unknown }>`
        SELECT DISTINCT ON (r.order_id) r.snapshot
        FROM orders o JOIN order_revisions r ON r.order_id = o.id
        WHERE o.location_id = ${locationId} AND o.business_date = ${date}::date
          AND r.created_at < ${end} AND r.created_at <= ${asOf}
        ORDER BY r.order_id, r.revision DESC`.execute(trx);
    const sales: CloseSale[] = revisions.rows.flatMap((r) => {
      const order = OrderSnapshotSchema.parse(r.snapshot);
      if (!order.quote.ok) {
        if (order.fulfillmentStatus === 'DRAFT') return [];
        throw new Error('A sent order has no priced quote');
      }
      return [
        {
          status: order.fulfillmentStatus,
          type: order.fulfillment.type,
          grossCents: order.quote.subtotalCents,
          discountCents: order.quote.discountCents,
          taxCents: order.quote.taxCents,
          feeCents: order.quote.feeCents,
          totalCents: order.quote.totalCents,
        },
      ];
    });
    // Earlier sales are frozen in their original day. Their later cancellation/edit
    // remains visible on the change day, as a signed adjustment, not another sale.
    const earlier = await sql<{ before: unknown; after: unknown }>`
          SELECT prior.snapshot AS before, latest.snapshot AS after
          FROM orders o
          JOIN LATERAL (SELECT snapshot FROM order_revisions r WHERE r.order_id = o.id
            AND r.created_at < ${start} ORDER BY r.revision DESC LIMIT 1) prior ON true
          JOIN LATERAL (SELECT snapshot FROM order_revisions r WHERE r.order_id = o.id
            AND r.created_at < ${end} AND r.created_at <= ${asOf}
            ORDER BY r.revision DESC LIMIT 1) latest ON true
          WHERE o.location_id = ${locationId} AND o.business_date < ${date}::date
            AND EXISTS (SELECT 1 FROM order_revisions r WHERE r.order_id = o.id
              AND r.created_at >= ${start} AND r.created_at < ${end} AND r.created_at <= ${asOf})
        `.execute(trx);
    const earlierOrders = earlier.rows.map((r) => ({
      before: saleOf(r.before),
      after: saleOf(r.after),
    }));
    const payments = await trx
      .selectFrom('payments as p')
      .innerJoin('journal_transactions as j', 'j.id', 'p.journal_id')
      .innerJoin('money_commands as c', 'c.id', 'p.command_id')
      .select([
        'p.tender_type',
        'p.provider_environment',
        'p.shift_id',
        'p.amount_cents',
        'p.tip_cents',
        sql<string | null>`c.request->>'reason'`.as('undoReason'),
      ])
      .where('p.location_id', '=', locationId)
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    const category = (kind: string, environment: string | null): CloseReceipt['tender'] => {
      if (environment === 'TEST') return 'testCard';
      if (kind === 'CASH') return 'cash';
      if (kind === 'CARD_EXTERNAL') return 'credit';
      // ADR-0019: credit on a customer's file. Its own line, never a card and never takings.
      if (kind === 'CUSTOMER_CREDIT') return 'customerCredit';
      // No hosted online tender exists yet (Q-57). CARD_PRESENT is always a reader,
      // including legacy/unscoped captures; order.channel WEB is not payment provenance.
      return 'otherCard';
    };
    const receipts: CloseReceipt[] = payments.map((p) => ({
      tender: category(p.tender_type, p.provider_environment),
      amountCents: p.amount_cents,
      tipCents: p.tip_cents,
      driver: p.shift_id !== null,
      // For customer credit: the credit put back on the file (its own line's "returned"),
      // which the domain keeps out of the shop's money handed back.
      returnedCents: p.amount_cents < 0 && p.undoReason === 'MONEY_RETURNED' ? -p.amount_cents : 0,
    }));
    // Transfers reclassify the whole receipt on the day staff corrected it. Never
    // rewrite the original day's receipt and never label a correction as money returned.
    const corrections = await trx
      .selectFrom('tender_corrections as c')
      .innerJoin('journal_transactions as j', 'j.id', 'c.journal_id')
      .select(['c.from_tender', 'c.to_tender', 'c.amount_cents'])
      .where('c.location_id', '=', locationId)
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    for (const c of corrections) {
      receipts.push({
        tender: c.from_tender === 'CASH' ? 'cash' : 'credit',
        amountCents: -c.amount_cents,
        tipCents: 0,
        returnedCents: 0,
        driver: false,
      });
      receipts.push({
        tender: c.to_tender === 'CASH' ? 'cash' : 'credit',
        amountCents: c.amount_cents,
        tipCents: 0,
        returnedCents: 0,
        driver: false,
      });
    }
    const recordedRefunds = await trx
      .selectFrom('tender_refunds as r')
      .innerJoin('journal_transactions as j', 'j.id', 'r.journal_id')
      .innerJoin('money_commands as c', 'c.id', 'r.command_id')
      .select(['r.tender', 'r.amount_cents', 'c.shift_id'])
      .where('r.location_id', '=', locationId)
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    for (const r of recordedRefunds)
      receipts.push({
        tender: r.tender === 'CASH' ? 'cash' : 'credit',
        amountCents: -r.amount_cents,
        returnedCents: r.amount_cents,
        tipCents: 0,
        // Q-89: given back out of a driver's hand (the refund's command carries the shift):
        // it comes off the driver's cash, never the counter's.
        driver: r.shift_id !== null,
      });
    const refunds = await trx
      .selectFrom('card_refunds as r')
      .innerJoin('payments as p', 'p.id', 'r.payment_id')
      .innerJoin('journal_transactions as j', 'j.id', 'r.journal_id')
      .select(['r.amount_cents', 'p.tender_type', 'p.provider_environment'])
      .where('r.location_id', '=', locationId)
      .where('r.state', '=', 'SUCCEEDED')
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    for (const r of refunds)
      receipts.push({
        tender: category(r.tender_type, r.provider_environment),
        amountCents: -r.amount_cents,
        returnedCents: r.amount_cents,
        tipCents: 0,
        driver: false,
      });
    // DRIVER_CASH is excluded: a collection is with the driver until the actual hand-in.
    const movements = await trx
      .selectFrom('journal_postings as p')
      .innerJoin('journal_transactions as j', 'j.id', 'p.transaction_id')
      .innerJoin('money_accounts as a', 'a.id', 'p.account_id')
      .select(['j.source_type as source', 'p.delta_cents as deltaCents'])
      .where('j.location_id', '=', locationId)
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .where('a.kind', 'in', ['REGISTER_CASH', 'DRAWER_CASH'])
      .execute();
    const noSale = await trx
      .selectFrom('drawer_opens')
      .select(sql<string>`count(*)::text`.as('count'))
      .where('location_id', '=', locationId)
      .where('reason', '=', 'NO_SALE')
      .where('requested_at', '>=', start)
      .where('requested_at', '<', end)
      .where('requested_at', '<=', asOf)
      .executeTakeFirstOrThrow();
    return DailyClosePreviewSchema.parse({
      status: 'PREVIEW',
      businessDate: date,
      timeZone: location.timezone,
      cutoff: location.business_day_cutoff,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      asOf: asOf.toISOString(),
      generatedAt: now.toISOString(),
      totals: dailyCloseTotals(sales, receipts, movements, earlierOrders),
      noSaleCount: Number(noSale.count),
    });
  }

  /**
   * Q-79: an order for a later business day is that day's sale, so money can come in on one
   * day for a sale on another. "Taken ahead": order money recorded today (payments, undos,
   * refunds; no tips, no test cards, no customer credit: ADR-0019) on orders that are not today's or an earlier day's sale
   * (business date later, or none yet). "Paid earlier": the same money recorded on earlier
   * days for orders whose business date is today. Each order counts once, by its net.
   * Outside the saved report (its shape is fixed by the close's database check); stable once
   * the day is closed, so a closed day's review works it out again the same way.
   */
  async otherDays(
    trx: Transaction<Database>,
    locationId: string,
    report: Pick<DailyClosePreview, 'businessDate' | 'periodEnd' | 'asOf'>,
  ): Promise<DailyCloseOtherDays> {
    const date = report.businessDate,
      end = new Date(report.periodEnd),
      asOf = new Date(report.asOf);
    const rows = await sql<{ side: 'AHEAD' | 'EARLIER'; cents: string; cash: string }>`
      WITH money AS (
        SELECT p.order_id, p.journal_id, p.amount_cents AS cents,
               CASE WHEN p.tender_type = 'CASH' THEN p.amount_cents ELSE 0 END AS cash
          FROM payments p
          WHERE p.location_id = ${locationId} AND p.provider_environment IS DISTINCT FROM 'TEST'
            -- ADR-0019: credit on a customer's file is not money; none was taken ahead.
            AND p.tender_type <> 'CUSTOMER_CREDIT'
        UNION ALL
        SELECT r.order_id, r.journal_id, -r.amount_cents,
               CASE WHEN r.tender = 'CASH' THEN -r.amount_cents ELSE 0 END
          FROM tender_refunds r WHERE r.location_id = ${locationId}
        UNION ALL
        SELECT r.order_id, r.journal_id, -r.amount_cents, 0
          FROM card_refunds r JOIN payments p ON p.id = r.payment_id
          WHERE r.location_id = ${locationId} AND r.state = 'SUCCEEDED' AND r.journal_id IS NOT NULL
            AND p.provider_environment IS DISTINCT FROM 'TEST'
        UNION ALL
        SELECT c.order_id, c.journal_id, 0,
               (CASE WHEN c.to_tender = 'CASH' THEN c.amount_cents ELSE 0 END)
                 - (CASE WHEN c.from_tender = 'CASH' THEN c.amount_cents ELSE 0 END)
          FROM tender_corrections c WHERE c.location_id = ${locationId}
      )
      SELECT side, sum(cents)::text AS cents, sum(cash)::text AS cash FROM (
        SELECT CASE WHEN j.business_date = ${date}::date THEN 'AHEAD' ELSE 'EARLIER' END AS side,
               m.order_id, m.cents, m.cash
          FROM money m
          JOIN journal_transactions j ON j.id = m.journal_id
          JOIN orders o ON o.id = m.order_id AND o.location_id = ${locationId}
          WHERE (j.business_date = ${date}::date AND j.recorded_at <= ${asOf} AND j.recorded_at < ${end}
                  AND (o.business_date IS NULL OR o.business_date > ${date}::date))
             OR (j.business_date < ${date}::date AND o.business_date = ${date}::date)
      ) x
      GROUP BY side, order_id`.execute(trx);
    const side = (which: 'AHEAD' | 'EARLIER') => {
      const orders = rows.rows.filter(
        (r) => r.side === which && (Number(r.cents) !== 0 || Number(r.cash) !== 0),
      );
      return {
        orders: orders.length,
        cents: orders.reduce((n, r) => n + Number(r.cents), 0),
        cashCents: orders.reduce((n, r) => n + Number(r.cash), 0),
      };
    };
    return { takenAhead: side('AHEAD'), paidEarlier: side('EARLIER') };
  }
}
