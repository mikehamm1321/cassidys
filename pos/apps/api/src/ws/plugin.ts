import websocket from '@fastify/websocket';
import type { FastifyPluginAsync } from 'fastify';
import type { WebSocket } from 'ws';
import { WsClientMessageSchema, type WsServerMessage } from '@cassidys/contracts';
import type { IdGen } from '@cassidys/domain';
import type { RealtimeHub, Subscriber } from './hub';

export interface RealtimePluginOptions {
  hub: RealtimeHub;
  idGen: IdGen;
  /** Server-side ping interval; a connection that misses one is terminated. */
  heartbeatMs?: number;
  /** Largest accepted inbound message, bytes. Clients only send small control messages. */
  maxPayloadBytes?: number;
}

interface Connection extends Subscriber {
  socket: WebSocket;
  alive: boolean;
}

/**
 * GET /v1/ws — realtime channel for terminals, KDS and dispatch screens.
 * Protocol in packages/contracts/src/ws.ts. Authentication of the upgrade
 * request (device token) lands with staff auth in M3-T02; until then the
 * endpoint is LAN-only like the rest of the hub.
 */
export const realtimePlugin: FastifyPluginAsync<RealtimePluginOptions> = async (app, opts) => {
  const { hub, idGen } = opts;
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  await app.register(websocket, {
    options: { maxPayload: opts.maxPayloadBytes ?? 64 * 1024 },
  });

  const connections = new Set<Connection>();

  const heartbeat = setInterval(() => {
    for (const conn of connections) {
      if (!conn.alive) {
        conn.socket.terminate();
        continue;
      }
      conn.alive = false;
      conn.socket.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();
  app.addHook('onClose', (_instance, done) => {
    clearInterval(heartbeat);
    for (const conn of connections) conn.socket.close(1001, 'server shutting down');
    done();
  });

  app.get('/ws', { websocket: true }, (socket, request) => {
    const conn: Connection = {
      id: idGen.next(),
      socket,
      alive: true,
      send(message: WsServerMessage) {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      },
    };
    connections.add(conn);
    request.log.debug({ connectionId: conn.id }, 'ws connected');

    conn.send({ type: 'hello', epoch: hub.epoch, serverTime: app.clock.nowIso() });

    socket.on('pong', () => {
      conn.alive = true;
    });

    socket.on('message', (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawToString(raw));
      } catch {
        conn.send({ type: 'error', code: 'BAD_JSON', message: 'Message must be JSON' });
        return;
      }
      const result = WsClientMessageSchema.safeParse(parsed);
      if (!result.success) {
        conn.send({
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
        return;
      }
      const msg = result.data;
      switch (msg.type) {
        case 'subscribe': {
          for (const topic of msg.topics) {
            const outcome = hub.subscribe(conn, topic, msg.since?.[topic]);
            conn.send({ type: 'subscribed', topic, epoch: hub.epoch, seq: outcome.latestSeq });
            if (outcome.kind === 'resync') {
              conn.send({
                type: 'resync',
                topic,
                epoch: hub.epoch,
                seq: outcome.latestSeq,
                reason: outcome.reason,
              });
            } else {
              for (const event of outcome.replay) conn.send(event);
            }
          }
          return;
        }
        case 'unsubscribe': {
          for (const topic of msg.topics) {
            hub.unsubscribe(conn, topic);
            conn.send({ type: 'unsubscribed', topic });
          }
          return;
        }
        case 'ping': {
          conn.alive = true;
          conn.send(msg.t === undefined ? { type: 'pong' } : { type: 'pong', t: msg.t });
          return;
        }
      }
    });

    socket.on('close', () => {
      hub.removeSubscriber(conn);
      connections.delete(conn);
      request.log.debug({ connectionId: conn.id }, 'ws closed');
    });

    socket.on('error', (err) => {
      request.log.warn({ err, connectionId: conn.id }, 'ws error');
    });
  });
};

function rawToString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8');
  return (raw as Buffer).toString('utf8');
}
