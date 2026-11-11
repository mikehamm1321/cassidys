# TASK CARD w12: tell staff when a web or AI phone order arrives, on any screen

Worker id: `w12` · Worktree: `C:\Dev\cassidys-wt\w12` · Migration: none

## Objective

A web order waits at most ten minutes before the website tells the customer to call. Today
the POS says "1 web order is waiting to be accepted" only on the start screen, so a cashier
in the middle of an order, or on the order board, does not see it, and there is no sound.
Make a waiting web or AI phone order impossible to miss, without getting in the way.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/specifications/ONLINE_ORDERING.md` ("On the POS"), `docs/specifications/POS_LAYOUT.md`
- `apps/pos/src/shell/Shell.tsx` (the banners and where `aiWaiting` and `webWaiting` come
  from), `apps/pos/src/shell/useAiOrdersWaiting.ts`, the header's status lights,
  `apps/pos/test/shell.test.tsx`
- `.claude/skills/cassidys-ui-review/SKILL.md`, `.claude/skills/local-first-pos/SKILL.md`

## You own

- `apps/pos/src/shell/arrivals/**` (new), `apps/pos/src/shell/useAiOrdersWaiting.ts`, tests
- In `apps/pos/src/shell/Shell.tsx`: only the lines that mount your component and pass it
  the counts; POS styles at the end of `apps/pos/src/styles.css`

## Build

1. A small, always-visible marker in the POS header on **every** signed-in screen when
   something waits: "Web 1" and "AI 2" as buttons (56 px targets, a text label, not colour
   alone). Pressing one goes to the order board on that view, except while an order is open
   with unsaved changes: then it does what the shell already does to protect the order (find
   how the shell guards leaving an order; if it has no guard, do not navigate, just show
   the count).
2. **A new arrival** (the count went up since the last look): the marker pulses for a few
   seconds (no animation when the device asks for reduced motion), and a short sound plays
   once. The sound: two soft tones made with the Web Audio API (no audio file, no
   dependency), quiet by default, never repeating more often than once in 20 seconds.
3. **Still waiting:** a reminder every 2 minutes while an order has waited that long and
   nobody opened it (same sound, once), because the customer is watching a page.
4. A per-terminal switch for the sound (kept on the terminal like the other terminal
   settings: find how the printer or drawer choice is stored), default on; a kitchen screen
   would turn it off. Browsers block sound until the first touch: after sign-in there has
   been one; if playing fails, fail silently and keep the visual marker.
5. No new hub route and no new polling loop if the shell already has the counts: reuse
   them. The counts must not flicker to zero when one poll fails (keep the last known value
   and stop alerting after a minute without an answer).
6. Screen readers: the arrival is announced once through a polite live region ("New web
   order waiting").

Out of scope: the hub, the storefront, changing what the start-screen banner says.

## Done when

- Tests (fake timers, a stubbed AudioContext): the marker shows on the order screen and the
  board; a rise in the count plays once and announces once; no sound for a count that only
  falls; not more than once in 20 seconds; the 2-minute reminder; switch off means no
  sound but the marker stays; a failed poll keeps the count; reduced motion has no pulse
  class; pressing the marker never drops an order in progress.
- `node scripts/dev/check-pkg.mjs app-pos` passes; do not run `pnpm test:cashier`.
- Report written, with how you guarded an order in progress.
