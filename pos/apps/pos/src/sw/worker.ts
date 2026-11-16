/**
 * The POS service worker (quality review backlog 3), built by the plugin in `vite.config.ts`
 * into `sw.js` at the app root. A thin event shell: every decision is in the tested modules
 * beside it (`routing`, `strategies`, `caches`, `precache`), which the tests cover; this
 * shell itself only runs in a browser.
 *
 * Updates: no `skipWaiting`, no `clients.claim`. A new build's worker installs beside this
 * one and takes over once no page of the old one is open (a terminal restart). Until then
 * this one keeps serving: opening the page goes to the hub first (the newest page whenever
 * the hub answers), hashed files come from whichever saved build has them (the same name is
 * the same content), and with the hub away the page opens from the newest complete saved
 * build. Nothing is swapped under a page that is running.
 *
 * Plain script, no imports at run time: the plugin refuses a build where it is not.
 */
import {
  buildIdOfCache,
  cachesToDelete,
  cacheName,
  nextInstallNumber,
  notePath,
  parseNote,
  pickShell,
} from './caches';
import type { SavedShell, ShellNote } from './caches';
import type { WorkerManifest } from './manifest';
import { chooseStrategy, shellPath } from './routing';
import { NETWORK_FIRST_TIMEOUT_MS, cacheFirst, networkFirst } from './strategies';

declare const __CASSIDYS_SW_MANIFEST__: WorkerManifest;

/** The parts of the service worker scope used here (the app's TypeScript has the DOM lib). */
interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  readonly request: Request;
  respondWith(response: Promise<Response>): void;
}
interface WorkerScopeLike {
  readonly location: { readonly origin: string };
  addEventListener(
    type: 'install' | 'activate',
    listener: (event: ExtendableEventLike) => void,
  ): void;
  addEventListener(type: 'fetch', listener: (event: FetchEventLike) => void): void;
}

const manifest = __CASSIDYS_SW_MANIFEST__;
const scope = self as unknown as WorkerScopeLike;
const own = cacheName(manifest.buildId);
const precached = new Set(manifest.files);
const timer = {
  set: (run: () => void, ms: number): unknown => setTimeout(run, ms),
  clear: (handle: unknown) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** Our caches on this origin, in creation order, each with its note if it is complete. */
async function savedShells(): Promise<SavedShell[]> {
  const shells: SavedShell[] = [];
  for (const name of await caches.keys()) {
    if (buildIdOfCache(name) === undefined) continue;
    try {
      const cache = await caches.open(name);
      const response = await cache.match(notePath(manifest.base));
      shells.push({ name, note: parseNote(response ? await response.json() : undefined) });
    } catch {
      shells.push({ name });
    }
  }
  return shells;
}

/** A hashed file from any of our saved builds (same name, same content). */
async function savedAsset(request: Request): Promise<Response | undefined> {
  for (const shell of await savedShells()) {
    if (shell.note === undefined) continue;
    const hit = await (await caches.open(shell.name)).match(request);
    if (hit) return hit;
  }
  return undefined;
}

/** `path` from the newest complete saved build. */
async function savedFromNewest(path: string): Promise<Response | undefined> {
  const name = pickShell(await savedShells(), manifest.buildId);
  if (name === undefined) return undefined;
  return (await caches.open(name)).match(path);
}

scope.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(own);
      // Past the browser's HTTP cache: the hub's current files, not a copy from an hour ago.
      await cache.addAll(manifest.files.map((path) => new Request(path, { cache: 'reload' })));
      const note: ShellNote = {
        buildId: manifest.buildId,
        installed: nextInstallNumber(await savedShells()),
      };
      // Last: only a cache holding every file has a note (see caches.ts).
      await cache.put(
        notePath(manifest.base),
        new Response(JSON.stringify(note), { headers: { 'content-type': 'application/json' } }),
      );
    })(),
  );
});

scope.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const shells = await savedShells();
      const mine = shells.find((shell) => shell.name === own)?.note;
      if (mine === undefined) return; // never delete anything without knowing what is ours
      for (const name of cachesToDelete(shells, mine)) await caches.delete(name);
    })(),
  );
});

scope.addEventListener('fetch', (event) => {
  const { request } = event;
  const strategy = chooseStrategy(
    { url: request.url, method: request.method, mode: request.mode, cache: request.cache },
    { origin: scope.location.origin, base: manifest.base, precached },
  );
  switch (strategy) {
    case 'network-only':
      return; // not answered: the browser goes to the network as if there were no worker
    case 'network-first-shell':
      event.respondWith(
        networkFirst({
          network: () => fetch(request),
          saved: () => savedFromNewest(shellPath(manifest.base)),
          timeoutMs: NETWORK_FIRST_TIMEOUT_MS,
          timer,
        }),
      );
      return;
    case 'network-first-file':
      event.respondWith(
        networkFirst({
          network: () => fetch(request),
          saved: () => savedFromNewest(new URL(request.url).pathname),
          timeoutMs: NETWORK_FIRST_TIMEOUT_MS,
          timer,
        }),
      );
      return;
    case 'cache-first-asset':
      event.respondWith(
        cacheFirst({
          saved: () => savedAsset(request),
          network: () => fetch(request),
        }),
      );
      return;
  }
});
