import { sql } from 'kysely';
import {
  TenderCorrectionListQuerySchema,
  TenderCorrectionPageSchema,
  type TenderCorrectionPage,
} from '@cassidys/contracts';
import { businessDate } from '@cassidys/domain';
import type { Db } from '../db';
import { DailyCloseError } from '../reports/daily-close';

/** Bounded lookup by the original payment's business date; no 200-order board ceiling. */
export class TenderCorrectionListStore {
  constructor(private readonly db: Db) {}
  async list(locationId: string, raw: unknown, now: Date): Promise<TenderCorrectionPage> {
    const query = TenderCorrectionListQuerySchema.parse(raw);
    const location = await this.db
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirst();
    if (!location) throw new DailyCloseError('LOCATION_NOT_FOUND');
    const today = businessDate(now, location.timezone, location.business_day_cutoff),
      date = query.date ?? today;
    if (date > today) throw new DailyCloseError('FUTURE_DAY');
    const rows = await sql<{
      paymentId: string;
      orderId: string;
      orderRevision: number;
      displayNumber: number | null;
      amountCents: number;
      originalTender: 'CASH' | 'CREDIT';
      tender: 'CASH' | 'CREDIT';
      recordedAt: Date;
    }>`
      SELECT p.id AS "paymentId",p.order_id AS "orderId",o.revision AS "orderRevision",o.display_number AS "displayNumber",
        p.amount_cents AS "amountCents",p.captured_at AS "recordedAt",
        CASE WHEN p.tender_type='CASH' THEN 'CASH' ELSE 'CREDIT' END AS "originalTender",
        COALESCE((SELECT c.to_tender FROM tender_corrections c WHERE c.payment_id=p.id
          ORDER BY c.order_revision DESC LIMIT 1),CASE WHEN p.tender_type='CASH' THEN 'CASH' ELSE 'CREDIT' END) AS tender
      FROM payments p JOIN orders o ON o.id=p.order_id JOIN journal_transactions j ON j.id=p.journal_id
      WHERE p.location_id=${locationId} AND j.business_date=${date}::date
        AND o.fulfillment_status='COMPLETED' AND o.payment_status='PAID' AND o.fulfillment_type<>'DELIVERY'
        AND p.shift_id IS NULL AND p.tender_type IN ('CASH','CARD_EXTERNAL') AND p.amount_cents>0
        AND p.tip_cents=0 AND p.reverses_payment_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM payments r WHERE r.reverses_payment_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM card_refunds r WHERE r.payment_id=p.id)
        AND (${query.after ?? null}::uuid IS NULL OR p.id>${query.after ?? null}::uuid)
      ORDER BY p.id LIMIT 51`.execute(this.db);
    const page = rows.rows.slice(0, 50);
    return TenderCorrectionPageSchema.parse({
      businessDate: date,
      payments: page.map((r) => ({ ...r, recordedAt: new Date(r.recordedAt).toISOString() })),
      nextCursor: rows.rows.length > 50 ? (page.at(-1)?.paymentId ?? null) : null,
    });
  }
}
