import {
  CustomerOrderHistorySchema,
  RepeatPreviewSchema,
  type CustomerOrderCursor,
  type RepeatPreviewRequest,
} from '@cassidys/contracts';
import { request } from './request';

export async function getCustomerOrders(
  customerId: string,
  before?: CustomerOrderCursor | null,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (before) {
    // Keep the hub's microseconds intact; a JS Date would round away cursor precision.
    query.set('beforeCreatedAt', before.createdAt);
    query.set('beforeId', before.id);
  }
  return CustomerOrderHistorySchema.parse(
    await request(
      'GET',
      `/v1/customers/${encodeURIComponent(customerId)}/orders?${query.toString()}`,
      signal ? { signal } : {},
    ),
  );
}

export async function getRepeatPreview(
  orderId: string,
  body: RepeatPreviewRequest,
  signal?: AbortSignal,
) {
  return RepeatPreviewSchema.parse(
    await request('POST', `/v1/orders/${encodeURIComponent(orderId)}/repeat-preview`, {
      body,
      ...(signal ? { signal } : {}),
    }),
  );
}
