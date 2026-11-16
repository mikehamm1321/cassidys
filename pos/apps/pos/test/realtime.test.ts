import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MinimalWebSocket } from '@cassidys/realtime';
import { openOrdersFeed, openCallsFeed, openDispatchBoardFeed } from '../src/api/realtime';
import { FakeHub } from './fake-hub';

/** Just enough of a WebSocket for the client: we drive messages by hand. */
type Listener = (ev: unknown) => void;

class FakeSocket implements MinimalWebSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();
  constructor(readonly url: string) {}
  addEventListener(type: 'open' | 'error', listener: () => void): void;
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: string, listener: (ev: never) => void): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener as Listener);
    this.listeners.set(type, set);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }
  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }
  message(payload: unknown): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
  private emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  localStorage.clear();
  sessionStorage.clear();
});

describe('orders feed (M3-T12 client)', () => {
  it('refreshes dispatch for both ready-order and run notifications, including subscription recovery', async () => {
    hub
      .on('POST', '/v1/auth/ws-ticket', {
        status: 201,
        body: { ticket: 'dispatch-ticket', path: '/v1/ws' },
      })
      .install();
    const sockets: FakeSocket[] = [],
      refresh = vi.fn();
    const feed = openDispatchBoardFeed({
      locationId: 'loc_hub',
      onRefresh: refresh,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const socket = sockets[0]!;
    socket.open();
    socket.message({ type: 'hello', epoch: 'e1', serverTime: '2026-11-08T20:00:00Z' });
    expect(JSON.parse(socket.sent[0] ?? '{}')).toMatchObject({
      topics: ['orders.loc_hub', 'dispatch.loc_hub'],
    });
    for (const topic of ['orders.loc_hub', 'dispatch.loc_hub']) {
      const before = refresh.mock.calls.length;
      socket.message({ type: 'subscribed', topic, epoch: 'e1', seq: 7 });
      socket.message({
        type: 'event',
        topic,
        epoch: 'e1',
        seq: 8,
        eventType: 'changed',
        payload: {},
        ts: '2026-11-08T20:00:01Z',
      });
      socket.message({ type: 'resync', topic, epoch: 'e1', seq: 8, reason: 'buffer_overflow' });
      expect(refresh.mock.calls.length).toBe(before + 3);
    }
    feed.close();
  });
  it('recovers calls on socket open, notification and resync without treating payloads as customer data', async () => {
    hub
      .on('POST', '/v1/auth/ws-ticket', {
        status: 201,
        body: { ticket: 'call-ticket', path: '/v1/ws' },
      })
      .install();
    const sockets: FakeSocket[] = [];
    const onRefresh = vi.fn();
    const feed = openCallsFeed({
      locationId: 'loc_hub',
      onRefresh,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const socket = sockets[0]!;
    socket.open();
    socket.message({ type: 'hello', epoch: 'e1', serverTime: '2026-11-08T20:00:00Z' });
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(JSON.parse(socket.sent[0] ?? '{}')).toMatchObject({ topics: ['calls.loc_hub'] });
    // Calls can arrive after the open-time snapshot and before subscription starts at head.
    socket.message({ type: 'subscribed', topic: 'calls.loc_hub', epoch: 'e1', seq: 7 });
    expect(onRefresh).toHaveBeenCalledTimes(2);
    socket.message({
      type: 'event',
      topic: 'calls.loc_hub',
      epoch: 'e1',
      seq: 8,
      eventType: 'caller-id.received',
      payload: { callId: 'opaque' },
      ts: '2026-11-08T20:00:01Z',
    });
    expect(onRefresh).toHaveBeenCalledTimes(3);
    socket.message({
      type: 'resync',
      topic: 'calls.loc_hub',
      epoch: 'e1',
      seq: 8,
      reason: 'buffer_overflow',
    });
    expect(onRefresh).toHaveBeenCalledTimes(4);
    feed.close();
  });
  it('mints a ticket, connects to ws(s)://host/v1/ws?ticket=…, subscribes to its location and reports order events', async () => {
    hub
      .on('POST', '/v1/auth/ws-ticket', {
        status: 201,
        body: { ticket: 't1', expiresAt: 'x', path: '/v1/ws?ticket=t1' },
      })
      .install();
    const sockets: FakeSocket[] = [];
    const onEvent = vi.fn();
    const feed = openOrdersFeed({
      locationId: 'loc_hub',
      origin: 'https://hub.local:4443',
      onEvent,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const socket = sockets[0]!;
    expect(socket.url).toBe('wss://hub.local:4443/v1/ws?ticket=t1');
    const ticketCall = hub.callsTo('POST', '/v1/auth/ws-ticket')[0];
    expect(ticketCall?.headers['x-device-token']).toBe('dev-device');
    expect(ticketCall?.headers['authorization']).toBe('Bearer dev-staff');
    expect(ticketCall?.headers['content-type']).toBeUndefined();

    socket.open();
    socket.message({ type: 'hello', epoch: 'e1', serverTime: '2026-11-07T19:00:00.000Z' });
    await vi.waitFor(() => {
      expect(socket.sent.length).toBeGreaterThan(0);
    });
    expect(JSON.parse(socket.sent[0] ?? '{}')).toMatchObject({
      type: 'subscribe',
      topics: ['orders.loc_hub'],
    });
    socket.message({ type: 'subscribed', topic: 'orders.loc_hub', epoch: 'e1', seq: 0 });
    socket.message({
      type: 'event',
      topic: 'orders.loc_hub',
      epoch: 'e1',
      seq: 1,
      eventType: 'order.revised',
      payload: {
        orderId: 'o1',
        revision: 3,
        fulfillmentStatus: 'ACCEPTED',
        totalCents: 1234,
        displayNumber: 5,
      },
      ts: '2026-11-07T19:00:01.000Z',
    });
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0]?.[1]).toEqual({
      orderId: 'o1',
      revision: 3,
      fulfillmentStatus: 'ACCEPTED',
      totalCents: 1234,
      displayNumber: 5,
    });
    socket.message({
      type: 'event',
      topic: 'orders.loc_hub',
      epoch: 'e1',
      seq: 2,
      eventType: 'order.revised',
      ts: '2026-11-07T19:00:02.000Z',
      payload: {
        orderId: 'draft',
        revision: 1,
        fulfillmentStatus: 'DRAFT',
        totalCents: null,
        displayNumber: null,
      },
    });
    expect(onEvent.mock.calls.at(-1)?.[1]).toMatchObject({ orderId: 'draft', totalCents: null });
    feed.close();
  });

  it('says to refetch after a reconnect or a missed-events signal, not on the first connection (w84)', async () => {
    hub
      .on('POST', '/v1/auth/ws-ticket', {
        status: 201,
        body: { ticket: 't1', expiresAt: 'x', path: '/v1/ws?ticket=t1' },
      })
      .install();
    const sockets: FakeSocket[] = [];
    const onResync = vi.fn();
    const onEvent = vi.fn();
    const feed = openOrdersFeed({
      locationId: 'loc_hub',
      origin: 'http://hub.local:4000',
      onEvent,
      onResync,
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const first = sockets[0]!;
    first.open();
    first.message({ type: 'hello', epoch: 'e1', serverTime: '2026-11-15T19:00:00.000Z' });
    first.message({ type: 'subscribed', topic: 'orders.loc_hub', epoch: 'e1', seq: 4 });
    expect(onResync).not.toHaveBeenCalled();
    // A gap in the sequence: events were missed.
    first.message({
      type: 'event',
      topic: 'orders.loc_hub',
      epoch: 'e1',
      seq: 7,
      eventType: 'order.revised',
      payload: { orderId: 'o1', revision: 2, fulfillmentStatus: 'DRAFT', channel: 'COUNTER' },
      ts: '2026-11-15T19:00:01.000Z',
    });
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0]?.[1]).toMatchObject({ orderId: 'o1', channel: 'COUNTER' });
    // The Wi-Fi drops and the socket comes back.
    first.close(1006, 'gone');
    await vi.waitFor(
      () => {
        expect(sockets).toHaveLength(2);
      },
      { timeout: 3000 },
    );
    sockets[1]!.open();
    expect(onResync).toHaveBeenCalledTimes(2);
    feed.close();
  });
});
