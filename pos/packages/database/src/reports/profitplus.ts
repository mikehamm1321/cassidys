import { sql } from 'kysely';
import { MenuDocumentSchema, OrderSnapshotSchema, type MenuDocument } from '@cassidys/contracts';
import { profitPlusRows, type ProfitPlusOrder, type ProfitPlusRow } from '@cassidys/domain';
import type { Db } from '../db';
import { businessDates } from './dates';

/**
 * M9-T06 (Q-13): the sales ProfitPlus needs for usage, from each counted order's latest
 * saved cart and prices (the order's newest revision) and the menu version it was priced
 * on. Counted as in the sales reports: business date in range, not a draft, not cancelled.
 * One business day is read at a time, so a long range never holds every order at once.
 */
export class ProfitPlusExportStore {
  constructor(private readonly db: Db) {}

  async rows(locationId: string, range: { from: string; to: string }): Promise<ProfitPlusRow[]> {
    const menus = new Map<string, Pick<MenuDocument, 'items' | 'modifiers'>>();
    const out: ProfitPlusRow[] = [];
    for (const date of businessDates(range.from, range.to)) {
      const found = (
        await sql<{ menuVersionId: string; snapshot: unknown; status: string }>`
          SELECT o.menu_version_id AS "menuVersionId", r.snapshot,
                 o.fulfillment_status AS status
          FROM orders o
          CROSS JOIN LATERAL (
            SELECT snapshot FROM order_revisions
            WHERE order_id = o.id ORDER BY revision DESC LIMIT 1
          ) r
          WHERE o.location_id = ${locationId}
            AND o.business_date = ${date}::date
            AND (
              o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
              -- R-06: cancelled after the kitchen got it: made, so it is waste.
              OR (o.fulfillment_status = 'CANCELLED' AND EXISTS (
                SELECT 1 FROM order_events e
                WHERE e.order_id = o.id AND e.type = 'OrderFired'))
            )
          ORDER BY o.id`.execute(this.db)
      ).rows;
      const orders: ProfitPlusOrder[] = [];
      for (const row of found) {
        const snapshot = OrderSnapshotSchema.parse(row.snapshot);
        if (!snapshot.quote.ok) continue; // A sent order is always priced; defensive.
        orders.push({
          businessDate: date,
          cart: snapshot.cart,
          quote: snapshot.quote,
          menu: await this.menu(row.menuVersionId, menus),
          waste: row.status === 'CANCELLED',
        });
      }
      out.push(...profitPlusRows(orders));
    }
    return out;
  }

  private async menu(
    id: string,
    cache: Map<string, Pick<MenuDocument, 'items' | 'modifiers'>>,
  ): Promise<Pick<MenuDocument, 'items' | 'modifiers'>> {
    const seen = cache.get(id);
    if (seen !== undefined) return seen;
    const row = await this.db
      .selectFrom('menu_versions')
      .select('document')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const doc = MenuDocumentSchema.parse(row.document);
    const names = { items: doc.items, modifiers: doc.modifiers };
    cache.set(id, names);
    return names;
  }
}
