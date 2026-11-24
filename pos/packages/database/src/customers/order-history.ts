import {
  CustomerOrderHistorySchema,
  OrderSnapshotSchema,
  type CustomerOrderCursor,
  type CustomerOrderHistory,
} from '@cassidys/contracts';
import type { Db } from '../db';
import { sql } from 'kysely';

/** Submitted history only, with keyset pagination stable across equal creation timestamps. */
export class CustomerOrderHistoryStore {
  constructor(private readonly db: Db) {}
  async list(
    locationId: string,
    customerId: string,
    limit: number,
    before?: CustomerOrderCursor,
  ): Promise<CustomerOrderHistory> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new Error('Invalid history limit');
    let query = this.db
      .selectFrom('orders as o')
      .innerJoin('order_revisions as r', (join) =>
        join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
      )
      .select('r.snapshot')
      .select('o.id')
      // Cursor uses the sort key, preserving PostgreSQL microseconds instead of JS Date rounding.
      .select(
        sql<string>`to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'cursor_created_at',
        ),
      )
      .where('o.location_id', '=', locationId)
      .where('o.customer_id', '=', customerId)
      // Sent orders: an order taken ahead has no number until its day (Q-79) but is history.
      .where(
        sql<boolean>`(o.display_number IS NOT NULL OR r.snapshot->>'submittedAt' IS NOT NULL)`,
      );
    if (before)
      query = query.where((eb) =>
        eb.or([
          eb('o.created_at', '<', sql<Date>`${before.createdAt}::timestamptz`),
          eb.and([
            eb('o.created_at', '=', sql<Date>`${before.createdAt}::timestamptz`),
            eb('o.id', '<', before.id),
          ]),
        ]),
      );
    const rows = await query
      .orderBy('o.created_at', 'desc')
      .orderBy('o.id', 'desc')
      .limit(limit + 1)
      .execute();
    const snapshots = rows.slice(0, limit).map((row) => OrderSnapshotSchema.parse(row.snapshot));
    const last = rows.slice(0, limit).at(-1);
    return CustomerOrderHistorySchema.parse({
      orders: snapshots.map((order) => {
        if (!order.quote.ok) throw new Error('Submitted history requires a priced order');
        return {
          id: order.id,
          revision: order.revision,
          displayNumber: order.displayNumber,
          businessDate: order.businessDate,
          createdAt: order.createdAt,
          submittedAt: order.submittedAt,
          scheduledAt: order.fulfillment.scheduledAt ?? null,
          fulfillmentType: order.fulfillment.type,
          fulfillmentStatus: order.fulfillmentStatus,
          totalCents: order.quote.totalCents,
          lines: order.quote.lines.map((line) => ({
            name: line.itemName,
            variant: line.variantName,
            quantity: line.quantity,
          })),
        };
      }),
      nextCursor:
        rows.length > limit && last ? { createdAt: last.cursor_created_at, id: last.id } : null,
    });
  }
}
