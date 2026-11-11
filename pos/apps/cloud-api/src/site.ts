import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SiteFile } from '@cassidys/ordering';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  webmanifest: 'application/manifest+json',
  woff2: 'font/woff2',
};

/**
 * Reads the built storefront into memory, once, at start: URL path to file. Requests are
 * then answered from this map only, so nothing a visitor types ever names a file on disk.
 * Files of a kind the storefront does not use are left out.
 */
export function loadSite(dir: string): Map<string, SiteFile> {
  const site = new Map<string, SiteFile>();
  const walk = (folder: string, prefix: string): void => {
    for (const name of readdirSync(folder)) {
      const full = join(folder, name);
      if (statSync(full).isDirectory()) {
        walk(full, `${prefix}/${name}`);
        continue;
      }
      const type = TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
      if (type !== undefined) site.set(`${prefix}/${name}`, { body: readFileSync(full), type });
    }
  };
  walk(dir, '');
  return site;
}
