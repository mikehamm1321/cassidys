/**
 * The POS worker's saved shells: one cache per build, named with the build id. Pure rules for
 * which saved shell to open the page from and which to delete; `worker.ts` does the I/O.
 *
 * Every cache holds one whole build: `cache.addAll` saves all of its files or none, and the
 * worker writes the cache's note (`ShellNote`) only after that, so a cache with a note is
 * complete. Each install numbers its note one past the highest it finds, so the newest
 * install is known without trusting the terminal's clock.
 */

/** Caches of this app on this origin start with this (other apps on the hub have their own). */
export const CACHE_PREFIX = 'cassidys-pos-shell-';

/** Where in its cache a build keeps its note (a path no hub route answers). */
export function notePath(base: string): string {
  return `${base}__shell-note__`;
}

export function cacheName(buildId: string): string {
  return `${CACHE_PREFIX}${buildId}`;
}

/** The build id of one of our caches; undefined for any other cache on the origin. */
export function buildIdOfCache(name: string): string | undefined {
  if (!name.startsWith(CACHE_PREFIX)) return undefined;
  const id = name.slice(CACHE_PREFIX.length);
  return id === '' ? undefined : id;
}

/** Written into a cache once all of its build's files are in it. */
export interface ShellNote {
  buildId: string;
  /** One past the highest note on the terminal when this build was installed. */
  installed: number;
}

/** One of our caches as the worker found it: its note, or none (incomplete or foreign). */
export interface SavedShell {
  name: string;
  note?: ShellNote | undefined;
}

/** Reads a note back; anything malformed counts as no note (an incomplete cache). */
export function parseNote(value: unknown): ShellNote | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { buildId, installed } = value as Record<string, unknown>;
  if (typeof buildId !== 'string' || buildId === '') return undefined;
  if (typeof installed !== 'number' || !Number.isSafeInteger(installed) || installed < 1)
    return undefined;
  return { buildId, installed };
}

/** The number for a new install's note. */
export function nextInstallNumber(saved: readonly SavedShell[]): number {
  let highest = 0;
  for (const shell of saved)
    if (shell.note !== undefined && shell.note.installed > highest) highest = shell.note.installed;
  return highest + 1;
}

/**
 * The saved shell to open the page from when the hub does not answer: the newest complete
 * one. That is this worker's own, or a newer build already installed and waiting to take over
 * (the page running may be that newer build, fetched from the hub; opening the older one
 * offline would step the terminal back a build). Undefined when none is complete.
 */
export function pickShell(saved: readonly SavedShell[], ownBuildId: string): string | undefined {
  let best: { name: string; installed: number; own: boolean } | undefined;
  for (const shell of saved) {
    const note = shell.note;
    if (note === undefined || buildIdOfCache(shell.name) !== note.buildId) continue;
    const own = note.buildId === ownBuildId;
    if (
      best === undefined ||
      note.installed > best.installed ||
      (note.installed === best.installed && own && !best.own)
    )
      best = { name: shell.name, installed: note.installed, own };
  }
  return best?.name;
}

/**
 * At activation: the caches of builds installed before this one. Kept: this build's own, any
 * newer one (a worker installing beside this one), and caches without a note (one being
 * filled right now must not be pulled away; an empty failed one costs nothing). Caches of
 * other apps are never named.
 */
export function cachesToDelete(saved: readonly SavedShell[], own: ShellNote): string[] {
  const doomed: string[] = [];
  for (const shell of saved) {
    const id = buildIdOfCache(shell.name);
    if (id === undefined || id === own.buildId) continue;
    if (shell.note === undefined) continue;
    if (shell.note.installed < own.installed) doomed.push(shell.name);
  }
  return doomed;
}
