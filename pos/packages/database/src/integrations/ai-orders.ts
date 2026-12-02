import type { Db } from '../db';

export interface AiOrderRequestRow {
  orderId: string;
  /** Null: not an integration's order but one from the shop's website (M8-T02). */
  keyId: string | null;
  externalOrderId: string;
  requestHash: string;
  callerName: string | null;
  callerPhone: string | null;
  /** A web delivery's typed address (M8-T06a); absent or null: none. */
  callerAddress?: WebOrderAddress | null;
  /** What the website quoted the customer (web orders); absent or null: not known. */
  quotedTotalCents?: number | null;
}

/** The address a customer typed on the website, as staff read it. */
export interface WebOrderAddress {
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  instructions: string;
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
        caller_address:
          row.callerAddress === undefined || row.callerAddress === null
            ? null
            : JSON.stringify(row.callerAddress),
        quoted_total_cents: row.quotedTotalCents ?? null,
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
  caller_address: unknown;
  quoted_total_cents: number | null;
}): AiOrderRequestRow {
  return {
    orderId: row.order_id,
    keyId: row.key_id,
    externalOrderId: row.external_order_id,
    requestHash: row.request_hash,
    callerName: row.caller_name,
    callerPhone: row.caller_phone,
    callerAddress: asAddress(row.caller_address),
    quotedTotalCents: row.quoted_total_cents,
  };
}

/** Read back defensively: only the six text fields, or nothing. */
function asAddress(value: unknown): WebOrderAddress | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const text = (key: string): string => (typeof v[key] === 'string' ? v[key] : '');
  if (text('line1') === '') return null;
  return {
    line1: text('line1'),
    line2: text('line2'),
    city: text('city'),
    region: text('region'),
    postalCode: text('postalCode'),
    instructions: text('instructions'),
  };
}
