import { useCallback, useEffect, useRef, useState } from 'react';
import { IdleTracker, idleTimes, type KeepAlive } from './idle';

/** What counts as someone at the computer. Typing is `keydown`; a tap is `pointerdown`. */
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const;
const TICK_MS = 1000;

export interface IdleWatchOptions {
  /** Only while someone is signed in. */
  enabled: boolean;
  idleSeconds: number;
  /** One cheap authenticated request the hub counts as activity. */
  keepAlive: () => Promise<void>;
  /** Nobody touched the page for the idle time: lock the screen. */
  onExpire: () => void;
  /** The clock (tests use fake timers, which fake this too). */
  now?: () => number;
}

export interface IdleWatch {
  /** Show "You will be signed out in 30 seconds". */
  warning: boolean;
  /** "Stay signed in": tell the hub now. */
  stay: () => void;
}

const systemNow = () => Date.now();

/**
 * Follows activity in the page while someone is signed in (see `idle.ts` for the rule):
 * at most one keep-alive a minute while the person works, a notice 30 s before the screen
 * locks, and the lock itself when nobody touched the page for the hub's idle time.
 */
export function useIdleWatch(options: IdleWatchOptions): IdleWatch {
  const { enabled, idleSeconds, now = systemNow } = options;
  const [warning, setWarning] = useState(false);
  const tracker = useRef<IdleTracker | undefined>(undefined);
  const scheduled = useRef<number | undefined>(undefined);
  // The latest callbacks, so the listeners below are attached once per sign-in.
  const keepAliveRef = useRef(options.keepAlive);
  const onExpireRef = useRef(options.onExpire);
  const nowRef = useRef(now);
  useEffect(() => {
    keepAliveRef.current = options.keepAlive;
    onExpireRef.current = options.onExpire;
    nowRef.current = now;
  });

  const send = useCallback(() => {
    const t = tracker.current;
    if (t === undefined) return;
    t.keptAlive(nowRef.current());
    // A 401 here is reported by the request helper (the timed-out dialog); a hub that cannot
    // be reached is no reason to lock anyone out.
    keepAliveRef.current().catch(() => undefined);
  }, []);

  const follow = useCallback(
    (next: KeepAlive) => {
      if (next.kind === 'now') send();
      else if (next.kind === 'at') {
        window.clearTimeout(scheduled.current);
        scheduled.current = window.setTimeout(
          () => {
            scheduled.current = undefined;
            send();
          },
          Math.max(0, next.at - nowRef.current()),
        );
      }
    },
    [send],
  );

  const check = useCallback(() => {
    const t = tracker.current;
    if (t === undefined) return;
    const phase = t.phase(nowRef.current());
    setWarning(phase === 'warning');
    if (phase === 'expired') {
      tracker.current = undefined;
      window.clearTimeout(scheduled.current);
      scheduled.current = undefined;
      onExpireRef.current();
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setWarning(false);
      return;
    }
    // Signing in (or the session check) was itself a request the hub saw.
    tracker.current = new IdleTracker(nowRef.current(), idleTimes(idleSeconds));
    const onActivity = () => {
      const t = tracker.current;
      if (t === undefined) return;
      follow(t.activity(nowRef.current()));
      if (t.phase(nowRef.current()) !== 'warning') setWarning(false);
    };
    for (const name of ACTIVITY_EVENTS) {
      window.addEventListener(name, onActivity, { capture: true, passive: true });
    }
    const tick = window.setInterval(check, TICK_MS);
    return () => {
      for (const name of ACTIVITY_EVENTS) {
        window.removeEventListener(name, onActivity, { capture: true });
      }
      window.clearInterval(tick);
      window.clearTimeout(scheduled.current);
      scheduled.current = undefined;
      tracker.current = undefined;
    };
    // Not on idleSeconds: a new idle time (read from the session) keeps the same tracker.
  }, [enabled, follow, check]);

  useEffect(() => {
    tracker.current?.setTimes(idleTimes(idleSeconds));
  }, [idleSeconds]);

  const stay = useCallback(() => {
    const t = tracker.current;
    if (t === undefined) return;
    const at = nowRef.current();
    const next = t.activity(at);
    setWarning(false);
    // The press itself (pointerdown) may have just told the hub: one request is enough.
    if (next.kind !== 'now' && at - t.lastKeptAlive() < TICK_MS) {
      follow(next);
      return;
    }
    // Otherwise the hub hears about it now, whatever was scheduled.
    window.clearTimeout(scheduled.current);
    scheduled.current = undefined;
    send();
  }, [send, follow]);

  return { warning, stay };
}
