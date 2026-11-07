import type { FulfillmentType, OrderSnapshot } from '@cassidys/contracts';
import { request } from './request';

export type { FulfillmentType } from '@cassidys/contracts';

/** What the order-type screen sends; the hub fills in the rest of the fulfillment. */
export interface FulfillmentInput {
  type: FulfillmentType;
  /** ISO 8601 with offset; absent means as soon as possible. */
  scheduledAt?: string;
  tableNumber?: string;
}

/** The slice of the OrderSnapshot the shell needs. M3-T07 works with the full snapshot. */
export interface DraftOrder {
  id: string;
  revision: number;
  fulfillment: FulfillmentInput;
  displayNumber: number | null;
  /** From the hub's quote; shown, never computed here (ADR-0004). */
  totalCents: number;
}

function toDraft(snapshot: OrderSnapshot): DraftOrder {
  const fulfillment: FulfillmentInput = { type: snapshot.fulfillment.type };
  if (snapshot.fulfillment.scheduledAt !== undefined)
    fulfillment.scheduledAt = snapshot.fulfillment.scheduledAt;
  if (snapshot.fulfillment.tableNumber !== undefined)
    fulfillment.tableNumber = snapshot.fulfillment.tableNumber;
  return {
    id: snapshot.id,
    revision: snapshot.revision,
    fulfillment,
    displayNumber: snapshot.displayNumber,
    totalCents: snapshot.quote.totalCents,
  };
}

/** POST /v1/orders: an empty COUNTER draft of the chosen type. */
export async function createDraftOrder(fulfillment: FulfillmentInput): Promise<DraftOrder> {
  const snapshot = await request<OrderSnapshot>('POST', '/v1/orders', {
    idempotent: true,
    body: { channel: 'COUNTER', fulfillment, cart: { lines: [], couponCodes: [] } },
  });
  return toDraft(snapshot);
}

/** POST /v1/orders/:id/cancel. Discarding a draft needs no special permission. */
export async function cancelOrder(
  id: string,
  expectedRevision: number,
  reason: string,
): Promise<void> {
  await request<OrderSnapshot>('POST', `/v1/orders/${encodeURIComponent(id)}/cancel`, {
    idempotent: true,
    body: { expectedRevision, reason },
  });
}
