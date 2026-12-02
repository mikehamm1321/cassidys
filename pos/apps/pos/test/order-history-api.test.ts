import { afterEach, expect, it, vi } from 'vitest';
import { getCustomerOrders } from '../src/api/order-history';
afterEach(() => vi.unstubAllGlobals());
it('preserves the exact opaque history timestamp and binds the request to its customer', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ orders: [], nextCursor: null }), { status: 200 }),
    );
  vi.stubGlobal('fetch', fetch);
  const cursor = {
    createdAt: '2026-11-07T18:00:00.123456Z',
    id: '22222222-2222-4222-8222-222222222222',
  };
  const controller = new AbortController();
  await getCustomerOrders('11111111-1111-4111-8111-111111111111', cursor, controller.signal);
  expect(fetch).toHaveBeenCalledWith(
    '/v1/customers/11111111-1111-4111-8111-111111111111/orders?beforeCreatedAt=2026-11-07T18%3A00%3A00.123456Z&beforeId=22222222-2222-4222-8222-222222222222',
    expect.objectContaining({ method: 'GET', signal: controller.signal }),
  );
});
