import type {
  Cart,
  FulfillmentAction,
  FulfillmentStatus,
  FulfillmentType,
  OrderEditEvent,
  OrderSnapshot,
  OrderSummary,
  QuoteResult,
} from '@cassidys/contracts';
import { request } from './request';

export type {
  FulfillmentAction,
  FulfillmentStatus,
  FulfillmentType,
  OrderSnapshot,
  OrderSummary,
} from '@cassidys/contracts';

/** What the order-type screen sends; the hub fills in the rest of the fulfillment. */
export interface FulfillmentInput {
  type: FulfillmentType;
  /** ISO 8601 with offset; absent means as soon as possible. */
  scheduledAt?: string;
  tableNumber?: string;
}

const orderPath = (id: string, suffix = ''): string =>
  `/v1/orders/${encodeURIComponent(id)}${suffix}`;

/** POST /v1/orders: an empty COUNTER draft of the chosen type. */
export function createDraftOrder(fulfillment: FulfillmentInput): Promise<OrderSnapshot> {
  return request<OrderSnapshot>('POST', '/v1/orders', {
    idempotent: true,
    body: { channel: 'COUNTER', fulfillment, cart: { lines: [], couponCodes: [] } },
  });
}

export function getOrder(id: string): Promise<OrderSnapshot> {
  return request<OrderSnapshot>('GET', orderPath(id));
}

/**
 * POST /v1/orders/:id/revise: the hub folds the events, re-prices and answers
 * with the new snapshot; a stale `expectedRevision` is a 409 (reload and retry).
 */
export function reviseOrder(
  id: string,
  expectedRevision: number,
  events: readonly OrderEditEvent[],
  overrideId?: string,
): Promise<OrderSnapshot> {
  return request<OrderSnapshot>('POST', orderPath(id, '/revise'), {
    idempotent: true,
    body: { expectedRevision, events, ...(overrideId === undefined ? {} : { overrideId }) },
  });
}

/** POST /v1/orders/:id/submit: the moment of sale; the hub allocates the display number. */
export function submitOrder(id: string, expectedRevision: number): Promise<OrderSnapshot> {
  return request<OrderSnapshot>('POST', orderPath(id, '/submit'), {
    idempotent: true,
    body: { expectedRevision },
  });
}

/** POST /v1/orders/:id/fulfillment: one lifecycle step (FIRE, READY, PICKED_UP, …); the hub enforces the machine. */
export function fulfillmentAction(
  id: string,
  expectedRevision: number,
  action: FulfillmentAction,
): Promise<OrderSnapshot> {
  return request<OrderSnapshot>('POST', orderPath(id, '/fulfillment'), {
    idempotent: true,
    body: { expectedRevision, action },
  });
}

/** FIRE sends an accepted order to the kitchen. */
export function fireOrder(id: string, expectedRevision: number): Promise<OrderSnapshot> {
  return fulfillmentAction(id, expectedRevision, 'FIRE');
}

export interface ListOrdersOptions {
  scheduled?: 'ONLY' | 'NONE';
  /** Empty or absent: every status. */
  statuses?: readonly FulfillmentStatus[] | undefined;
  limit?: number | undefined;
  /** Only this channel: filtered by the hub, before its row limit. */
  channel?: OrderSummary['channel'] | undefined;
}

/** GET /v1/orders: this location's orders, newest change first (the open orders board, M3-T14). */
export async function listOrders(options: ListOrdersOptions = {}): Promise<OrderSummary[]> {
  const params = new URLSearchParams();
  if (options.statuses !== undefined && options.statuses.length > 0) {
    params.set('status', options.statuses.join(','));
  }
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.scheduled) params.set('scheduled', options.scheduled);
  if (options.channel) params.set('channel', options.channel);
  const query = params.toString();
  const res = await request<{ orders: OrderSummary[] }>(
    'GET',
    query === '' ? '/v1/orders' : `/v1/orders?${query}`,
  );
  return res.orders;
}

/** POST /v1/orders/:id/cancel. Discarding a draft needs no special permission; past DRAFT a manager approves. */
export async function cancelOrder(
  id: string,
  expectedRevision: number,
  reason: string,
  overrideId?: string,
): Promise<void> {
  await request<OrderSnapshot>('POST', orderPath(id, '/cancel'), {
    idempotent: true,
    body: { expectedRevision, reason, ...(overrideId === undefined ? {} : { overrideId }) },
  });
}

/** POST /v1/orders/quote: price a cart without saving it (the pizza builder's live price). */
export function quoteCart(cart: Cart, fulfillmentType: FulfillmentType): Promise<QuoteResult> {
  return request<QuoteResult>('POST', '/v1/orders/quote', {
    body: {
      cart,
      context: { at: new Date().toISOString(), channel: 'COUNTER', fulfillmentType },
    },
  });
}
