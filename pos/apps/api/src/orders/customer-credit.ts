import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { sql, TenderStore } from '@cassidys/database';

/**
 * ADR-0019: what the order routes do about payments by customer credit. Both read or call
 * only what the payment record already has; the rules are in
 * docs/specifications/CUSTOMER_CREDITS.md sections 2 and 5.
 */

/** Who cancelled: the return is made in their name (no further PIN). */
export interface CreditReturnActor {
  employeeId: string;
  deviceId: string;
}

/**
 * Right after a cancel is committed (before the sale, after it, or from a delivery's failed
 * run; also when a replayed request finds it already saved), every payment by customer
 * credit still standing on the order goes back on the customer's file, through the payment
 * record's own undo (`returnCreditAfterCancel`). It never fails the cancel: a credit that
 * could not be put back stays on the order's Payment sheet and holds the day's close like any
 * money on a cancelled order. Only how many and what kind of failure is logged, never the
 * order or the customer. Answers how many payments went back.
 */
export async function returnCustomerCreditAfterCancel(
  app: FastifyInstance,
  log: FastifyBaseLogger,
  orderId: string,
  actor: CreditReturnActor,
): Promise<number> {
  const db = app.db;
  if (db === undefined) return 0;
  try {
    const out = await new TenderStore(db, app.clock, app.idGen).returnCreditAfterCancel(
      app.locationId,
      orderId,
      actor,
    );
    if (out.failed.length > 0)
      log.warn(
        { failed: out.failed.length, reasons: [...new Set(out.failed.map((f) => f.reason))] },
        'customer credit was not put back after the cancel',
      );
    return out.returned.length;
  } catch (error) {
    log.warn(
      { reason: error instanceof Error ? error.name : 'ERROR' },
      'customer credit was not put back after the cancel',
    );
    return 0;
  }
}

/**
 * Note 5 (owner, 2026-11-25): right after an order is cancelled before it left the shop, the
 * Cash and Credit recorded on it at the counter are taken back by the hub itself
 * (`returnMoneyAfterCancel`), so no payment record is left to undo by hand. Never fails the
 * cancel: what could not be taken back stays on the order's Payment sheet, as before. Only
 * how many and what kind of failure is logged. Answers how many payments went back.
 */
export async function returnCounterMoneyAfterCancel(
  app: FastifyInstance,
  log: FastifyBaseLogger,
  orderId: string,
  actor: CreditReturnActor,
): Promise<number> {
  const db = app.db;
  if (db === undefined) return 0;
  try {
    const out = await new TenderStore(db, app.clock, app.idGen).returnMoneyAfterCancel(
      app.locationId,
      orderId,
      actor,
    );
    if (out.failed.length > 0)
      log.warn(
        { failed: out.failed.length, reasons: [...new Set(out.failed.map((f) => f.reason))] },
        'a payment was not taken back after the cancel',
      );
    return out.returned.length;
  } catch (error) {
    log.warn(
      { reason: error instanceof Error ? error.name : 'ERROR' },
      'a payment was not taken back after the cancel',
    );
    return 0;
  }
}

/**
 * Whether a payment by customer credit stands on the order: one that is not itself a
 * reversal and has not been reversed. While one does, the order keeps its customer (409
 * `CUSTOMER_CREDIT_IN_USE`). Read-only; a payment recorded after this read moves the order's
 * revision on, so the change it would have refused is refused as stale instead.
 */
export async function customerCreditStands(
  app: FastifyInstance,
  orderId: string,
): Promise<boolean> {
  const db = app.db;
  if (db === undefined) return false;
  const standing = await db
    .selectFrom('payments as p')
    .select('p.id')
    .where('p.location_id', '=', app.locationId)
    .where('p.order_id', '=', orderId)
    .where('p.tender_type', '=', 'CUSTOMER_CREDIT')
    .where('p.reverses_payment_id', 'is', null)
    .where(sql<boolean>`NOT EXISTS(SELECT 1 FROM payments r WHERE r.reverses_payment_id = p.id)`)
    .limit(1)
    .executeTakeFirst();
  return standing !== undefined;
}
