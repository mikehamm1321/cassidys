import {
  WsServerMessageSchema,
  type ResyncReason,
  type SincePosition,
  type Topic,
  type WsClientMessage,
  type WsEvent,
} from '@cassidys/contracts';

export type EventHandler = (event: WsEvent) => void;
export type ClientStatus = 'idle' | 'connecting' | 'open' | 'closed';

/** The subset of the WHATWG WebSocket API the client uses (works in browsers and Node 22+). */
export interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'error', listener: () => void): void;
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
}
export type WebSocketFactory = (url: string) => MinimalWebSocket;

export interface RealtimeClientOptions {
  /**
   * Where to connect. A function is called for every (re)connection, so a
   * client can fetch a fresh single-use ticket (POST /v1/auth/ws-ticket) each time.
   */
  url: string | (() => Promise<string>);
  /** Defaults to `globalThis.WebSocket`. Inject for tests or exotic runtimes. */
  createSocket?: WebSocketFactory;
  /** Reconnect automatically with exponential backoff (default true). */
  reconnect?: boolean;
  backoffMs?: { initial: number; max: number };
  /** Called when the client must refetch a topic's state over REST. */
  onResync?: (topic: Topic, reason: ResyncReason) => void;
  /** The server has installed this subscription; REST recovery now closes the startup gap. */
  onSubscribed?: (topic: Topic) => void;
  onStatus?: (status: ClientStatus) => void;
  onError?: (error: { code: string; message: string }) => void;
}

interface TopicState {
  handlers: Set<EventHandler>;
  /** Last (epoch, seq) delivered; undefined until the first `subscribed`/event. */
  position: SincePosition | undefined;
}

const WS_OPEN = 1;

/**
 * Hub WebSocket client (BLUEPRINT §11.3): typed topics, per-topic seq
 * tracking, replay-on-reconnect via `since`, gap and epoch detection that
 * trigger `onResync`, and exponential-backoff reconnect.
 */
export class RealtimeClient {
  private readonly options: RealtimeClientOptions;
  private readonly topics = new Map<Topic, TopicState>();
  private socket: MinimalWebSocket | undefined;
  private status: ClientStatus = 'idle';
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private closedByUser = false;
  private connectAttempt = 0;

  constructor(options: RealtimeClientOptions) {
    this.options = options;
  }

  get currentStatus(): ClientStatus {
    return this.status;
  }

  /** Last known position for a topic (useful for REST resync: "give me everything after seq"). */
  position(topic: Topic): SincePosition | undefined {
    return this.topics.get(topic)?.position;
  }

  connect(): void {
    this.closedByUser = false;
    if (this.socket !== undefined && (this.status === 'open' || this.status === 'connecting'))
      return;
    this.setStatus('connecting');
    const { url } = this.options;
    if (typeof url === 'function') {
      const attempt = ++this.connectAttempt;
      url().then(
        (resolved) => {
          if (this.closedByUser || attempt !== this.connectAttempt) return;
          this.open(resolved);
        },
        (error: unknown) => {
          if (this.closedByUser || attempt !== this.connectAttempt) return;
          this.options.onError?.({
            code: 'URL_UNAVAILABLE',
            message: error instanceof Error ? error.message : String(error),
          });
          this.setStatus('closed');
          this.scheduleReconnect();
        },
      );
      return;
    }
    this.open(url);
  }

