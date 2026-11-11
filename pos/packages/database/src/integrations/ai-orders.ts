import type { Db } from '../db';

export interface AiOrderRequestRow {
  orderId: string;
  /** Null: not an integration's order but one from the shop's website (M8-T02). */
  keyId: string | null;
  externalOrderId: string;
  requestHash: string;
  callerName: string | null;
  callerPhone: string | null;
}

/**
 * The AI phone order behind a hub order (M7-T03b): which key sent it, the agent's id,
 * the request hash and the caller's details (kept out of order notes and events).
 */
export class AiOrderRequestStore {
  constructor(private readonly db: Db) {}

  /** Record once; a second record for the same order or (key, external id) keeps the first. */
  async record(locationId: string, row: AiOrderRequestRow, now: Date): Promise<void> {
    await this.db
      .insertInto('ai_order_requests')
      .values({
        order_id: row.orderId,
        location_id: locationId,
        key_id: row.keyId,
        external_order_id: row.externalOrderId,
        request_hash: row.requestHash,
        caller_name: row.callerName,
        caller_phone: row.callerPhone,
        created_at: now,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  async byOrderId(locationId: string, orderId: string): Promise<AiOrderRequestRow | undefined> {
    const row = await this.db
      .selectFrom('ai_order_requests')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('order_id', '=', orderId)
      .executeTakeFirst();
    return row === undefined ? undefined : toRow(row);
  }

  async byExternalId(
    locationId: string,
    keyId: string,
    externalOrderId: string,
  ): Promise<AiOrderRequestRow | undefined> {
    const row = await this.db
      .selectFrom('ai_order_requests')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('key_id', '=', keyId)
      .where('external_order_id', '=', externalOrderId)
      .executeTakeFirst();
    return row === undefined ? undefined : toRow(row);
  }
}

function toRow(row: {
  order_id: string;
  key_id: string | null;
  external_order_id: string;
  request_hash: string;
  caller_name: string | null;
  caller_phone: string | null;
}): AiOrderRequestRow {
  return {
    orderId: row.order_id,
    keyId: row.key_id,
    externalOrderId: row.external_order_id,
    requestHash: row.request_hash,
    callerName: row.caller_name,
    callerPhone: row.caller_phone,
  };
}
