import { useEffect, useRef, useState } from 'react';
import type { StatusState } from '@cassidys/ui';
import { REQUEST_TIMEOUT_MS, deadline } from '../api/request';

/**
 * Job 2 (w84): a terminal left open after an upgrade keeps running the old app against the
 * new hub. Vite names each built file by its content, so the module script in `index.html`
 * changes with every build: fetch the page fresh and compare it with the one running.
 */

/** How often a terminal looks for a new build. */
export const NEW_BUILD_CHECK_MS = 5 * 60_000;

export type BuildCheck = 'same' | 'new' | 'unknown';

/** The module scripts of a page, as absolute URLs, sorted. */
export function moduleScripts(root: ParentNode, base: string): string[] {
  const urls: string[] = [];
  for (const script of root.querySelectorAll('script[type="module"][src]')) {
    const src = script.getAttribute('src');
    if (src === null || src.trim() === '') continue;
    try {
      urls.push(new URL(src, base).href);
    } catch {
      // A src no browser could load says nothing about the build.
    }
  }
  return [...new Set(urls)].sort();
}

/** The module scripts named in an HTML page. */
export function scriptsInHtml(html: string, base: string): string[] {
  return moduleScripts(new DOMParser().parseFromString(html, 'text/html'), base);
}

/**
 * Same scripts: the same build. Different: a new build. Either side without a module script
 * (a page that failed to load, an error page, a test without a page) says nothing: unknown.
 */
export function compareBuilds(running: readonly string[], served: readonly string[]): BuildCheck {
  if (running.length === 0 || served.length === 0) return 'unknown';
  const a = [...new Set(running)].sort();
  const b = [...new Set(served)].sort();
  return a.length === b.length && a.every((url, i) => url === b[i]) ? 'same' : 'new';
}

/** What the shell does with a new build, given what the terminal is doing. */
export type UpdateAction = 'reload' | 'notice' | 'none';

export interface UpdateSituation {
  ready: boolean;
  /** Someone is signed in and past the sign-in screen. */
  signedIn: boolean;
  /** An order is on screen (being taken or changed). */
  orderOpen: boolean;
  /** Hub calls waiting on this terminal. */
  queued: number;
  /** Running on the in-memory store: a reload would lose whatever it holds. */
  memoryOnly: boolean;
}

/**
 * Nobody signed in (or the sign-in screen showing): reload by itself, unless changes are
 * queued on this terminal or it keeps them only in memory. Otherwise: the quiet notice.
 */
export function updateAction(s: UpdateSituation): UpdateAction {
  if (!s.ready) return 'none';
  if (s.signedIn) return 'notice';
  return s.queued === 0 && !s.memoryOnly ? 'reload' : 'none';
}

/** "Update now" is pressable only when nothing in progress could be lost. */
export function canUpdateNow(s: UpdateSituation): boolean {
  return s.ready && !s.orderOpen && s.queued === 0 && !s.memoryOnly;
}

/** The app's own page, fetched past every cache; undefined when it could not be had. */
export async function fetchServedPage(): Promise<{ html: string; url: string } | undefined> {
  const url = new URL(import.meta.env.BASE_URL, window.location.href).href;
  const limit = deadline(REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'text/html' },
      signal: limit.signal,
    });
    if (!res.ok) return undefined;
    return { html: await res.text(), url };
  } catch {
    return undefined;
  } finally {
    limit.done();
  }
}

export interface NewBuildOptions {
  /** The hub light: coming back after being away is a moment to look. */
  hub: StatusState;
  /** Tests hand in a page. */
  fetchPage?: () => Promise<{ html: string; url: string } | undefined>;
  /** The scripts of the app running now (default: this document's). */
  running?: () => string[];
  intervalMs?: number;
}

/** True once a newer build is being served than the one running. It never turns back. */
export function useNewBuild({
  hub,
  fetchPage = fetchServedPage,
  running = () => moduleScripts(document, document.baseURI),
  intervalMs = NEW_BUILD_CHECK_MS,
}: NewBuildOptions): boolean {
  const [ready, setReady] = useState(false);
  const deps = useRef({ fetchPage, running });
  deps.current = { fetchPage, running };
  const check = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    if (ready) return;
    let cancelled = false,
      pending = false;
    const look = async () => {
      if (pending) return;
      pending = true;
      try {
        const page = await deps.current.fetchPage();
        if (cancelled || page === undefined) return;
        const verdict = compareBuilds(deps.current.running(), scriptsInHtml(page.html, page.url));
        if (verdict === 'new') setReady(true);
      } catch {
        // Unknown: do nothing, look again later.
      } finally {
        pending = false;
      }
    };
    check.current = () => {
      void look();
    };
    const timer = setInterval(() => {
      void look();
    }, intervalMs);
    return () => {
      cancelled = true;
      check.current = undefined;
      clearInterval(timer);
    };
  }, [ready, intervalMs]);

  // Back after being away (an upgrade restarts the hub): look now.
  const wasAway = useRef(false);
  useEffect(() => {
    if (hub === 'down' || hub === 'degraded') {
      wasAway.current = true;
      return;
    }
    if (hub === 'ok' && wasAway.current) {
      wasAway.current = false;
      check.current?.();
    }
  }, [hub]);

  return ready;
}
