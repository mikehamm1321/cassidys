import type {
  CartLine,
  OnlineOrderPlaced,
  OnlineOrderStatusView,
  PricingError,
  QuoteResult,
} from '@cassidys/contracts';
import type { Menu } from './menuView';

/**
 * The storefront's calls to the ordering service (same origin). The service decides
 * everything that matters: whether the shop is open, every price, whether an order is taken.
 */
export interface StoreInfo {
  name: string | null;
  phone: string | null;
  accepting: boolean;
  reason: 'OK' | 'NO_MENU' | 'HUB_SILENT' | 'PAUSED';
  delivery: boolean;
}

export interface Cart {
  lines: CartLine[];
  couponCodes: string[];
  declinedComplimentary: string[];
}

/** A refusal the service gave on purpose, with words for the customer. */
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  let res: Response;
  // A request that hangs is a request that failed: the customer gets the button back.
  const giveUp = new AbortController();
  const timer = setTimeout(() => {
    giveUp.abort();
  }, TIMEOUT_MS);
  try {
    res = await fetch(path, {
      method,
      signal: giveUp.signal,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ServiceError(0, 'OFFLINE', 'We could not reach the shop. Check your connection.');
  } finally {
    clearTimeout(timer);
  }
  const data = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string; details?: unknown };
  };
  if (!res.ok)
    throw new ServiceError(
      res.status,
      data.error?.code ?? 'UNKNOWN',
      data.error?.message ?? 'Something went wrong. Please try again.',
      data.error?.details,
    );
  return data as T;
}

export const getStore = (): Promise<StoreInfo> => call('GET', '/v1/store');
export const getMenu = (): Promise<{ versionId: string; document: Menu }> =>
  call('GET', '/v1/menu');
export const getQuote = (cart: Cart): Promise<QuoteResult> =>
  call('POST', '/v1/quote', { cart, fulfillmentType: 'PICKUP' });

export interface Checkout {
  cart: Cart;
  name: string;
  phone: string;
  note: string;
  expectedTotalCents: number;
}
/** `key` identifies one press of Place order: sending it again never orders twice. */
export const placeOrder = (checkout: Checkout, key: string): Promise<OnlineOrderPlaced> => {
  const note = checkout.note.trim();
  return call(
    'POST',
    '/v1/orders',
    {
      cart: checkout.cart,
      fulfillment: { type: 'PICKUP', ...(note === '' ? {} : { note: note.slice(0, 500) }) },
      customer: { name: checkout.name.trim(), phone: checkout.phone },
      payment: 'AT_PICKUP',
      expectedTotalCents: checkout.expectedTotalCents,
    },
    { 'idempotency-key': key },
  );
};
export const getOrder = (orderId: string, token: string): Promise<OnlineOrderStatusView> =>
  call('GET', `/v1/orders/${encodeURIComponent(orderId)}`, undefined, { 'x-order-token': token });

/** The engine's reasons when a cart cannot be priced, from a quote or a refused order. */
export const errorsOf = (error: unknown): PricingError[] =>
  error instanceof ServiceError &&
  typeof error.details === 'object' &&
  error.details !== null &&
  Array.isArray((error.details as { errors?: unknown }).errors)
    ? (error.details as { errors: PricingError[] }).errors
    : [];
