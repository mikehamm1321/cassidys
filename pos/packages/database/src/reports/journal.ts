import { sql } from 'kysely';
import { QuoteResultSchema, TaxCategorySchema } from '@cassidys/contracts';
import {
  addDays,
  dailyJournal,
  JournalUnbalancedError,
  zonedInstant,
  type JournalEntry,
  type MoneyPosting,
  type MoneySource,
  type OrderChange,
  type OrderMoneyState,
} from '@cassidys/domain';
import type { Db } from '../db';
import { businessDates } from './dates';

export interface JournalDay {
  entry: JournalEntry;
}

export interface JournalExport {
  days: JournalDay[];
  /** Tax category id → name, from the current published menu (stable account names). */
  taxCategoryNames: ReadonlyMap<string, string>;
}

/** The hub's internal ledger accounts, as journal accounts (ORDER_CLEARING is the orders' own). */
const LEDGER_ACCOUNT: Readonly<Record<string, MoneyPosting['account'] | 'ORDER'>> = {
  DRAWER_CASH: 'CASH',
  DRIVER_CASH: 'CASH',
  PROCESSOR_CLEARING: 'CARD_CLEARING',
  REGISTER_CASH: 'CASH',
  EXTERNAL_CARD: 'CARD_TERMINAL',
  // ADR-0019: credit a customer spent, its own account (never the card terminal, and never
  // CUSTOMER_CREDITS, which is money taken beyond what an order owes).
  CUSTOMER_CREDIT_REDEEMED: 'CUSTOMER_CREDIT_REDEEMED',
  TIPS_HELD: 'TIPS_PAYABLE',
  DRIVER_TIPS_PAYABLE: 'TIPS_PAYABLE',
  CASH_VARIANCE: 'CASH_OVER_SHORT',
  OPENING_EQUITY: 'OPENING_EQUITY',
  ORDER_CLEARING: 'ORDER',
};

/**
 * M9-T10 (Q-21): the daily sales journal from the hub's own records. For each business date
 * (its window runs from the cutoff, 4 AM, to the next): every order changed in the window
 * (a revision, with the server's time) or paid that day, as it stood at the window's start
 * and end; and the internal ledger's postings of that business date. Revisions and ledger
 * entries are append-only, so a finished day always gives the same entry.
 */
export class JournalExportStore {
  constructor(private readonly db: Db) {}

  async export(
    locationId: string,
    range: { from: string; to: string },
    now: Date,
  ): Promise<JournalExport> {
    const location = await this.db
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const windows = businessDates(range.from, range.to).map((date) => ({
      date,
      start: zonedInstant(date, location.business_day_cutoff, location.timezone),
      end: zonedInstant(addDays(date, 1), location.business_day_cutoff, location.timezone),
    }));
    // Only finished days, with time for writes begun just before the cutoff to commit: an
    // imported day must never change afterwards.
    const open = windows.find((w) => w.end.getTime() + FINISHED_AFTER_MS > now.getTime());
    if (open !== undefined) throw new JournalDayOpenError(open.date, open.end);
    const days: JournalDay[] = [];
    for (const { date, start, end } of windows) {
      const entry = await this.day(locationId, date, start, end);
      if (entry !== null) days.push({ entry });
    }
    return { days, taxCategoryNames: await this.taxCategoryNames(locationId) };
  }

  private async day(
    locationId: string,
    date: string,
    start: Date,
    end: Date,
  ): Promise<JournalEntry | null> {
    // The day's ledger postings, with the order a payment belongs to.
    const postings = (
      await sql<{
        transactionId: string;
        source: MoneySource;
        kind: string;
        cents: number;
        orderId: string | null;
        environment: 'TEST' | 'LIVE' | null;
      }>`
        SELECT j.id AS "transactionId", j.source_type AS source, a.kind, p.delta_cents AS cents,
               COALESCE(pay.order_id, r.order_id, tr.order_id) AS "orderId",
               COALESCE(pay.provider_environment, rp.provider_environment) AS environment
        FROM journal_transactions j
        JOIN journal_postings p ON p.transaction_id = j.id
        JOIN money_accounts a ON a.id = p.account_id
        LEFT JOIN payments pay ON pay.journal_id = j.id
        LEFT JOIN card_refunds r ON r.journal_id = j.id
        LEFT JOIN tender_refunds tr ON tr.journal_id = j.id
        LEFT JOIN payments rp ON rp.id = r.payment_id
        WHERE j.location_id = ${locationId} AND j.business_date = ${date}::date
        ORDER BY j.id, p.position`.execute(this.db)
    ).rows;
    const money: MoneyPosting[] = [];
    const paidToday = new Map<string, number>();
    const refundedToday = new Map<string, number>();
    for (const p of postings) {
      const account = LEDGER_ACCOUNT[p.kind];
      if (account === undefined)
        throw new JournalUnbalancedError(`Ledger account ${p.kind} has no journal account`);
      if (account === 'ORDER') {
        if (p.orderId === null)
          throw new JournalUnbalancedError(
            `Ledger entry ${p.transactionId} moves order money but belongs to no payment`,
          );
        // Clearing is credited when an order is paid: the amount paid is minus the delta.
        // A card refund debits it (M6-T09): what the shop keeps goes down by the refund.
        paidToday.set(p.orderId, (paidToday.get(p.orderId) ?? 0) - p.cents);
        if (p.source === 'CARD_REFUNDED' || p.source === 'TENDER_REFUNDED')
          refundedToday.set(p.orderId, (refundedToday.get(p.orderId) ?? 0) + p.cents);
        continue;
      }
      money.push({
        account:
          account === 'CARD_CLEARING' && p.environment === 'TEST' ? 'CARD_CLEARING_TEST' : account,
        cents: p.cents,
        source: p.source,
        transactionId: p.transactionId,
      });
    }

    // Orders changed in the window, or paid that day.
    const changed = (
      await sql<{ id: string }>`
        SELECT DISTINCT r.order_id AS id
        FROM order_revisions r JOIN orders o ON o.id = r.order_id
        WHERE o.location_id = ${locationId}
          AND r.created_at >= ${start} AND r.created_at < ${end}`.execute(this.db)
    ).rows.map((r) => r.id);
    const ids = [...new Set([...changed, ...paidToday.keys()])].sort();
    if (ids.length === 0 && money.length === 0) return null;

    const [before, after, paidBefore] = await Promise.all([
      this.states(ids, start),
      this.states(ids, end),
      this.paidBefore(locationId, ids, date),
    ]);
    const orders: OrderChange[] = ids.map((id) => {
      const paid = paidBefore.paid.get(id) ?? 0;
      const today = paidToday.get(id) ?? 0;
      const refunded = paidBefore.refunded.get(id) ?? 0;
      return {
        id,
        before: { ...(before.get(id) ?? NOTHING), paidCents: paid, refundedCents: refunded },
        after: {
          ...(after.get(id) ?? NOTHING),
          paidCents: paid + today,
          refundedCents: refunded + (refundedToday.get(id) ?? 0),
        },
      };
    });
    return dailyJournal(date, orders, money);
  }

