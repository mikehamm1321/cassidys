import { MENU_CHANGED_EVENT, type WsEvent } from '@cassidys/contracts';
import { RealtimeClient, type WebSocketFactory } from '@cassidys/realtime';
import { request } from './request';

/** What the hub puts on `orders.<locationId>` for order.created / order.revised. */
export interface OrderFeedPayload {
  orderId: string;
  revision: number;
  fulfillmentStatus: string;
  totalCents: number | null;
  displayNumber: number | null;
  /**
   * The order's channel, only when the event says (`COUNTER`, `AI_PHONE`, `WEB`, ...).
   * Today's hub does not send it; absent means "could be any".
   */
  channel?: string;
}

export interface OrdersFeedOptions {
  locationId: string;
  onEvent: (event: WsEvent, payload: OrderFeedPayload) => void;
  /**
   * Events may have been missed: the socket came back after a drop (Wi-Fi blip, hub
   * restart), or the hub said to resync (a gap, a new epoch). Refetch over REST.
   */
  onResync?: () => void;
  onStatus?: (status: 'idle' | 'connecting' | 'open' | 'closed') => void;
  /** Tests inject a fake socket. */
  createSocket?: WebSocketFactory;
  /** Base for the socket URL; defaults to this page's origin. */
  origin?: string;
}

function socketUrl(origin: string, path: string): string {
  const base = new URL(origin);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  base.pathname = path;
  base.search = '';
  return base.toString();
}

/** Mint a single-use ticket (POST /v1/auth/ws-ticket) and turn it into the socket URL. */
async function ticketedUrl(origin: string): Promise<string> {
  const res = await request<{ ticket: string; path: string }>('POST', '/v1/auth/ws-ticket');
  const url = socketUrl(origin, '/v1/ws');
  return `${url}?ticket=${encodeURIComponent(res.ticket)}`;
}

/**
 * Live order updates for this location (M3-T12). Every (re)connection fetches
 * a fresh ticket; the payload is small, so screens refetch the order they
 * care about over REST when its revision moved on.
 */
export function openOrdersFeed(options: OrdersFeedOptions): RealtimeClient {
  const origin = options.origin ?? window.location.origin;
  // The first connection follows a fresh load; every later one may have missed events.
  let openedBefore = false;
  const client = new RealtimeClient({
    url: () => ticketedUrl(origin),
    reconnect: true,
    ...(options.createSocket === undefined ? {} : { createSocket: options.createSocket }),
    onStatus: (status) => {
      options.onStatus?.(status);
      if (status !== 'open') return;
      if (openedBefore) options.onResync?.();
      openedBefore = true;
    },
    onResync: () => {
      options.onResync?.();
    },
  });
  client.subscribe(`orders.${options.locationId}`, (event) => {
    const payload = event.payload as Partial<OrderFeedPayload> | undefined;
    if (payload === undefined || typeof payload.orderId !== 'string') return;
    options.onEvent(event, {
      orderId: payload.orderId,
      revision: typeof payload.revision === 'number' ? payload.revision : 0,
      fulfillmentStatus:
        typeof payload.fulfillmentStatus === 'string' ? payload.fulfillmentStatus : 'UNKNOWN',
      totalCents: typeof payload.totalCents === 'number' ? payload.totalCents : null,
      displayNumber: typeof payload.displayNumber === 'number' ? payload.displayNumber : null,
      ...(typeof payload.channel === 'string' ? { channel: payload.channel } : {}),
    });
  });
  client.connect();
  return client;
}

/** Call notifications contain IDs only. Recovery always rechecks staff access over REST. */
interface RefreshFeedOptions {
  locationId: string;
  onRefresh: () => void;
  onStatus?: (status: 'idle' | 'connecting' | 'open' | 'closed') => void;
  createSocket?: WebSocketFactory;
  origin?: string;
}
function openRefreshFeed(
  prefixes: readonly ('calls' | 'dispatch' | 'orders' | 'money')[],
  options: RefreshFeedOptions,
): Pick<RealtimeClient, 'close'> {
  const client = new RealtimeClient({
    url: () => ticketedUrl(options.origin ?? window.location.origin),
    reconnect: true,
    ...(options.createSocket ? { createSocket: options.createSocket } : {}),
    onStatus: (status) => {
      options.onStatus?.(status);
      if (status === 'open') options.onRefresh();
    },
    onResync: () => {
      options.onRefresh();
    },
    onSubscribed: () => {
      options.onRefresh();
    },
  });
  for (const prefix of prefixes) {
    client.subscribe(`${prefix}.${options.locationId}`, () => {
      options.onRefresh();
    });
  }
  client.connect();
  return client;
}
export function openCallsFeed(options: RefreshFeedOptions): Pick<RealtimeClient, 'close'> {
  return openRefreshFeed(['calls'], options);
}
export function openDispatchFeed(options: RefreshFeedOptions): Pick<RealtimeClient, 'close'> {
  return openRefreshFeed(['dispatch'], options);
}
export function openDispatchBoardFeed(options: RefreshFeedOptions): Pick<RealtimeClient, 'close'> {
  return openRefreshFeed(['orders', 'dispatch'], options);
}
export function openCashFeed(options: RefreshFeedOptions): Pick<RealtimeClient, 'close'> {
  return openRefreshFeed(['money', 'dispatch'], options);
}

export interface MenuFeedOptions {
  locationId: string;
  /** A new menu version went live, or events may have been missed: fetch the menu again. */
  onChanged: () => void;
  createSocket?: WebSocketFactory;
  origin?: string;
}

/**
 * M8-T08c: `menu.<locationId>` says a menu version was published (an editor Publish or a
 * sold-out tap). The event names the version only; the screen fetches the menu over REST.
 * A resync (hub restart, missed events) also refetches: the menu may have moved meanwhile.
 * The first subscription does not, since the shell has just loaded the menu at sign-in.
 */
export function openMenuFeed(options: MenuFeedOptions): Pick<RealtimeClient, 'close'> {
  const client = new RealtimeClient({
    url: () => ticketedUrl(options.origin ?? window.location.origin),
    reconnect: true,
    ...(options.createSocket ? { createSocket: options.createSocket } : {}),
    onResync: () => {
      options.onChanged();
    },
  });
  client.subscribe(`menu.${options.locationId}`, (event) => {
    if (event.eventType === MENU_CHANGED_EVENT) options.onChanged();
  });
  client.connect();
  return client;
}
