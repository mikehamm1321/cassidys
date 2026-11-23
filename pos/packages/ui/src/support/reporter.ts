import {
  CLIENT_ERROR_BATCH_MAX,
  SCREEN_CHECK_IN_SECONDS,
  type ClientErrorKind,
  type ClientErrorReport,
  type SupportApp,
} from '@cassidys/contracts';
import {
  COUNT_MAX,
  buildReport,
  clip,
  describe,
  groupKey,
  isExtensionStack,
  shortHash,
  validScreen,
} from './report';
import { createFreezeWorker, startWatchdog, type WorkerLike } from './watchdog';

/**
 * Support S0 (docs/specifications/SUPPORT_AGENTS.md §4.1): every hub screen tells the hub when
 * it crashes, hits an uncaught error or an unhandled promise, or freezes, and checks in every
 * SCREEN_CHECK_IN_SECONDS. Invisible to staff: no UI, no focus, at most one console line per
 * run of failures. It never throws, never reports its own errors, and never floods the hub: a
 * hub that cannot be reached is normal in this shop.
 */

/** How the reporter reaches the hub. The app's adapter adds the device token. */
export type SupportSend = (
  path: string,
  body: unknown,
  options: { keepalive: boolean },
) => Promise<{ status: number }>;

export interface SupportReporterOptions {
  app: SupportApp;
  appVersion: string;
  send: SupportSend;
  /** The app's short name for what is on screen ("order"); dropped unless it fits the contract. */
  screen?: () => string | undefined;
  now?: () => number;
  /** Where the crash marker is kept: sessionStorage by default. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  /** For the freeze watchdog (it sends by itself) and to keep the token out of any report. */
  deviceToken?: () => string | undefined;
  /** The hub's origin for the freeze watchdog; without it there is no watchdog. */
  hubUrl?: string;
  /** Tests hand in a fake worker; undefined means no watchdog. */
  createWorker?: () => WorkerLike | undefined;
  /** This page load; distinguishes a reload from a second crash in the same load. */
  loadId?: string;
  /** Where the one line per failure goes; the console by default. */
  log?: (line: string) => void;
}

export interface SupportReporter {
  /** For the ErrorBoundary's onError: the crash screen was shown. Sent right away. */
  crash(error: unknown, componentStack: string): void;
  start(): void;
  stop(): void;
}

/** A batch goes out at most this often. */
export const BATCH_EVERY_MS = 5_000;
/** Reports a screen sends in a minute at most; then nothing until the minute has passed. */
export const REPORTS_PER_MINUTE = 30;
/** Reports kept while the hub cannot be reached. */
export const PENDING_MAX = 20;
/** After a failed send, wait at least this long, doubling up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 5_000;
export const RETRY_MAX_MS = 60_000;

export const CHECK_IN_PATH = '/v1/screens/check-in';
export const CLIENT_ERRORS_PATH = '/v1/client-errors';

const MINUTE_MS = 60_000;
const MARKER_KEY = 'cassidys.support.crashes';
const MARKER_MAX = 10;
/** A keepalive request body may not exceed 64 KiB; leave room. */
const KEEPALIVE_BYTES_MAX = 60_000;

type Outcome = 'ok' | 'retry' | 'drop';

const outcomeOf = (status: number): Outcome => {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 0 || status === 408 || status === 429 || status >= 500) return 'retry';
  // Any other refusal (a body the hub would not take, a device it does not know) will not
  // change by sending it again.
  return 'drop';
};

const defaultStorage = (): Pick<Storage, 'getItem' | 'setItem'> | undefined => {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
};

