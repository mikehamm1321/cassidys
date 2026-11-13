import { sql, type Transaction } from 'kysely';
import {
  CUSTOMERS_REPORT_LAPSED_LOOKBACK_DAYS,
  CUSTOMERS_REPORT_LAPSED_MIN_DAYS,
  CUSTOMERS_REPORT_LIST_SIZE,
  CustomersReportSchema,
  type CustomersReport,
  type CustomersReportQuery,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Database } from '../schema';
import { compareCustomers, previousRangeOf } from './compare';

type Trx = Transaction<Database>;

const DAY_MS = 86_400_000;

/**
 * Wave 10: the customers report. Strictly read-only: one repeatable-read, read-only
 * snapshot, SELECTs only, no audit row (the neighbouring customer search and profile reads
 * are not audited either), nothing logged.
 *
 * Counted orders are exactly the sales report's (SalesReportStore): this location, a
 * business date, not DRAFT or CANCELLED; net = subtotal − discounts, before tax and fees.
 * A customer is known only through orders.customer_id with a customer record of this
 * location that was never erased; every other counted order is "no customer on the order".
 * Nobody is matched by phone or name. Erasure deletes the record and clears the link, so an
 * erased customer's orders fall to "no customer" on their own; the privacy_erasures check
 * keeps that true even if a link survived.
 */
export class CustomersReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: CustomersReportQuery,
    generatedAt: Date,
  ): Promise<CustomersReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const report = await this.read(trx, locationId, range, generatedAt);
        // Wave 16 (w53): the headline figures against the days before, in the same snapshot.
        const previous = previousRangeOf(range);
        const before = await this.read(trx, locationId, previous, generatedAt);
        return { ...report, comparison: compareCustomers(report, before, previous) };
      });
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: CustomersReportQuery,
    generatedAt: Date,
  ): Promise<CustomersReport> {
    const { from, to } = range;
    const n = (v: string | number | null | undefined): number => Number(v ?? 0);
    // Every counted order of this location, with its known customer (or null).
    const counted = sql`
      SELECT o.id, o.business_date, o.subtotal_cents - o.discount_cents AS net,
             k.id AS customer_id, k.name
      FROM orders o
      LEFT JOIN customers k
        ON k.id = o.customer_id AND k.location_id = o.location_id
        AND NOT EXISTS (
          SELECT 1 FROM privacy_erasures e
          WHERE e.location_id = o.location_id AND e.customer_id = k.id)
      WHERE o.location_id = ${locationId}
        AND o.business_date IS NOT NULL
        AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')`;

    const [split] = (
      await sql<{
        knownOrders: string;
        knownNet: string | null;
        otherOrders: string;
        otherNet: string | null;
      }>`
        WITH c AS (${counted})
        SELECT count(*) FILTER (WHERE customer_id IS NOT NULL) AS "knownOrders",
               sum(net) FILTER (WHERE customer_id IS NOT NULL) AS "knownNet",
               count(*) FILTER (WHERE customer_id IS NULL) AS "otherOrders",
               sum(net) FILTER (WHERE customer_id IS NULL) AS "otherNet"
        FROM c
        WHERE business_date BETWEEN ${from}::date AND ${to}::date`.execute(trx)
    ).rows;

    // One row per known customer who ordered in the range.
    const people = (
      await sql<{
        customerId: string;
        name: string;
        orders: string;
        net: string | null;
        last: string;
        returning: boolean;
      }>`
        WITH c AS (${counted}),
        r AS (
          SELECT customer_id, min(name) AS name, count(*) AS orders, sum(net) AS net,
                 max(business_date)::text AS last
          FROM c
          WHERE customer_id IS NOT NULL
            AND business_date BETWEEN ${from}::date AND ${to}::date
          GROUP BY customer_id)
        SELECT r.customer_id AS "customerId", r.name, r.orders, r.net, r.last,
               EXISTS (
                 SELECT 1 FROM c b
                 WHERE b.customer_id = r.customer_id AND b.business_date < ${from}::date
               ) AS returning
        FROM r
        ORDER BY coalesce(r.net, 0) DESC, r.name, r.customer_id`.execute(trx)
    ).rows;

    const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    let lapsed: CustomersReport['lapsed'] = null;
    if (days >= CUSTOMERS_REPORT_LAPSED_MIN_DAYS) {
      const rows = (
        await sql<{
          customerId: string;
          name: string;
          orders: string;
          last: string;
          total: string;
        }>`
          WITH c AS (${counted}),
          b AS (
            SELECT customer_id, min(name) AS name, count(*) AS orders,
                   coalesce(sum(net), 0) AS net, max(business_date)::text AS last
            FROM c
            WHERE customer_id IS NOT NULL
              AND business_date BETWEEN ${from}::date - ${CUSTOMERS_REPORT_LAPSED_LOOKBACK_DAYS}::int
                                    AND ${from}::date - 1
            GROUP BY customer_id
            HAVING count(*) >= 2),
          l AS (
            SELECT b.* FROM b
            WHERE NOT EXISTS (
              SELECT 1 FROM c
              WHERE c.customer_id = b.customer_id
                AND c.business_date BETWEEN ${from}::date AND ${to}::date))
          SELECT customer_id AS "customerId", name, orders, last,
                 count(*) OVER () AS total
          FROM l
          ORDER BY net DESC, name, customer_id
          LIMIT ${CUSTOMERS_REPORT_LIST_SIZE}`.execute(trx)
      ).rows;
      lapsed = {
        count: n(rows[0]?.total),
        customers: rows.map((r) => ({
          customerId: r.customerId,
          name: r.name,
          ordersBefore: n(r.orders),
          lastOrderDate: r.last,
        })),
      };
    }

    const knownOrders = n(split?.knownOrders);
    const knownNetCents = n(split?.knownNet);
    const otherOrders = n(split?.otherOrders);
    const otherNetCents = n(split?.otherNet);
    const customers = people.length;
    const returningCustomers = people.filter((p) => p.returning).length;
    const ratio = (num: number, den: number, scale: number): number | null =>
      den === 0 ? null : Math.round((num * scale) / den);
    const frequency = { once: 0, twice: 0, threeToFour: 0, fivePlus: 0 };
    for (const p of people) {
      const orders = n(p.orders);
      if (orders === 1) frequency.once += 1;
      else if (orders === 2) frequency.twice += 1;
      else if (orders <= 4) frequency.threeToFour += 1;
      else frequency.fivePlus += 1;
    }

    return CustomersReportSchema.parse({
      from,
      to,
      generatedAt: generatedAt.toISOString(),
      summary: {
        knownOrders,
        knownNetCents,
        otherOrders,
        otherNetCents,
        customers,
        newCustomers: customers - returningCustomers,
        returningCustomers,
        repeatRateBps: ratio(returningCustomers, customers, 10_000),
        ordersPerCustomerHundredths: ratio(knownOrders, customers, 100),
        knownAverageCents: ratio(knownNetCents, knownOrders, 1),
        otherAverageCents: ratio(otherNetCents, otherOrders, 1),
      },
      top: people.slice(0, CUSTOMERS_REPORT_LIST_SIZE).map((p) => ({
        customerId: p.customerId,
        name: p.name,
        orders: n(p.orders),
        netCents: n(p.net),
        lastOrderDate: p.last,
      })),
      frequency,
      lapsed,
    });
  }
}
