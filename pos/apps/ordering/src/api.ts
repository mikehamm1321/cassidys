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
  /** M8-T07b: the shop can text a customer about their order right now. Absent: it cannot. */
  texts?: boolean;
  /** The menu the shop has now; a different one than the page holds means: read it again. */
  menuVersionId?: string | null;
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
export const getMenu = (): Promise<{ versionId: string; timeZone?: string; document: Menu }> =>
  call('GET', '/v1/menu');
/**
 * Priced for pickup, or for delivery to the area the customer chose; for the time chosen
 * (ISO) when it is an order for later, so a closed shop still prices tomorrow's order.
 */
export const getQuote = (cart: Cart, zoneId?: string, scheduledAt?: string): Promise<QuoteResult> =>
  call('POST', '/v1/quote', {
    cart,
    ...(zoneId === undefined
      ? { fulfillmentType: 'PICKUP' }
      : { fulfillmentType: 'DELIVERY', deliveryZoneId: zoneId }),
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
  });

export interface DeliveryAddress {
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  instructions: string;
}

export interface Checkout {
  cart: Cart;
  name: string;
  phone: string;
  note: string;
  expectedTotalCents: number;
  /** A delivery: the area chosen and where to. Absent: pickup. */
  delivery?: { zoneId: string; address: DeliveryAddress };
  /** Wanted at this time (ISO); absent: as soon as possible. */
  scheduledAt?: string;
  /** M8-T07b: the customer ticked "Text me when the shop accepts or cancels my order". Absent: they did not. */
  textOptIn?: true;
}
/** `key` identifies one press of Place order: sending it again never orders twice. */
export const placeOrder = (checkout: Checkout, key: string): Promise<OnlineOrderPlaced> => {
  const note = checkout.note.trim();
  return call(
    'POST',
    '/v1/orders',
    {
      cart: checkout.cart,
      fulfillment: {
        type: checkout.delivery === undefined ? 'PICKUP' : 'DELIVERY',
        ...(checkout.delivery === undefined ? {} : { deliveryZoneId: checkout.delivery.zoneId }),
        ...(checkout.scheduledAt === undefined ? {} : { scheduledAt: checkout.scheduledAt }),
        ...(note === '' ? {} : { note: note.slice(0, 500) }),
      },
      customer: { name: checkout.name.trim(), phone: checkout.phone },
      ...(checkout.delivery === undefined ? {} : { address: checkout.delivery.address }),
      payment: checkout.delivery === undefined ? 'AT_PICKUP' : 'TO_DRIVER',
      ...(checkout.textOptIn === true ? { textOptIn: true } : {}),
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
