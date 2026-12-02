import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ResyncReason, Topic, WsEvent, WsServerMessage } from '@cassidys/contracts';
import { fakeClock, SequenceIdGen } from '@cassidys/testing';
import { RealtimeClient } from '@cassidys/realtime';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const ORDERS: Topic = 'orders.loc_test';

interface Harness {
  app: FastifyInstance;
  url: string;
}

async function startApp(bufferSize?: number): Promise<Harness> {
  const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test' });
  const app = buildApp({
    config,
    clock: fakeClock('2026-11-07T19:00:00.000Z'),
    idGen: new SequenceIdGen(),
    ...(bufferSize === undefined ? {} : { realtime: { bufferSize } }),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { app, url: `ws://127.0.0.1:${address.port}/v1/ws` };
}

function collector(): { events: WsEvent[]; resyncs: { topic: Topic; reason: ResyncReason }[] } {
  return { events: [], resyncs: [] };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function openClient(
  url: string,
  sink: ReturnType<typeof collector>,
  opts: { reconnect?: boolean } = {},
): Promise<RealtimeClient> {
  const client = new RealtimeClient({
    url,
    reconnect: opts.reconnect ?? false,
    onResync: (topic, reason) => sink.resyncs.push({ topic, reason }),
  });
  client.subscribe(ORDERS, (e) => sink.events.push(e));
  client.connect();
  await waitFor(() => client.position(ORDERS) !== undefined, 'subscription ack');
  return client;
}

describe('realtime hub (M1-T11)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startApp();
  });
  afterEach(async () => {
    await h.app.close();
  });

  it('delivers events to every subscriber, in order, with per-topic seq', async () => {
    const a = collector();
    const b = collector();
    const clientA = await openClient(h.url, a);
    const clientB = await openClient(h.url, b);

    const sentAt = Date.now();
    h.app.realtime.publish(ORDERS, 'OrderSubmitted', { orderId: 'o1' });
    h.app.realtime.publish(ORDERS, 'OrderFired', { orderId: 'o1' });
    h.app.realtime.publish(ORDERS, 'OrderReady', { orderId: 'o1' });
    await waitFor(() => a.events.length === 3 && b.events.length === 3, 'both clients x3');
    const latencyMs = Date.now() - sentAt;

    expect(a.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(b.events.map((e) => e.eventType)).toEqual([
      'OrderSubmitted',
      'OrderFired',
      'OrderReady',
    ]);
    expect(a.events[0]?.epoch).toBe(h.app.realtime.epoch);
    expect(a.events[0]?.ts).toBe('2026-11-07T19:00:00.000Z');
    expect(a.resyncs).toEqual([]);
    expect(latencyMs).toBeLessThan(300);

    clientA.close();
    clientB.close();
  });

  // Risk R-15 (playbook OF-05): the outbox delivers at least once, so the same event can
  // come back after a crash before it was marked sent. Terminals hear it once, one seq.
  it('publishes an event the outbox delivers twice only once', async () => {
    const a = collector();
    const client = await openClient(h.url, a);
    const first = h.app.realtime.publish(ORDERS, 'OrderFired', { orderId: 'o1' }, 'evt-1');
    const again = h.app.realtime.publish(ORDERS, 'OrderFired', { orderId: 'o1' }, 'evt-1');
    h.app.realtime.publish(ORDERS, 'OrderReady', { orderId: 'o1' }, 'evt-2');
    await waitFor(() => a.events.length >= 2, 'two events');
    await new Promise((r) => setTimeout(r, 50)); // room for a duplicate to arrive
    expect(a.events.map((e) => [e.seq, e.eventType])).toEqual([
      [1, 'OrderFired'],
      [2, 'OrderReady'],
    ]);
    expect(again).toEqual(first);
    expect(h.app.realtime.latestSeq(ORDERS)).toBe(2);
    client.close();
  });

  it('does not deliver events for topics a client did not subscribe to', async () => {
    const a = collector();
    const client = await openClient(h.url, a);
    h.app.realtime.publish('kitchen.station_1', 'TicketPrinted', {});
    h.app.realtime.publish(ORDERS, 'OrderSubmitted', {});
    await waitFor(() => a.events.length === 1, 'one event');
    await new Promise((r) => setTimeout(r, 30));
    expect(a.events.map((e) => e.topic)).toEqual([ORDERS]);
    client.close();
  });

  it('replays the events a client missed while disconnected (since/epoch/seq)', async () => {
    const a = collector();
    const client = await openClient(h.url, a);
    h.app.realtime.publish(ORDERS, 'E1', {});
    await waitFor(() => a.events.length === 1, 'first event');

    client.close();
    h.app.realtime.publish(ORDERS, 'E2', {});
    h.app.realtime.publish(ORDERS, 'E3', {});

    client.connect();
    await waitFor(() => a.events.length === 3, 'replayed events');
    expect(a.events.map((e) => [e.eventType, e.seq])).toEqual([
      ['E1', 1],
      ['E2', 2],
      ['E3', 3],
    ]);
    expect(a.resyncs).toEqual([]);
    expect(client.position(ORDERS)).toEqual({ epoch: h.app.realtime.epoch, seq: 3 });
    client.close();
  });

  it('asks for a resync when the hub epoch differs from what the client last saw', async () => {
    const received: WsServerMessage[] = [];
    const ws = new WebSocket(h.url);
    ws.addEventListener('message', (ev) => {
      received.push(JSON.parse(String(ev.data)) as WsServerMessage);
    });
    await waitFor(() => received.some((m) => m.type === 'hello'), 'hello');
    ws.send(
      JSON.stringify({
        type: 'subscribe',
        topics: [ORDERS],
        since: { [ORDERS]: { epoch: 'previous-process', seq: 7 } },
      }),
    );
    await waitFor(() => received.some((m) => m.type === 'resync'), 'resync');
    const resync = received.find((m) => m.type === 'resync');
    expect(resync).toMatchObject({
      topic: ORDERS,
      reason: 'epoch_changed',
      epoch: h.app.realtime.epoch,
    });
    ws.close();
  });

  it('rejects malformed and invalid messages with an error message, not a disconnect', async () => {
    const received: WsServerMessage[] = [];
    const ws = new WebSocket(h.url);
    ws.addEventListener('message', (ev) => {
      received.push(JSON.parse(String(ev.data)) as WsServerMessage);
    });
    await waitFor(() => received.some((m) => m.type === 'hello'), 'hello');
    ws.send('{not json');
    ws.send(JSON.stringify({ type: 'subscribe', topics: ['bogus topic'] }));
    ws.send(JSON.stringify({ type: 'ping', t: 42 }));
    await waitFor(() => received.some((m) => m.type === 'pong'), 'pong after errors');
    const codes = received.filter((m) => m.type === 'error').map((m) => m.code);
    expect(codes).toEqual(['BAD_JSON', 'INVALID_MESSAGE']);
    expect(received.find((m) => m.type === 'pong')).toEqual({ type: 'pong', t: 42 });
    ws.close();
  });
});

describe('realtime hub replay buffer', () => {
  it('tells a client to resync when it missed more than the buffer holds', async () => {
    const h = await startApp(2);
    try {
      const a = collector();
      const client = await openClient(h.url, a);
      h.app.realtime.publish(ORDERS, 'E1', {});
      await waitFor(() => a.events.length === 1, 'first event');
      client.close();
      for (let i = 2; i <= 6; i++) h.app.realtime.publish(ORDERS, `E${i}`, {});

      client.connect();
      await waitFor(() => a.resyncs.length === 1, 'resync');
      expect(a.resyncs[0]).toEqual({ topic: ORDERS, reason: 'buffer_overflow' });
      expect(client.position(ORDERS)).toEqual({ epoch: h.app.realtime.epoch, seq: 6 });
      // After the resync the stream continues from the new head.
      h.app.realtime.publish(ORDERS, 'E7', {});
      await waitFor(() => a.events.length === 2, 'post-resync event');
      expect(a.events[1]?.seq).toBe(7);
      client.close();
    } finally {
      await h.app.close();
    }
  });
});
