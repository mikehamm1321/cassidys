import websocket from '@fastify/websocket';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { WsClientMessageSchema, type WsServerMessage } from '@cassidys/contracts';
import { sql } from '@cassidys/database';
import type { IdGen } from '@cassidys/domain';
import type { WsPrincipal } from '../auth';
import { ApiError } from '../errors';
import type { RealtimeHub, Subscriber } from './hub';

export interface RealtimePluginOptions {
  hub: RealtimeHub;
  idGen: IdGen;
  /** Server-side ping interval; a connection that misses one is terminated. */
  heartbeatMs?: number;
  /** Largest accepted inbound message, bytes. Clients only send small control messages. */
  maxPayloadBytes?: number;
  /**
   * Turns the upgrade request into a principal, or throws an ApiError (401).
   * Absent only when the app runs without a database (unit tests, skeleton
   * boot); production always authenticates.
   */
  authenticate?: (request: FastifyRequest) => Promise<WsPrincipal> | WsPrincipal;
}

/** Kitchen topics are restricted to the station IDs resolved at authenticated connection time. */
export function topicAllowed(
  principal: WsPrincipal,
  topic: string,
  stations: readonly string[] = [],
): boolean {
  const dot = topic.indexOf('.');
  const prefix = topic.slice(0, dot);
  const id = topic.slice(dot + 1);
  if (prefix === 'money')
    return (
      id === principal.locationId &&
      principal.employeeId !== null &&
      principal.permissions?.includes('CASH_COLLECT') === true
    );
  return prefix === 'kitchen' ? stations.includes(id) : id === principal.locationId;
}

interface Connection extends Subscriber {
  socket: WebSocket;
  alive: boolean;
  /** Who this socket was opened for; absent only without authentication (no database). */
  principal: WsPrincipal | undefined;
  /** Clock time (ms) the device and sign-in were last found still valid. */
  checkedAt: number;
}

/**
 * A socket's device and sign-in are checked again this often (A6-05): a revoked terminal,
 * a sign-out or an expired session must not keep hearing orders and money.
 */
export const WS_RECHECK_MS = 30_000;
/** Policy violation: the client should not reconnect with the same credentials. */
export const WS_CLOSE_REVOKED = 1008;

/**
 * GET /v1/ws?ticket=… — realtime channel for terminals, KDS and dispatch
 * screens. Protocol in packages/contracts/src/ws.ts. The upgrade carries a
 * single-use ticket from POST /v1/auth/ws-ticket (M3-T12); a connection may
 * subscribe only to its own location's topics.
 */
