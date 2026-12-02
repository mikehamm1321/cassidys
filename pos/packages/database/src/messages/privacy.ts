import type { CustomerMessageExportEntry } from '@cassidys/contracts';
import type { Db } from '../db';

/**
 * M8-T07 order texts in the customer privacy tools (docs/security/PRIVACY.md): a queue row
 * holds a phone number and a body, so the export lists it, erasure clears it and the
 * retention sweep deletes it.
 */

/**
 * Rows sent or queued to any of these numbers or on the customer's own orders, for the
 * customer's data export: the same rows erasure clears (`eraseCustomerMessagesFor`).
 */
export async function customerMessagesExportFor(
  db: Db,
  locationId: string,
  phones: readonly string[],
  orderIds: readonly string[] = [],
): Promise<CustomerMessageExportEntry[]> {
  if (phones.length === 0 && orderIds.length === 0) return [];
  const rows = await db
    .selectFrom('customer_messages')
    .select(['order_id', 'kind', 'phone', 'body', 'status', 'queued_at', 'sent_at'])
    .where('location_id', '=', locationId)
    .where((eb) =>
      eb.or([
        ...(phones.length > 0 ? [eb('phone', 'in', phones)] : []),
        ...(orderIds.length > 0 ? [eb('order_id', 'in', orderIds)] : []),
      ]),
    )
    .orderBy('queued_at')
    .orderBy('id')
    .execute();
  return rows.map((r) => ({
    orderId: r.order_id,
    kind: r.kind,
    phone: r.phone,
    body: r.body,
    status: r.status,
    queuedAt: r.queued_at.toISOString(),
    sentAt: r.sent_at === null ? null : r.sent_at.toISOString(),
  }));
}

/**
 * Erasure: clear the number and the text of every row to the customer's numbers or on their
 * own orders. One not sent yet is never sent (FAILED, code ERASED); a sender still holding it
 * loses its claim, so its late mark changes nothing. The row stays, so the order is still not
 * texted twice. Returns how many rows were cleared.
 */
export async function eraseCustomerMessagesFor(
  db: Db,
  locationId: string,
  phones: readonly string[],
  orderIds: readonly string[],
  now: Date,
): Promise<number> {
  if (phones.length === 0 && orderIds.length === 0) return 0;
  const r = await db
    .updateTable('customer_messages')
    .set((eb) => ({
      phone: null,
      body: null,
      status: eb
        .case()
        .when('status', 'in', ['QUEUED', 'SENDING'])
        .then('FAILED' as const)
        .else(eb.ref('status'))
        .end(),
      error_code: eb
        .case()
        .when('status', 'in', ['QUEUED', 'SENDING'])
        .then('ERASED')
        .else(eb.ref('error_code'))
        .end(),
      locked_by: null,
      locked_at: null,
      updated_at: now,
    }))
    .where('location_id', '=', locationId)
    .where((eb) =>
      eb.or([
        ...(phones.length > 0 ? [eb('phone', 'in', phones)] : []),
        ...(orderIds.length > 0 ? [eb('order_id', 'in', orderIds)] : []),
      ]),
    )
    .where((eb) => eb.or([eb('phone', 'is not', null), eb('body', 'is not', null)]))
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/** Retention: rows queued more than `days` ago are deleted, whatever became of them. */
export async function sweepCustomerMessages(db: Db, now: Date, days: number): Promise<number> {
  if (!Number.isInteger(days) || days < 1) throw new Error('messageRetentionDays must be ≥ 1');
  const r = await db
    .deleteFrom('customer_messages')
    .where('queued_at', '<', new Date(now.getTime() - days * 86_400_000))
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}
