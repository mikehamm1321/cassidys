import { describe, expect, it } from 'vitest';
import type { Topic, WsEvent, WsServerMessage } from '@cassidys/contracts';
import { RealtimeClient, type MinimalWebSocket } from '../src/client';

/** A scripted WebSocket double: records what the client sends, lets tests push server messages. */
class FakeSocket implements MinimalWebSocket {
  readyState = 0;
  readonly sent: unknown[] = [];
  private readonly listeners: Record<string, ((ev: never) => void)[]> = {};
  addEventListener(type: string, listener: (ev: never) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
    this.emit('close', { code: 1000, reason: '' });
  }
  open(): void {
    this.readyState = 1;
    this.emit('open', undefined);
  }
  push(message: WsServerMessage): void {
    this.emit('message', { data: JSON.stringify(message) });
  }
  emitRaw(data: string): void {
    this.emit('message', { data });
  }
  private emit(type: string, ev: unknown): void {
    for (const l of this.listeners[type] ?? []) (l as (e: unknown) => void)(ev);
  }
}

const T: Topic = 'orders.loc_1';

function nth(list: FakeSocket[], i: number): FakeSocket {
  const s = list[i];
  if (s === undefined) throw new Error(`no socket at index ${i}`);
  return s;
}
const event = (seq: number, epoch = 'ep1'): WsEvent => ({
  type: 'event',
  topic: T,
  epoch,
  seq,
  eventType: 'X',
  payload: null,
  ts: '2026-11-07T19:00:00.000Z',
});

function setup(): {
  client: RealtimeClient;
  socket: FakeSocket;
  got: number[];
  resyncs: string[];
  off: () => void;
  sockets: FakeSocket[];
} {
  const sockets: FakeSocket[] = [new FakeSocket()];
  const got: number[] = [];
  const resyncs: string[] = [];
  const client = new RealtimeClient({
    url: 'ws://test',
    // Each connect() gets a fresh socket; tests reach later ones through `sockets`.
    createSocket: () => {
      if (sockets.length > 1 || sockets[0]?.readyState !== 0) sockets.push(new FakeSocket());
      return nth(sockets, sockets.length - 1);
    },
    reconnect: false,
    onResync: (_t, reason) => resyncs.push(reason),
  });
  const off = client.subscribe(T, (e) => got.push(e.seq));
  client.connect();
  const socket = nth(sockets, 0);
  socket.open();
  socket.push({ type: 'hello', epoch: 'ep1', serverTime: 'now' });
  return { client, socket, got, resyncs, off, sockets };
}

describe('RealtimeClient', () => {
  it('subscribes after hello, without since on first connect', () => {
    const { socket } = setup();
    expect(socket.sent).toEqual([{ type: 'subscribe', topics: [T] }]);
  });

  it('delivers in-order events, drops duplicates, flags gaps and epoch changes', () => {
    const { socket, got, resyncs, client } = setup();
    socket.push({ type: 'subscribed', topic: T, epoch: 'ep1', seq: 0 });
    socket.push(event(1));
    socket.push(event(2));
    socket.push(event(2)); // duplicate
    expect(got).toEqual([1, 2]);
    expect(resyncs).toEqual([]);

    socket.push(event(5)); // gap: 3 and 4 missing
    expect(got).toEqual([1, 2, 5]);
    expect(resyncs).toEqual(['gap']);
    expect(client.position(T)).toEqual({ epoch: 'ep1', seq: 5 });

    socket.push(event(1, 'ep2')); // hub restarted
    expect(got).toEqual([1, 2, 5, 1]);
    expect(resyncs).toEqual(['gap', 'epoch_changed']);
  });

  it('sends since on reconnect when it already has a position', () => {
    const { socket, client, sockets } = setup();
    socket.push({ type: 'subscribed', topic: T, epoch: 'ep1', seq: 0 });
    socket.push(event(1));
    socket.close();
    expect(client.currentStatus).toBe('closed');

    client.connect();
    const next = nth(sockets, 1);
    next.open();
    next.push({ type: 'hello', epoch: 'ep1', serverTime: 'now' });
    expect(next.sent).toEqual([
      { type: 'subscribe', topics: [T], since: { [T]: { epoch: 'ep1', seq: 1 } } },
    ]);
  });

  it('a resync message moves the position and notifies', () => {
    const { socket, client, resyncs } = setup();
    socket.push({ type: 'subscribed', topic: T, epoch: 'ep1', seq: 0 });
    socket.push({ type: 'resync', topic: T, epoch: 'ep1', seq: 40, reason: 'buffer_overflow' });
    expect(resyncs).toEqual(['buffer_overflow']);
    expect(client.position(T)).toEqual({ epoch: 'ep1', seq: 40 });
  });

  it('unsubscribing the last handler sends unsubscribe and stops delivery', () => {
    const { socket, got, off } = setup();
    socket.push({ type: 'subscribed', topic: T, epoch: 'ep1', seq: 0 });
    socket.push(event(1));
    off();
    expect(socket.sent.at(-1)).toEqual({ type: 'unsubscribe', topics: [T] });
    socket.push(event(2));
    expect(got).toEqual([1]);
  });

  it('surfaces server error messages', () => {
    const errors: string[] = [];
    const socket = new FakeSocket();
    const client = new RealtimeClient({
      url: 'ws://test',
      createSocket: () => socket,
      reconnect: false,
      onError: (e) => errors.push(e.code),
    });
    client.connect();
    socket.open();
    socket.push({ type: 'error', code: 'INVALID_MESSAGE', message: 'nope' });
    socket.emitRaw('not json');
    expect(errors).toEqual(['INVALID_MESSAGE', 'BAD_SERVER_JSON']);
  });
});