export const realtimePlugin: FastifyPluginAsync<RealtimePluginOptions> = async (app, opts) => {
  const { hub, idGen } = opts;
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  await app.register(websocket, {
    options: { maxPayload: opts.maxPayloadBytes ?? 64 * 1024 },
  });

  const connections = new Set<Connection>();

  const closeDevice = (deviceId: string): number => {
    let closed = 0;
    const id = deviceId.toLowerCase();
    for (const conn of connections)
      if (conn.principal?.deviceId.toLowerCase() === id) {
        conn.socket.close(WS_CLOSE_REVOKED, 'device removed');
        closed++;
      }
    return closed;
  };
  const unregisterCloser = hub.setDeviceCloser(closeDevice);

  let rechecking = false;
  /** One query for every connection that is due; a database hiccup closes nothing. */
  const recheck = async (): Promise<void> => {
    const db = app.db;
    if (db === undefined || rechecking) return;
    const now = app.clock.now();
    const due = [...connections].filter(
      (c) => c.principal !== undefined && now.getTime() - c.checkedAt >= WS_RECHECK_MS,
    );
    if (due.length === 0) return;
    rechecking = true;
    try {
      const devices = [...new Set(due.map((c) => c.principal?.deviceId ?? ''))];
      const sessions = [
        ...new Set(due.flatMap((c) => (c.principal?.sessionId ? [c.principal.sessionId] : []))),
      ];
      const live = await sql<{ kind: 'device' | 'session'; id: string }>`
        SELECT 'device' AS kind, d.id::text AS id FROM devices d
          WHERE d.id = ANY(${devices}::uuid[]) AND d.revoked_at IS NULL
        UNION ALL
        SELECT 'session' AS kind, s.id::text AS id FROM staff_sessions s
          JOIN employees e ON e.id = s.employee_id
          WHERE s.id = ANY(${sessions}::uuid[]) AND s.revoked_at IS NULL AND e.active
            AND s.expires_at > ${now}
            AND s.last_seen_at + make_interval(secs => s.idle_timeout_seconds) > ${now}`.execute(
        db,
      );
      const liveDevices = new Set(live.rows.filter((r) => r.kind === 'device').map((r) => r.id));
      const liveSessions = new Set(live.rows.filter((r) => r.kind === 'session').map((r) => r.id));
      for (const conn of due) {
        const p = conn.principal;
        if (p === undefined || !connections.has(conn)) continue;
        if (!liveDevices.has(p.deviceId.toLowerCase())) {
          conn.socket.close(WS_CLOSE_REVOKED, 'device removed');
        } else if (p.sessionId && !liveSessions.has(p.sessionId.toLowerCase())) {
          conn.socket.close(WS_CLOSE_REVOKED, 'signed out');
        } else {
          conn.checkedAt = now.getTime();
        }
      }
    } catch (err) {
      app.log.warn({ err }, 'ws: could not recheck device and sign-in; will retry');
    } finally {
      rechecking = false;
    }
  };

  const heartbeat = setInterval(() => {
    for (const conn of connections) {
      if (!conn.alive) {
        conn.socket.terminate();
        continue;
      }
      conn.alive = false;
      conn.socket.ping();
    }
    void recheck();
  }, heartbeatMs);
  heartbeat.unref();
  app.addHook('onClose', (_instance, done) => {
    clearInterval(heartbeat);
    unregisterCloser();
    for (const conn of connections) conn.socket.close(1001, 'server shutting down');
    done();
  });

  const principals = new WeakMap<FastifyRequest, WsPrincipal>();
  const stationIds = new WeakMap<FastifyRequest, string[]>();
  const authenticate = opts.authenticate;

  app.get(
    '/ws',
    {
      websocket: true,
      // Open at the HTTP level: the single-use ticket is checked before the upgrade.
      config: { public: true },
      ...(authenticate === undefined
        ? {}
        : {
            preValidation: async (request: FastifyRequest) => {
              const principal = await authenticate(request);
              principals.set(request, principal);
              const stations = app.db
                ? await app.db
                    .selectFrom('kitchen_stations')
                    .select('id')
                    .where('location_id', '=', principal.locationId)
                    .where('enabled', '=', true)
                    .execute()
                : [];
              stationIds.set(
                request,
                stations.map((s) => s.id),
              );
            },
          }),
    },
    (socket, request) => {
      const principal = principals.get(request);
      const conn: Connection = {
        id: idGen.next(),
        socket,
        alive: true,
        principal,
        checkedAt: app.clock.now().getTime(),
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
              if (
                principal !== undefined &&
                !topicAllowed(principal, topic, stationIds.get(request))
              ) {
                conn.send({
                  type: 'error',
                  code: 'FORBIDDEN_TOPIC',
                  message: `This device may not subscribe to ${topic}`,
                });
                continue;
              }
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
    },
  );
};

/** The authenticate hook app.ts installs: redeem the ticket in the query string. */
export function ticketAuthenticator(
  redeem: (ticket: string | undefined) => WsPrincipal | undefined,
): (request: FastifyRequest) => WsPrincipal {
  return (request) => {
    const query = request.query as { ticket?: unknown };
    const ticket = typeof query.ticket === 'string' ? query.ticket : undefined;
    const principal = redeem(ticket);
    if (principal === undefined) {
      throw new ApiError(401, 'WS_TICKET_INVALID', 'Ask for a new realtime ticket and reconnect');
    }
    return principal;
  };
}

function rawToString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8');
  return (raw as Buffer).toString('utf8');
}
