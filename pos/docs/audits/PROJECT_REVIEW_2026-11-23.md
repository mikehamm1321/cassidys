# Whole-project review, 2026-11-23 (on the owner's PC)

Asked by the owner after the printer bench test: "Review the whole project yourself, and see
what else needs improving." Done by the lead on the owner's Windows PC, at `1b26767` on
`integration/2026-11`. It adds to the audits in this folder; it does not repeat them. The
business logic was not read again line by line (340,000 lines): for that, the second audit and
the risk register stand.

## What was checked, and how

| Check | Result |
|---|---|
| The full check on this PC (`pnpm check`: lint, typecheck, every test, dependency rules, build) | About 10 minutes. Lint, typecheck, boundaries and build pass. **8,501 package tests pass; 6 tests failed, all only on Windows** (below) |
| Money is whole cents | No float arithmetic on money outside display formatting (55 places read: percentages, charts, `(cents / 100).toFixed(2)` for text) |
| No card data | No card number, CVV or expiry field anywhere outside tests; the only card code masks numbers typed into notes |
| One pricing engine | `@cassidys/pricing` is imported by the hub API and the ordering package only; no screen computes a total |
| Suppressions | 0 `@ts-ignore`, 0 `@ts-expect-error`, 5 `eslint-disable`, 9 `as any`, 1 TODO in non-test code; no skipped or focused test |
| Security basics | Security headers, a content policy on pages, HTTPS with the hub's own certificate, PIN lockout, rate limits on the routes that need them |
| Dependencies | `pnpm audit`: 1 moderate advisory, development only (`eslint` > `minimatch`). 21 packages behind, 2 by a major version (TypeScript 7, jest-dom 8) |
| GitHub | The check runs on Linux only, 17 to 34 minutes. The free plan cannot protect `main` on a private repository (no required checks, no blocked pushes) |

## Found

| # | Finding | Done about it |
|---|---|---|
| 1 | **The full check failed on Windows** (R-105). Three backup tests spawned a fake `pg_dump` written as a Unix script; two tests of the support log reader used an in-memory file system keyed with `/` while the code joins paths the Windows way; one test of the hub's service wrapper failed in any folder with no `.env`. They were written on Linux from 19 November on. The hub in the shop is a Windows PC, and `ship.mjs` refuses a code commit on this PC while the check is red | **Fixed** in the same sitting (worker, Sonnet; read by the lead): the six pass on Windows and still pass on Linux |
| 2 | **One sign-in took 15 seconds** (R-102) | **Cause found**: the database stalled on writes (see the risk register). The hub now logs a request its screen gave up on |
| 3 | Printer: USB, the drawer and a second terminal untested; the A11's manuals missing; R-103, R-104 | R-103 and R-104 done in the same sitting; the rest needs the owner or the shop |
| 4 | `main` is 109 commits behind, in one pull request | The owner merges; he has said to bring `main` up to date when this work is done |
| 5 | `docs/PROGRESS.md` was 500 KB and every session reads it first | **Done**: entries before 2026-11-22 moved to `docs/progress/ARCHIVE-2026-11.md`, nothing edited; the file is 100 KB. `docs/HANDOFF.md` is marked out of date; two stale lines in `CLAUDE.md` corrected |
| 6 | Housekeeping on this PC: the local branch `fix/dev-db-loopback-only` is not merged; the practice database holds 52 unfinished practice orders, two failed tickets from November and the station "Home test kitchen" that makes a pizza ticket print twice; 390 MB of old helper working copies and 886 log files in the project folder | Waiting for the owner's yes (it deletes things) |
| 7 | Eleven source files over 1,000 lines (`OrderEntryScreen.tsx` 2,210, `orders/service.ts` 1,868) | Not touched: splitting them changes nothing a customer sees and risks the order screen. Worth doing only when one of them next needs real work |
| 8 | Nothing proposes dependency updates; the check never runs on Windows on GitHub | Two questions for the owner (both add automatic activity on GitHub) |

## What the local model was used for

The owner asked that the local model (`gpt-oss:20b`) be used where it saves tokens. One task
fitted its rules (first wording for staff-facing text): five labels for a printer that is out
of paper or has its cover open. None was usable ("Paper or cover missing" was its pick); the
lead wrote "Out of paper or cover open". One minute of local time, no tokens. This matches
the two earlier trials in `DELEGATION_PLAYBOOK.md`: about half usable at best, and only worth
asking when the answer is cheap to check.
