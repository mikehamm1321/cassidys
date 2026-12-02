import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';

/**
 * M10-T03: the hub serves the built apps from its own address (BLUEPRINT §5, "Hub serves the
 * POS over HTTPS"), so a terminal needs only the hub's address and the apps reach the API on
 * the same origin (`/v1`). Each app is built with its own base (`/pos/`, `/kds/`, `/admin/`,
 * `/driver/`) into `apps/<app>/dist` under APPS_ROOT.
 *
 * Read-only and public (the apps hold no data; the API checks every request). Defence in depth
 * against reading anything else: the raw path is decoded once, any `..`, `.`-prefixed name,
 * backslash or NUL is refused, the resolved file must sit inside the app's real `dist`
 * folder (symbolic links included), and only regular files are sent. No directory listing.
 */
export const SERVED_APPS = ['pos', 'kds', 'admin', 'driver'] as const;

/** An app's service worker script, at the app root (the POS has one: backlog 3). */
export const SERVICE_WORKER_FILE = 'sw.js';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * The apps now share one origin (with the API): a strict policy keeps a script bug in one
 * from loading anything foreign (review finding). Scripts and styles from the hub only; the
 * API and its WebSocket on the same hub; pictures may be inline data (the menu icons).
 *
 * ADR-0016, ADR-0017: a page that draws the Mapbox map (the POS and the back office, and only while the hub has a public map
 * token) may also fetch Mapbox's style and map pictures and start the map's drawing worker,
 * which the library builds from a blob, and report map use to Mapbox (events.mapbox.com: its
 * terms count map starts; no customer data is in it). Scripts still come from the hub alone.
 *
 * Backlog 3: the POS registers a service worker from the hub (`/pos/sw.js`). CSP checks it
 * against `worker-src`, which falls back to `child-src`, then `script-src`, then
 * `default-src`: `script-src 'self'` allows it on every page, and the map pages' own
 * `worker-src 'self' blob:` allows it there. No new directive is needed.
 */
export function pagePolicy(map: boolean): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    map ? "img-src 'self' data: blob:" : "img-src 'self' data:",
    "font-src 'self' data:",
    map
      ? "connect-src 'self' ws: wss: https://api.mapbox.com https://*.tiles.mapbox.com https://events.mapbox.com"
      : "connect-src 'self' ws: wss:",
    ...(map ? ["worker-src 'self' blob:", "child-src 'self' blob:"] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
/** The apps that draw the map: the POS, and the back office's delivery area editor (ADR-0017). */
const MAP_APPS: readonly string[] = ['pos', 'admin'];

export interface AppsOptions {
  /** The folder holding `apps/<app>/dist` (the installed release). */
  root: string;
  /** Source maps show the code; a production hub leaves them out. */
  sourceMaps: boolean;
  /** The hub has a public map token: the POS page may reach Mapbox for the map (ADR-0016). */
  map?: boolean;
}

export const appRoutes: FastifyPluginCallback<AppsOptions> = (app, options, done) => {
  const dist = (name: string) => join(resolve(options.root), 'apps', name, 'dist');

  app.get('/', { config: { public: true } }, async (_request, reply) => {
    if (!(await isFile(join(dist('pos'), 'index.html'))))
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.redirect('/pos/', 302);
  });

  for (const name of SERVED_APPS) {
    app.get(`/${name}`, { config: { public: true } }, (_request, reply) =>
      reply.redirect(`/${name}/`, 301),
    );
    app.get(`/${name}/*`, { config: { public: true } }, (request, reply) =>
      serve(
        request,
        reply,
        name,
        dist(name),
        options.sourceMaps,
        pagePolicy(options.map === true && MAP_APPS.includes(name)),
      ),
    );
  }
  done();
};

async function serve(
  request: FastifyRequest,
  reply: FastifyReply,
  name: string,
  root: string,
  sourceMaps: boolean,
  policy: string,
): Promise<FastifyReply> {
  const notFound = () =>
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  // The raw path, without the query, after `/<app>/`; decoded exactly once here.
  const raw = (request.raw.url ?? '').split('?')[0]?.slice(name.length + 2) ?? '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return reply.status(400).send({ error: { code: 'BAD_PATH', message: 'Bad path' } });
  }
  const parts = decoded.split('/').filter((p) => p !== '');
  if (
    decoded.includes('\0') ||
    decoded.includes('\\') ||
    parts.some((p) => p.startsWith('.') || p.includes(':'))
  )
    return notFound();
  if (!sourceMaps && decoded.toLowerCase().endsWith('.map')) return notFound();

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return notFound(); // this app was not built
  }
  const index = join(realRoot, 'index.html');
  const target = parts.length === 0 ? index : resolve(realRoot, ...parts);
  let file: string | undefined = await inside(realRoot, target);
  if (file === undefined) {
    // An app address that is not a file (a screen) gets the app page; a missing file is 404.
    if (extname(decoded) !== '') return notFound();
    file = await inside(realRoot, index);
    if (file === undefined) return notFound();
  }
  // Judge the file by its real name, not the request: on Windows `ENV~1` (a short name) is
  // `.env` and `.MAP` is `.map` (review finding).
  const ext = extname(file).toLowerCase();
  if (
    relative(realRoot, file)
      .split(sep)
      .some((p) => p.startsWith('.'))
  )
    return notFound();
  if (!sourceMaps && ext === '.map') return notFound();
  const isPage = file === index || ext === '.html';
  // Backlog 3: an app's service worker at its root (`/pos/sw.js`) is asked again on every
  // load, so a new build is seen at once. Its scope is its own folder, the app: no
  // Service-Worker-Allowed header is needed.
  const isWorker = parts.length === 1 && parts[0] === SERVICE_WORKER_FILE;
  if (isPage) reply.header('content-security-policy', policy);
  // Streamed, so many requests at once never hold whole files in memory.
  const body = createReadStream(file);
  return reply
    .header('content-type', TYPES[ext] ?? 'application/octet-stream')
    .header(
      'cache-control',
      isPage || isWorker
        ? 'no-cache'
        : parts[0] === 'assets'
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600',
    )
    .send(body);
}

/** The file's real path when it is a regular file inside `realRoot`; undefined otherwise. */
async function inside(realRoot: string, path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return undefined;
    return (await stat(real)).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
