/**
 * Support S0: the freeze watchdog's decisions, as a pure state machine (no timers, no Worker,
 * no network), so every case is tested on its own. The worker (freezeWorker.ts) feeds it.
 *
 * The page ticks every second. The worker's own timer runs every second too, on its own
 * thread, so it keeps running while the page is stuck. A gap of FREEZE_AFTER_MS with no tick,
 * while the page is visible and open, is a freeze: one START report while still frozen, and
 * one END report with the full length when the page answers again. Never more than that pair
 * for one freeze.
 *
 * Not a freeze:
 * - a hidden or background tab: the browser slows its timers on purpose;
 * - a page being closed (`pagehide`);
 * - a machine that slept (laptop lid, tablet off): the worker's own timer stops too, so when it
 *   runs again it is late by far more than a second. That gap is not counted.
 *
 * Known limits (behaviour as it is; support-freeze.test.ts "known limits"):
 * - The browser's own blocking dialogs (window.confirm, alert, the print dialog) stop the
 *   page's ticks while the worker keeps time, so one left open for FREEZE_AFTER_MS or more is
 *   reported as a freeze. The back office's RecipesSection.tsx uses window.confirm.
 * - When the machine's processor is fully busy the worker's own timer runs late too, and the
 *   sleep rule above reads that as "the device slept", so a real freeze then can be missed.
 * - Without module workers (an old browser) there is no watcher at all: see watchdog.ts.
 */

/** No tick for this long while visible: the page is frozen. */
export const FREEZE_AFTER_MS = 10_000;
/** The page ticks and the worker checks this often. */
export const TICK_MS = 1_000;
/** The worker's own timer late by more than this: the device slept. */
export const SLEEP_SLACK_MS = 4_000;
/** The contract's largest `frozenMs`. */
export const FROZEN_MS_MAX = 3_600_000;

export interface FreezeState {
  /** The last sign of life from the page; null before the first. */
  lastTick: number | null;
  /** When the worker's own timer last ran. */
  lastCheck: number | null;
  hidden: boolean;
  closing: boolean;
  /** The freeze in progress, once its START report went out. */
  frozenSince: number | null;
  /** Sleep time inside the freeze in progress, left out of its length. */
  sleptMs: number;
}

export type FreezeEvent =
  /** Any message from the page: it is running. */
  | { type: 'tick'; at: number }
  | { type: 'hidden'; at: number; hidden: boolean }
  | { type: 'closing'; at: number; closing: boolean }
  /** The worker's own timer. */
  | { type: 'check'; at: number };

export interface FreezeAction {
  phase: 'start' | 'end';
  /** When the page last answered before the freeze. */
  since: number;
  frozenMs: number;
}

export function initialFreezeState(): FreezeState {
  return {
    lastTick: null,
    lastCheck: null,
    hidden: false,
    closing: false,
    frozenSince: null,
    sleptMs: 0,
  };
}

const clampFrozen = (ms: number) => Math.min(FROZEN_MS_MAX, Math.max(1, Math.round(ms)));

export function stepFreeze(
  state: FreezeState,
  event: FreezeEvent,
): { state: FreezeState; action?: FreezeAction } {
  const at = event.at;
  if (event.type === 'check') {
    const late = state.lastCheck !== null && at - state.lastCheck > TICK_MS + SLEEP_SLACK_MS;
    if (late) {
      // The machine slept: start counting again from now, and leave the sleep out.
      // Known limit: a processor so busy that this timer itself runs late looks the same, so a
      // freeze during it restarts the count and may never reach FREEZE_AFTER_MS.
      const slept = at - (state.lastCheck ?? at);
      return {
        state: {
          ...state,
          lastCheck: at,
          lastTick: state.lastTick === null ? null : at,
          sleptMs: state.frozenSince === null ? 0 : state.sleptMs + slept,
        },
      };
    }
    const next: FreezeState = { ...state, lastCheck: at };
    if (
      !state.hidden &&
      !state.closing &&
      state.frozenSince === null &&
      state.lastTick !== null &&
      at - state.lastTick >= FREEZE_AFTER_MS
    ) {
      next.frozenSince = state.lastTick;
      next.sleptMs = 0;
      return {
        state: next,
        action: {
          phase: 'start',
          since: state.lastTick,
          frozenMs: clampFrozen(at - state.lastTick),
        },
      };
    }
    return { state: next };
  }

  // Every message from the page shows it is running again.
  const next: FreezeState = { ...state, lastTick: at };
  if (event.type === 'hidden') next.hidden = event.hidden;
  if (event.type === 'closing') next.closing = event.closing;
  if (state.frozenSince !== null) {
    next.frozenSince = null;
    next.sleptMs = 0;
    return {
      state: next,
      action: {
        phase: 'end',
        since: state.frozenSince,
        frozenMs: clampFrozen(at - state.frozenSince - state.sleptMs),
      },
    };
  }
  return { state: next };
}