  /** Each order as of `at`: its newest revision written before then. */
  private async states(
    ids: readonly string[],
    at: Date,
  ): Promise<Map<string, Omit<OrderMoneyState, 'paidCents'>>> {
    if (ids.length === 0) return new Map();
    const rows = (
      await sql<{ id: string; status: string; quote: unknown; day: string | null }>`
        SELECT DISTINCT ON (order_id) order_id AS id,
               snapshot->>'fulfillmentStatus' AS status, snapshot->'quote' AS quote,
               snapshot->>'businessDate' AS day
        FROM order_revisions
        WHERE order_id IN (${sql.join(ids)}) AND created_at < ${at}
        ORDER BY order_id, revision DESC`.execute(this.db)
    ).rows;
    return new Map(
      rows.map((r): [string, Omit<OrderMoneyState, 'paidCents'>] => {
        // Q-79: an order taken for a later day is a sale on the day it is made (when it takes
        // its business date); until then money paid on it is held as a customer credit.
        const counted = r.status !== 'DRAFT' && r.status !== 'CANCELLED' && r.day !== null;
        if (!counted) return [r.id, { counted: false, quote: null }];
        const quote = QuoteResultSchema.parse(r.quote);
        return [r.id, { counted: true, quote: quote.ok ? quote : null }];
      }),
    );
  }

  /**
   * Order amounts kept (paid minus card refunds) and refunded, on business dates before
   * `date`, from the ledger.
   */
  private async paidBefore(
    locationId: string,
    ids: readonly string[],
    date: string,
  ): Promise<{ paid: Map<string, number>; refunded: Map<string, number> }> {
    if (ids.length === 0) return { paid: new Map(), refunded: new Map() };
    const rows = (
      await sql<{ id: string; paid: string; refunded: string }>`
        SELECT src.order_id AS id, -sum(p.delta_cents) AS paid,
               COALESCE(sum(p.delta_cents) FILTER (WHERE src.refund), 0) AS refunded
        FROM (
          SELECT order_id, journal_id, false AS refund FROM payments
            WHERE location_id = ${locationId} AND order_id IN (${sql.join(ids)})
          UNION ALL
          SELECT order_id, journal_id, true AS refund FROM card_refunds
            WHERE location_id = ${locationId} AND order_id IN (${sql.join(ids)}) AND journal_id IS NOT NULL
          UNION ALL
          SELECT order_id, journal_id, true AS refund FROM tender_refunds
            WHERE location_id = ${locationId} AND order_id IN (${sql.join(ids)})
        ) src
        JOIN journal_transactions j ON j.id = src.journal_id
        JOIN journal_postings p ON p.transaction_id = j.id
        JOIN money_accounts a ON a.id = p.account_id AND a.kind = 'ORDER_CLEARING'
        WHERE j.business_date < ${date}::date
        GROUP BY src.order_id`.execute(this.db)
    ).rows;
    return {
      paid: new Map(rows.map((r) => [r.id, Number(r.paid)])),
      refunded: new Map(rows.map((r) => [r.id, Number(r.refunded)])),
    };
  }

  /** Each tax category's name on the newest menu that has it (stable across days). */
  private async taxCategoryNames(locationId: string): Promise<Map<string, string>> {
    const rows = (
      await sql<{ taxCategories: unknown }>`
        SELECT document->'taxCategories' AS "taxCategories"
        FROM menu_versions WHERE location_id = ${locationId}
        ORDER BY version`.execute(this.db)
    ).rows;
    const names = new Map<string, string>();
    for (const row of rows)
      for (const t of TaxCategoryListSchema.parse(row.taxCategories)) names.set(t.id, t.name);
    return names;
  }
}

const TaxCategoryListSchema = TaxCategorySchema.array();

/** Writes begun just before the cutoff have this long to commit before the day is exported. */
export const FINISHED_AFTER_MS = 15 * 60_000;

/** The journal covers finished business days only. */
export class JournalDayOpenError extends Error {
  constructor(
    readonly date: string,
    readonly endsAt: Date,
  ) {
    super(`Business day ${date} is not finished yet`);
    this.name = 'JournalDayOpenError';
  }
}

const NOTHING: Omit<OrderMoneyState, 'paidCents'> = { counted: false, quote: null };
