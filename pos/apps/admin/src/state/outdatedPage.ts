import { useSyncExternalStore } from 'react';

/**
 * A back-office page left open across an upgrade (quality review 2026-11-15): the old page
 * asks the new hub, the hub answers, and the page's own check of the answer fails. That used
 * to reach the screen as a parse error, and after a save as "Not saved", though the hub had
 * saved it.
 */

/** True for an error thrown because this page could not read an answer the hub gave. */
export function unreadableAnswer(error: unknown): boolean {
  return error instanceof Error && error.name === 'ZodError';
}

/** What to say in place of the parse error. */
export const UNREADABLE_ANSWER =
  'This page could not read the answer from the hub. The hub was probably upgraded after this page was opened: reload this page. Anything you just saved was saved.';

let outdated = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** A save went through but its answer could not be read: the shell says to reload. */
export function markPageOutdated(): void {
  if (outdated) return;
  outdated = true;
  for (const listener of listeners) listener();
}

/** Whether this page has met an answer it is too old to read after a save. */
export function usePageOutdated(): boolean {
  return useSyncExternalStore(subscribe, () => outdated);
}

/** The reload behind "Reload this page" (an object, so a test can stand in for the browser). */
export const page = {
  reload(): void {
    window.location.reload();
  },
};

/** For tests: a page starts current. */
export function resetPageOutdated(): void {
  outdated = false;
  for (const listener of listeners) listener();
}