const defaultLoadId = (): string => {
  try {
    if (typeof performance !== 'undefined' && performance.timeOrigin > 0)
      return String(performance.timeOrigin);
  } catch {
    // fall through
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const SCRIPT_ERROR = /^(uncaught )?script error\.?$/i;
/** Benign browser notices that are not faults of the screen. */
const BROWSER_NOISE =
  /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/;

export function createSupportReporter(options: SupportReporterOptions): SupportReporter {
  const now = options.now ?? (() => Date.now());
  const app = options.app;
  const appVersion = clip(options.appVersion.trim(), 40) || 'unknown';
  const loadId = options.loadId ?? defaultLoadId();
  const storage = 'storage' in options ? options.storage : defaultStorage();
  const log =
    options.log ??
    ((line: string) => {
      console.warn(line);
    });

  /** Grouped reports waiting to go, oldest first, by groupKey. */
  let queue = new Map<string, ClientErrorReport>();
  let inflight = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBatchAt = Number.NEGATIVE_INFINITY;
  let retryAt = Number.NEGATIVE_INFINITY;
  let retryDelay = RETRY_FIRST_MS;
  let windowStart = Number.NEGATIVE_INFINITY;
  let windowCount = 0;
  /** In a run of failed sends: one console line for the whole run. */
  let failing = false;
  /** Inside the reporter's own code: an error event now is ours, not the app's. */
  let busy = 0;
  let started = false;
  let checkInTimer: ReturnType<typeof setInterval> | undefined;
  let stopWatchdog: (() => void) | undefined;
  const ownErrors = new WeakSet<object>();
  /** Errors already reported as a CRASH: the same object reaching window.onerror is not new. */
  const crashed = new WeakSet<object>();
  const crashesThisLoad = new Set<string>();

  /** Runs reporter code so nothing escapes and nothing it throws is reported. */
  const guard = (fn: () => void): void => {
    busy += 1;
    try {
      fn();
    } catch (error) {
      if (typeof error === 'object' && error !== null) ownErrors.add(error);
    } finally {
      busy -= 1;
    }
  };

  const secrets = (): string[] => {
    try {
      const token = options.deviceToken?.();
      return token === undefined || token === '' ? [] : [token];
    } catch {
      return [];
    }
  };
  const currentScreen = (): string | undefined => {
    try {
      return validScreen(options.screen?.());
    } catch {
      return undefined;
    }
  };

  const make = (
    kind: ClientErrorKind,
    message: string,
    stack: string | undefined,
    componentStack?: string,
  ): ClientErrorReport =>
    buildReport({
      app,
      appVersion,
      kind,
      message,
      stack,
      componentStack,
      screen: currentScreen(),
      occurredAtMs: now(),
      secrets: secrets(),
    });

  const noteOutcome = (outcome: Outcome, status: number | 'error') => {
    if (outcome === 'ok') {
      failing = false;
      retryDelay = RETRY_FIRST_MS;
      return;
    }
    if (!failing) {
      failing = true;
      try {
        log(
          `support: the hub did not take this screen's report (${String(status)}); kept for later`,
        );
      } catch {
        // a console that throws is not our problem to report
      }
    }
  };

  /** Sends; resolves to what to do with the body. Never rejects. */
  const deliver = async (path: string, body: unknown, keepalive: boolean): Promise<Outcome> => {
    let outcome: Outcome;
    let status: number | 'error' = 'error';
    try {
      const res = await options.send(path, body, { keepalive });
      status = typeof res.status === 'number' ? res.status : 0;
      outcome = outcomeOf(status);
    } catch (error) {
      if (typeof error === 'object' && error !== null) ownErrors.add(error);
      outcome = 'retry';
    }
    try {
      noteOutcome(outcome, status);
    } catch {
      // ignore
    }
    return outcome;
  };

  const rollWindow = (at: number) => {
    if (at - windowStart >= MINUTE_MS) {
      windowStart = at;
      windowCount = 0;
    }
  };
  const room = (at: number) => {
    rollWindow(at);
    return Math.max(0, REPORTS_PER_MINUTE - windowCount);
  };

  /** Adds reports to the queue, merging the same error into one with a count. */
  const enqueue = (reports: readonly ClientErrorReport[], first = false) => {
    const merged = new Map<string, ClientErrorReport>();
    const add = (r: ClientErrorReport) => {
      const key = groupKey(r);
      const held = merged.get(key);
      if (held !== undefined) {
        held.count = Math.min(COUNT_MAX, held.count + r.count);
        if (r.frozenMs !== undefined) held.frozenMs = Math.max(held.frozenMs ?? 0, r.frozenMs);
      } else if (merged.size < PENDING_MAX) {
        merged.set(key, { ...r });
      }
    };
    // Reports put back after a failed send keep their place at the front.
    if (first) {
      for (const r of reports) add(r);
      for (const r of queue.values()) add(r);
    } else {
      for (const r of queue.values()) add(r);
      for (const r of reports) add(r);
    }
    queue = merged;
  };

  const scheduleFlush = () => {
    if (flushTimer !== undefined || inflight || queue.size === 0 || !alive()) return;
    const at = now();
    rollWindow(at);
    let when = Math.max(at, lastBatchAt + BATCH_EVERY_MS, retryAt);
    if (windowCount >= REPORTS_PER_MINUTE) when = Math.max(when, windowStart + MINUTE_MS);
    flushTimer = setTimeout(
      () => {
        flushTimer = undefined;
        guard(flush);
      },
      Math.max(0, when - at),
    );
  };

  /** The reporter is wanted: started, or a crash was just told (it may be the last thing). */
  let crashSeen = false;
  const alive = () => started || crashSeen;

  const afterSend = (outcome: Outcome, batch: ClientErrorReport[]) => {
    if (outcome === 'retry') {
      retryAt = now() + retryDelay;
      retryDelay = Math.min(RETRY_MAX_MS, retryDelay * 2);
      enqueue(batch, true);
    }
    scheduleFlush();
  };

  const takeBatch = (max: number): ClientErrorReport[] => {
    const batch: ClientErrorReport[] = [];
    for (const [key, report] of queue) {
      if (batch.length >= max) break;
      batch.push(report);
      queue.delete(key);
    }
    return batch;
  };

  const flush = () => {
    if (inflight || queue.size === 0) return;
    const at = now();
    const free = room(at);
    if (free === 0 || at < retryAt || at < lastBatchAt + BATCH_EVERY_MS) {
      scheduleFlush();
      return;
    }
    const batch = takeBatch(Math.min(CLIENT_ERROR_BATCH_MAX, free));
    windowCount += batch.length;
    lastBatchAt = at;
    inflight = true;
    void deliver(CLIENT_ERRORS_PATH, { reports: batch }, false).then((outcome) => {
      inflight = false;
      guard(() => {
        afterSend(outcome, batch);
      });
    });
  };

  const report = (r: ClientErrorReport) => {
    enqueue([r]);
    scheduleFlush();
  };

  // ---- crash marker ---------------------------------------------------------------------

  /** True the first time this crash is seen in this page load (a reload starts afresh). */
  const firstInThisLoad = (fp: string): boolean => {
    if (crashesThisLoad.has(fp)) return false;
    crashesThisLoad.add(fp);
    try {
      const raw = storage?.getItem(MARKER_KEY) ?? null;
      let fps: string[] = [];
      if (raw !== null) {
        const parsed = JSON.parse(raw) as { load?: unknown; fps?: unknown };
        if (parsed.load === loadId && Array.isArray(parsed.fps))
          fps = parsed.fps.filter((x): x is string => typeof x === 'string');
      }
      if (fps.includes(fp)) return false;
      fps = [...fps, fp].slice(-MARKER_MAX);
      storage?.setItem(MARKER_KEY, JSON.stringify({ load: loadId, fps }));
    } catch {
      // storage refused or garbled: the in-memory set alone decides
    }
    return true;
  };

  // ---- entry points -----------------------------------------------------------------------

  const crash = (error: unknown, componentStack: string) => {
    guard(() => {
      crashSeen = true;
      if (typeof error === 'object' && error !== null) crashed.add(error);
      const { message, stack } = describe(error);
      if (isExtensionStack(stack)) return;
      const r = make('CRASH', message, stack, componentStack);
      const fp = shortHash(groupKey(r));
      const at = now();
      if (!firstInThisLoad(fp) || room(at) === 0) {
        report(r);
        return;
      }
      // Right away, and with keepalive: the next thing may be a reload.
      windowCount += 1;
      const body = { reports: [r] };
      void deliver(CLIENT_ERRORS_PATH, body, true).then((outcome) => {
        guard(() => {
          if (outcome === 'retry') afterSend(outcome, [r]);
        });
      });
    });
  };

  const onError = (event: Event) => {
    if (busy > 0) return;
    guard(() => {
      const e = event as ErrorEvent;
      const error: unknown = e.error;
      if (
        typeof error === 'object' &&
        error !== null &&
        (ownErrors.has(error) || crashed.has(error))
      )
        return;
      const eventMessage = typeof e.message === 'string' ? e.message : '';
      if ((error === null || error === undefined) && SCRIPT_ERROR.test(eventMessage.trim())) return;
      const described =
        error === null || error === undefined
          ? { message: eventMessage, stack: undefined }
          : describe(error);
      const filename = typeof e.filename === 'string' ? e.filename : '';
      if (isExtensionStack(described.stack) || isExtensionStack(filename)) return;
      // The browser's own notice that a layout pass was put off: harmless, and frequent.
      if (BROWSER_NOISE.test(described.message || eventMessage)) return;
      report(make('ERROR', described.message || eventMessage, described.stack));
    });
  };

  const onRejection = (event: Event) => {
    if (busy > 0) return;
    guard(() => {
      const reason: unknown = (event as PromiseRejectionEvent).reason;
      if (typeof reason === 'object' && reason !== null && ownErrors.has(reason)) return;
      const { message, stack } = describe(reason);
      if (isExtensionStack(stack)) return;
      report(make('REJECTION', message, stack));
    });
  };

  const checkIn = (closing: boolean) => {
    guard(() => {
      void deliver(CHECK_IN_PATH, { app, appVersion, closing }, closing);
    });
  };

  const onPageHide = () => {
    guard(() => {
      checkIn(true);
      // What is still waiting goes now, with keepalive, if the minute allows and it fits.
      if (queue.size === 0 || inflight) return;
      const free = room(now());
      if (free === 0) return;
      const batch = takeBatch(Math.min(CLIENT_ERROR_BATCH_MAX, free));
      while (batch.length > 1 && JSON.stringify({ reports: batch }).length > KEEPALIVE_BYTES_MAX) {
        const last = batch.pop();
        if (last !== undefined) enqueue([last], true);
      }
      if (JSON.stringify({ reports: batch }).length > KEEPALIVE_BYTES_MAX) {
        enqueue(batch, true);
        return;
      }
      windowCount += batch.length;
      lastBatchAt = now();
      inflight = true;
      void deliver(CLIENT_ERRORS_PATH, { reports: batch }, true).then((outcome) => {
        inflight = false;
        guard(() => {
          afterSend(outcome, batch);
        });
      });
    });
  };

  const onPageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) checkIn(false);
  };

  const start = () => {
    guard(() => {
      if (started) return;
      started = true;
      window.addEventListener('error', onError);
      window.addEventListener('unhandledrejection', onRejection);
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', onPageShow);
      checkIn(false);
      checkInTimer = setInterval(() => {
        checkIn(false);
      }, SCREEN_CHECK_IN_SECONDS * 1_000);
      if (options.hubUrl !== undefined) {
        const createWorker = options.createWorker ?? createFreezeWorker;
        stopWatchdog = startWatchdog({
          createWorker,
          hubUrl: options.hubUrl,
          deviceToken: () => options.deviceToken?.(),
          app,
          appVersion,
          screen: currentScreen,
          onUnsent: (r) => {
            guard(() => {
              report(r);
            });
          },
        });
      }
      scheduleFlush();
    });
  };

  const stop = () => {
    guard(() => {
      started = false;
      crashSeen = false;
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      if (checkInTimer !== undefined) clearInterval(checkInTimer);
      checkInTimer = undefined;
      if (flushTimer !== undefined) clearTimeout(flushTimer);
      flushTimer = undefined;
      stopWatchdog?.();
      stopWatchdog = undefined;
    });
  };

  return { crash, start, stop };
}
