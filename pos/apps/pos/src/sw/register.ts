import { WORKER_FILE } from './manifest';

/** The parts of the browser the registration reads (tests hand in fakes). */
export interface RegisterEnv {
  /** A production build (the worker file exists only there). */
  production: boolean;
  /** The app's base path, e.g. `/pos/`. */
  base: string;
  /** `window.isSecureContext`: https, or localhost. Browsers allow workers only there. */
  secure: boolean;
  /** `navigator.serviceWorker`, when the browser has it. */
  container:
    | {
        register: (
          url: string,
          options: { scope: string; updateViaCache: 'none' },
        ) => Promise<unknown>;
      }
    | undefined;
  /** Runs `start` once the page has loaded (after the first render). */
  whenLoaded: (start: () => void) => void;
}

/**
 * Registers the POS service worker (quality review backlog 3) so the page opens with the hub
 * down. Only in a production build, only on a secure page, after the page has loaded. Any
 * failure is ignored: without the worker the POS works exactly as before, it just cannot open
 * while the hub is down. Returns whether a registration was started.
 */
export function registerServiceWorker(env: RegisterEnv): boolean {
  if (!env.production || !env.secure || env.container === undefined) return false;
  const { container } = env;
  env.whenLoaded(() => {
    try {
      // `updateViaCache: 'none'`: the browser checks the hub for a new worker past its cache.
      void container
        .register(`${env.base}${WORKER_FILE}`, { scope: env.base, updateViaCache: 'none' })
        .catch(() => undefined);
    } catch {
      // A browser that throws instead of rejecting: the same, no worker.
    }
  });
  return true;
}

/** The real browser's answers for `registerServiceWorker`. */
export function browserEnv(): RegisterEnv {
  return {
    production: import.meta.env.PROD,
    base: import.meta.env.BASE_URL,
    secure: window.isSecureContext,
    container: 'serviceWorker' in navigator ? navigator.serviceWorker : undefined,
    whenLoaded: (start) => {
      if (document.readyState === 'complete') setTimeout(start, 0);
      else window.addEventListener('load', start, { once: true });
    },
  };
}
