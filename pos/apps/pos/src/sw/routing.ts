/**
 * Which way the POS service worker answers one request (quality review backlog 3). Pure, so
 * every rule is tested without a browser; `worker.ts` is only the event shell around it.
 *
 * The worker exists for one case: the terminal reboots or reloads while the hub is down, and
 * the page must still open so the orders kept on this terminal can be reached. So it touches
 * as little as possible:
 * - `network-only`: the worker does not answer; the browser goes to the network as if there
 *   were no worker. Everything not listed below: the API and its socket (`/v1/`), other apps,
 *   other sites (Mapbox), anything but GET, and any request that asked to skip caches (the
 *   new-build check fetches the page with `cache: 'no-store'`: it must see the hub's page).
 * - `network-first-shell`: opening the POS page. The hub's page when it answers within the
 *   time limit, so a reachable hub always serves the newest build; the saved page otherwise.
 * - `network-first-file`: the few files of the shell that keep their name between builds
 *   (icons, the manifest): the hub's copy, the saved one when the hub does not answer.
 * - `cache-first-asset`: the build's own files under `assets/`. Their names carry a hash of
 *   their content, so a saved copy is always the right one.
 */
export type Strategy =
  'network-only' | 'network-first-shell' | 'network-first-file' | 'cache-first-asset';

/** What the worker knows about a request (the parts of a `Request` the rules read). */
export interface RequestFacts {
  url: string;
  method: string;
  /** `Request.mode`: `navigate` for opening a page. */
  mode: string;
  /** `Request.cache`. */
  cache?: string | undefined;
}

export interface ShellScope {
  /** The hub's origin, e.g. `https://hub.local:4000`. */
  origin: string;
  /** The app's base path with both slashes, e.g. `/pos/`. */
  base: string;
  /** Paths (no origin) saved at install, e.g. `/pos/index.html`, `/pos/icons/icon.svg`. */
  precached: ReadonlySet<string>;
}

/** Cache modes with which the page asked for the network's answer, not a saved one. */
const SKIP_CACHE_MODES = new Set(['no-store', 'reload', 'no-cache']);

/** The path the saved page is kept under. */
export function shellPath(base: string): string {
  return `${base}index.html`;
}

/** True for `/v1` and anything under it: the hub's API and its WebSocket, never touched. */
export function isApiPath(pathname: string): boolean {
  return pathname === '/v1' || pathname.startsWith('/v1/');
}

/** A page address of the app (no file extension, or its index.html), not a file in it. */
function isPageAddress(pathname: string, base: string): boolean {
  if (pathname === shellPath(base)) return true;
  const last = pathname.slice(pathname.lastIndexOf('/') + 1);
  return !last.includes('.');
}

export function chooseStrategy(request: RequestFacts, scope: ShellScope): Strategy {
  if (request.method.toUpperCase() !== 'GET') return 'network-only';
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return 'network-only';
  }
  if (url.origin !== scope.origin) return 'network-only';
  const path = url.pathname;
  if (isApiPath(path)) return 'network-only';
  if (!path.startsWith(scope.base)) return 'network-only';
  if (request.cache !== undefined && SKIP_CACHE_MODES.has(request.cache)) return 'network-only';
  if (request.mode === 'navigate')
    return isPageAddress(path, scope.base) ? 'network-first-shell' : 'network-only';
  if (path.startsWith(`${scope.base}assets/`)) return 'cache-first-asset';
  // The page itself fetched by a script (not opened) is the hub's business: never answered here.
  if (path === shellPath(scope.base) || path === scope.base) return 'network-only';
  return scope.precached.has(path) ? 'network-first-file' : 'network-only';
}
