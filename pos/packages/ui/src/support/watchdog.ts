import type { ClientErrorReport, SupportApp } from '@cassidys/contracts';
import { TICK_MS } from './freezeWatch';
import type { FromWorker, ToWorker } from './freezeWorker';

/**
 * Support S0: the page side of the freeze watchdog. Ticks the worker every second and tells it
 * when the page is hidden or being closed. Without Worker support (or when the browser refuses
 * to start one) the reporter simply runs without a watchdog.
 */

/** What the page needs of a Worker; tests hand in a fake. */
export interface WorkerLike {
  postMessage(message: ToWorker): void;
  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; preventDefault?: () => void }) => void,
  ): void;
  terminate(): void;
}

/**
 * The real worker. Vite finds `new Worker(new URL(…, import.meta.url))` and builds the file
 * next to the app's own scripts (served by the hub from 'self', which the page policy allows).
 * Known limit: it is a module worker. A browser without Worker gets undefined here, and one
 * that cannot run module workers fails to load it (the 'error' listener below stops it); either
 * way that screen has no freeze watcher, and the rest of the reporter works as before.
 */
export function createFreezeWorker(): WorkerLike | undefined {
  if (typeof Worker === 'undefined') return undefined;
  return new Worker(new URL('./freeze.worker.ts', import.meta.url), {
    type: 'module',
    name: 'freeze-watch',
  });
}

export interface WatchdogOptions {
  createWorker: () => WorkerLike | undefined;
  /** The hub's origin, e.g. `https://hub.local`: the worker sends from there. */
  hubUrl: string;
  deviceToken: () => string | undefined;
  app: SupportApp;
  appVersion: string;
  screen: () => string | undefined;
  /** A final FREEZE report the worker could not deliver: the page queues it. */
  onUnsent: (report: ClientErrorReport) => void;
}

/** Re-read the device token this often (in ticks): a screen may be paired after start. */
const TOKEN_EVERY_TICKS = 30;

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Starts the watchdog; returns its stop, or undefined when no worker could be had. */
export function startWatchdog(options: WatchdogOptions): (() => void) | undefined {
  let worker: WorkerLike | undefined;
  try {
    worker = options.createWorker();
  } catch {
    return undefined;
  }
  if (worker === undefined) return undefined;
  const w = worker;
  let alive = true;
  let ticks = 0;
  let lastToken: string | undefined;

  const post = (message: ToWorker) => {
    if (!alive) return;
    try {
      w.postMessage(message);
    } catch {
      stop();
    }
  };
  const readToken = () => {
    try {
      return options.deviceToken();
    } catch {
      return undefined;
    }
  };
  const readScreen = () => {
    try {
      return options.screen();
    } catch {
      return undefined;
    }
  };

  const onVisibility = () => {
    post({ type: 'hidden', hidden: isHidden() });
  };
  const onPageHide = () => {
    post({ type: 'closing', closing: true });
  };
  const onPageShow = () => {
    post({ type: 'closing', closing: false });
  };

  const interval = setInterval(() => {
    ticks += 1;
    if (ticks % TOKEN_EVERY_TICKS === 0) {
      const token = readToken();
      if (token !== lastToken) {
        lastToken = token;
        post({ type: 'token', token });
      }
    }
    post({ type: 'tick', screen: readScreen() });
  }, TICK_MS);

  function stop() {
    if (!alive) return;
    try {
      w.postMessage({ type: 'stop' });
    } catch {
      // gone already
    }
    alive = false;
    clearInterval(interval);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    try {
      w.terminate();
    } catch {
      // gone already
    }
  }

  w.addEventListener('message', (event) => {
    try {
      const data = event.data as Partial<FromWorker> | null;
      if (data !== null && typeof data === 'object' && data.type === 'unsent' && data.report)
        options.onUnsent(data.report);
    } catch {
      // never throw from the watchdog
    }
  });
  // A worker the policy refused, or one that failed: stop it quietly, no watchdog.
  w.addEventListener('error', (event) => {
    try {
      event.preventDefault?.();
    } catch {
      // ignore
    }
    stop();
  });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);

  lastToken = readToken();
  post({
    type: 'start',
    hubUrl: options.hubUrl,
    token: lastToken,
    app: options.app,
    appVersion: options.appVersion,
    screen: readScreen(),
    hidden: isHidden(),
  });
  return stop;
}
