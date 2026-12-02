import type { Clock, IdGen } from '@cassidys/domain';
import type {
  ResyncReason,
  SincePosition,
  Topic,
  WsEvent,
  WsServerMessage,
} from '@cassidys/contracts';

/** Something that can receive server messages (a WebSocket connection, or a test double). */
export interface Subscriber {
  readonly id: string;
  send(message: WsServerMessage): void;
}

export type SubscribeResult =
  | { kind: 'ok'; latestSeq: number; replay: readonly WsEvent[] }
  | { kind: 'resync'; latestSeq: number; reason: ResyncReason };

export interface RealtimeHubOptions {
  clock: Clock;
  idGen: IdGen;
  /** Events kept per topic for replay to reconnecting clients. */
  bufferSize?: number;
}

/**
 * In-process fan-out of typed events to subscribed connections (BLUEPRINT §11.3,
 * M1-T11). Per-topic sequence numbers let clients detect gaps; a bounded replay
 * buffer lets a client that blinked (Wi-Fi hiccup, tablet sleep) catch up
 * without a full REST resync. `epoch` changes whenever the hub restarts, so
 * clients never trust a seq from a previous process.
 *
 * Durability is not this class's job: events that must survive a crash go
 * through the outbox (M1-T10) and are published here after commit.
 */
export class RealtimeHub {
  readonly epoch: string;
  private readonly clock: Clock;
  private readonly bufferSize: number;
  private readonly seqs = new Map<Topic, number>();
  private readonly buffers = new Map<Topic, WsEvent[]>();
  private readonly subscribers = new Map<Topic, Map<string, Subscriber>>();
  private readonly topicsBySubscriber = new Map<string, Set<Topic>>();
  /** Recently published outbox event ids (R-15), oldest first, bounded like the buffers. */
  private readonly published = new Map<string, WsEvent>();
  /** Set by the socket layer: closes a device's open connections (A6-05). */
  private deviceCloser: ((deviceId: string) => number) | undefined;

  constructor(options: RealtimeHubOptions) {
    this.clock = options.clock;
    this.bufferSize = options.bufferSize ?? 1000;
    this.epoch = options.idGen.next();
  }

  latestSeq(topic: Topic): number {
    return this.seqs.get(topic) ?? 0;
  }

  /**
   * Assign the next seq, buffer the event and deliver it to current subscribers. With
   * `eventId` (the outbox event's id), a second delivery of the same event is ignored: the
   * outbox delivers at least once, and a terminal must hear each event once (R-15).
   */
  publish(topic: Topic, eventType: string, payload: unknown, eventId?: string): WsEvent {
    if (eventId !== undefined) {
      const seen = this.published.get(eventId);
      if (seen !== undefined) return seen;
    }
    const seq = this.latestSeq(topic) + 1;
    this.seqs.set(topic, seq);
    const event: WsEvent = {
      type: 'event',
      topic,
      epoch: this.epoch,
      seq,
      eventType,
      payload,
      ts: this.clock.nowIso(),
    };

    let buffer = this.buffers.get(topic);
    if (buffer === undefined) {
      buffer = [];
      this.buffers.set(topic, buffer);
    }
    buffer.push(event);
    if (buffer.length > this.bufferSize) buffer.splice(0, buffer.length - this.bufferSize);

    if (eventId !== undefined) {
      this.published.set(eventId, event);
      // Keep as many ids as the buffers keep events per topic, across a few busy topics.
      if (this.published.size > this.bufferSize * 4) {
        const oldest = this.published.keys().next();
        if (oldest.done !== true) this.published.delete(oldest.value);
      }
    }

    const subs = this.subscribers.get(topic);
    if (subs !== undefined) {
      for (const sub of subs.values()) sub.send(event);
    }
    return event;
  }

  /**
   * Subscribe a connection to a topic. With `since`, work out whether the
   * missed events can be replayed from the buffer or the client must resync.
   */
  subscribe(subscriber: Subscriber, topic: Topic, since?: SincePosition): SubscribeResult {
    let subs = this.subscribers.get(topic);
    if (subs === undefined) {
      subs = new Map();
      this.subscribers.set(topic, subs);
    }
    subs.set(subscriber.id, subscriber);

    let topics = this.topicsBySubscriber.get(subscriber.id);
    if (topics === undefined) {
      topics = new Set();
      this.topicsBySubscriber.set(subscriber.id, topics);
    }
    topics.add(topic);

    const latestSeq = this.latestSeq(topic);
    if (since === undefined) return { kind: 'ok', latestSeq, replay: [] };
    if (since.epoch !== this.epoch) return { kind: 'resync', latestSeq, reason: 'epoch_changed' };
    if (since.seq > latestSeq) return { kind: 'resync', latestSeq, reason: 'unknown_since' };
    if (since.seq === latestSeq) return { kind: 'ok', latestSeq, replay: [] };

    const buffer = this.buffers.get(topic) ?? [];
    const oldestBuffered = buffer[0]?.seq ?? latestSeq + 1;
    // We can replay only if every event after `since.seq` is still buffered.
    if (oldestBuffered > since.seq + 1)
      return { kind: 'resync', latestSeq, reason: 'buffer_overflow' };
    const replay = buffer.filter((e) => e.seq > since.seq);
    return { kind: 'ok', latestSeq, replay };
  }

  unsubscribe(subscriber: Subscriber, topic: Topic): void {
    this.subscribers.get(topic)?.delete(subscriber.id);
    this.topicsBySubscriber.get(subscriber.id)?.delete(topic);
  }

  /** Drop every subscription of a connection (on close). */
  removeSubscriber(subscriber: Subscriber): void {
    const topics = this.topicsBySubscriber.get(subscriber.id);
    if (topics !== undefined) {
      for (const t of topics) this.subscribers.get(t)?.delete(subscriber.id);
    }
    this.topicsBySubscriber.delete(subscriber.id);
  }

  /** The socket layer says how to close a device's connections; returns an unregister. */
  setDeviceCloser(closer: (deviceId: string) => number): () => void {
    this.deviceCloser = closer;
    return () => {
      if (this.deviceCloser === closer) this.deviceCloser = undefined;
    };
  }

  /**
   * A revoked device must stop hearing orders and money at once, not at the next periodic
   * check (A6-05). Returns how many connections were closed.
   */
  closeDevice(deviceId: string): number {
    return this.deviceCloser?.(deviceId) ?? 0;
  }

  stats(): { topics: number; subscribers: number; buffered: number } {
    let buffered = 0;
    for (const b of this.buffers.values()) buffered += b.length;
    return { topics: this.seqs.size, subscribers: this.topicsBySubscriber.size, buffered };
  }
}