  private open(url: string): void {
    const factory: WebSocketFactory =
      this.options.createSocket ?? ((u) => new globalThis.WebSocket(u));
    const socket = factory(url);
    this.socket = socket;

    // Events from a socket we have already replaced (close() then connect())
    // arrive asynchronously; every handler checks it still owns the connection.
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.attempts = 0;
      this.setStatus('open');
      // The server's `hello` triggers (re)subscription so we learn the epoch first.
    });
    socket.addEventListener('message', (ev) => {
      if (this.socket !== socket) return;
      if (typeof ev.data === 'string') this.handleMessage(ev.data);
    });
    socket.addEventListener('error', () => {
      // 'close' follows; reconnect is handled there.
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.setStatus('closed');
      this.scheduleReconnect();
    });
  }

  close(): void {
    this.closedByUser = true;
    this.connectAttempt++;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.socket?.close(1000, 'client closed');
    this.socket = undefined;
    this.setStatus('closed');
  }

  /** Subscribe to a topic. Returns an unsubscribe function. */
  subscribe(topic: Topic, handler: EventHandler): () => void {
    let state = this.topics.get(topic);
    const isNew = state === undefined;
    if (state === undefined) {
      state = { handlers: new Set(), position: undefined };
      this.topics.set(topic, state);
    }
    state.handlers.add(handler);
    if (isNew && this.status === 'open') this.sendSubscribe([topic]);

    return () => {
      const s = this.topics.get(topic);
      if (s === undefined) return;
      s.handlers.delete(handler);
      if (s.handlers.size === 0) {
        this.topics.delete(topic);
        this.send({ type: 'unsubscribe', topics: [topic] });
      }
    };
  }

  // ---- internals -----------------------------------------------------------

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.options.onError?.({ code: 'BAD_SERVER_JSON', message: 'Unparseable server message' });
      return;
    }
    const result = WsServerMessageSchema.safeParse(parsed);
    if (!result.success) {
      this.options.onError?.({ code: 'INVALID_SERVER_MESSAGE', message: result.error.message });
      return;
    }
    const msg = result.data;
    switch (msg.type) {
      case 'hello': {
        const topics = [...this.topics.keys()];
        if (topics.length > 0) this.sendSubscribe(topics);
        return;
      }
      case 'subscribed': {
        const state = this.topics.get(msg.topic);
        if (state === undefined) return;
        if (state.position === undefined) {
          // First subscription: start from the current head; nothing to replay.
          state.position = { epoch: msg.epoch, seq: msg.seq };
        } else if (state.position.epoch !== msg.epoch) {
          // The hub restarted; a `resync` message follows, but don't wait for it.
          state.position = { epoch: msg.epoch, seq: msg.seq };
          this.options.onResync?.(msg.topic, 'epoch_changed');
        }
        this.options.onSubscribed?.(msg.topic);
        return;
      }
      case 'event': {
        const state = this.topics.get(msg.topic);
        if (state === undefined) return;
        const pos = state.position;
        if (pos?.epoch === msg.epoch) {
          if (msg.seq <= pos.seq) return; // duplicate (e.g. replay overlap)
          if (msg.seq !== pos.seq + 1) this.options.onResync?.(msg.topic, 'gap');
        } else if (pos !== undefined) {
          this.options.onResync?.(msg.topic, 'epoch_changed');
        }
        state.position = { epoch: msg.epoch, seq: msg.seq };
        for (const handler of state.handlers) handler(msg);
        return;
      }
      case 'resync': {
        const state = this.topics.get(msg.topic);
        if (state === undefined) return;
        state.position = { epoch: msg.epoch, seq: msg.seq };
        this.options.onResync?.(msg.topic, msg.reason);
        return;
      }
      case 'error': {
        this.options.onError?.({ code: msg.code, message: msg.message });
        return;
      }
      case 'unsubscribed':
      case 'pong':
        return;
    }
  }

  private sendSubscribe(topics: Topic[]): void {
    const since: Record<string, SincePosition> = {};
    for (const t of topics) {
      const pos = this.topics.get(t)?.position;
      if (pos !== undefined) since[t] = pos;
    }
    const msg: WsClientMessage =
      Object.keys(since).length > 0
        ? { type: 'subscribe', topics, since }
        : { type: 'subscribe', topics };
    this.send(msg);
  }

  private send(message: WsClientMessage): void {
    const socket = this.socket;
    if (socket?.readyState !== WS_OPEN) return;
    socket.send(JSON.stringify(message));
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.options.reconnect === false) return;
    const { initial, max } = this.options.backoffMs ?? { initial: 500, max: 15_000 };
    const delay = Math.min(max, initial * 2 ** this.attempts);
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private setStatus(status: ClientStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.options.onStatus?.(status);
  }
}
