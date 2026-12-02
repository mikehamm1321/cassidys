/**
 * The back office's view of the hub's idle rule (BLUEPRINT §14: a session ends after
 * SESSION_IDLE_SECONDS without a request, two minutes by default).
 *
 * Typing in a form makes no hub request, so on its own the hub would end a busy manager's
 * session. This tracker turns real activity in the page (pointer, keys) into at most one cheap
 * authenticated request a minute, so the hub's idle clock follows the person; and it locks the
 * screen itself, a little before the hub would, once nobody has touched the page for the idle
 * time. A computer nobody touches still signs out on time: no activity, no request.
 *
 * Pure: times are plain milliseconds handed in by the caller.
 */

/** The hub only records a request as activity if 10 s passed since the last one it recorded. */
export const HUB_TOUCH_LAG_MS = 10_000;
/** The notice shows this long before the screen locks. */
export const WARN_MS = 30_000;
/** Activity reaches the hub at most this often. */
export const KEEP_ALIVE_EVERY_MS = 60_000;
/** The hub's default (SESSION_IDLE_SECONDS) when the session does not say. */
export const DEFAULT_IDLE_SECONDS = 120;

export interface IdleTimes {
  idleMs: number;
  /** Lock this much before the idle time, so the screen never outlives the hub's session. */
  slackMs: number;
  warnMs: number;
  keepAliveEveryMs: number;
}

/**
 * The times for an idle limit. Short limits (the hub allows down to 10 s) scale down so the
 * notice and the keep-alive still fit inside it.
 */
export function idleTimes(idleSeconds: number): IdleTimes {
  const idleMs = Math.max(10, idleSeconds) * 1000;
  const slackMs = Math.min(HUB_TOUCH_LAG_MS, Math.floor(idleMs / 6));
  const usable = idleMs - slackMs;
  const warnMs = Math.min(WARN_MS, Math.floor(usable / 3));
  return {
    idleMs,
    slackMs,
    warnMs,
    // Well inside the usable time, so a request sent after the last activity always lands
    // before the hub's own deadline (two minutes: once a minute).
    keepAliveEveryMs: Math.min(KEEP_ALIVE_EVERY_MS, usable - warnMs),
  };
}

export type IdlePhase = 'active' | 'warning' | 'expired';

/** What the caller should do after activity: send the request now, at a time, or nothing. */
export type KeepAlive = { kind: 'now' } | { kind: 'at'; at: number } | { kind: 'none' };

export class IdleTracker {
  private lastActivity: number;
  private lastKeepAlive: number;
  private scheduledAt: number | undefined;

  /** `now` is a moment the hub just saw (a sign-in or a session check). */
  constructor(
    now: number,
    private times: IdleTimes,
  ) {
    this.lastActivity = now;
    this.lastKeepAlive = now;
  }

  setTimes(times: IdleTimes): void {
    this.times = times;
  }

  /** The person touched the page. */
  activity(now: number): KeepAlive {
    this.lastActivity = Math.max(this.lastActivity, now);
    if (this.scheduledAt !== undefined) return { kind: 'none' };
    const due = this.lastKeepAlive + this.times.keepAliveEveryMs;
    if (now >= due) return { kind: 'now' };
    // Trailing: the last activity of a burst still reaches the hub, at most a minute late.
    this.scheduledAt = due;
    return { kind: 'at', at: due };
  }

  /** A request that counts as activity went to the hub. */
  keptAlive(now: number): void {
    this.lastKeepAlive = Math.max(this.lastKeepAlive, now);
    this.scheduledAt = undefined;
  }

  /** When the screen locks if nobody touches it. */
  lockAt(): number {
    return this.lastActivity + this.times.idleMs - this.times.slackMs;
  }

  phase(now: number): IdlePhase {
    const lock = this.lockAt();
    if (now >= lock) return 'expired';
    if (now >= lock - this.times.warnMs) return 'warning';
    return 'active';
  }

  /** Last request time the hub saw from us (tests and the keep-alive's own throttle). */
  lastKeptAlive(): number {
    return this.lastKeepAlive;
  }
}
