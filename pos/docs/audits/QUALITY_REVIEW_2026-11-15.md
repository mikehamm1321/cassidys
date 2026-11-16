# Whole-POS quality review (wave 24, 2026-11-15)

Owner: "review the whole pos, and think about what needs improving or would make it higher
quality and more professional grade. Then plan the steps, orchestrate agents, and execute."

Five read-only reviewers (cashier terminal; hub and database; back office; kitchen screen,
driver page and website; install, backup and repository health) and the lead in a browser.
About 65 findings. This file is the record: what was fixed in wave 24, what is left and why.
Status: **done** (built, tested, committed in wave 24), **open** (not built: backlog),
**owner** (needs an owner decision or the shop).

## Fixed in wave 24

### Every app
- **done** A rendering failure left a blank white page. All five apps are wrapped in one
  crash screen (`packages/ui` `ErrorBoundary`): what is kept, Reload, one Try again.
- **done** POS, back office, kitchen and driver pages had no icon or manifest (a 404 on
  every load, not installable). The website's page text and manifest now say pickup or
  delivery.

### Hub and database
- **done** Connection pool: dropped connections no longer stop the hub; connect, statement
  and idle-in-transaction limits.
- **done** The shop-wide lock (`locations` row) no longer blocks unrelated inserts; the
  delivery planner takes no lock when it is off.
- **done** Kitchen screen query bounded (379 ms to 0.4 ms on 200,000 tickets); three indexes
  (migration `2026111501`).
- **done** `/v1/health` answers 503 "degraded" with the database down; a production hub
  refuses to start with migrations pending.
- **done** Unknown errors are no longer called retryable; validation errors are 422.
- **done** Idempotency: taking over a lapsed claim is atomic.
- **done** Outbox pump logs through the hub logger and backs off during an outage.
- **done** Time clock punches are idempotent.
- **done** Delivery planner: three rare inconsistencies found by the random-input tests
  (an order still being made changed its waiting reason between passes; orders still being
  made could take a driver). Fixtures 25 to 27.

### Cashier terminal
- **done** Every hub call has a time limit; no answer behaves like a dead network.
- **done** A terminal notices a new build and updates at sign-out, never during an order.
- **done** The open order refetches after the live feed reconnects.
- **done** "Remove from this terminal" asks first and names the order.
- **done** A terminal whose storage cannot open says so and can carry on in memory.
- **done** A ticket whose refresh failed is marked "Not up to date" and pays only after a
  refresh.
- **done** Order events are coalesced into one counter refresh a second.
- **done** Phone numbers read (831) 555-0100; one money formatter; times follow the shop's
  time zone; undefined colour names fixed; small buttons brought to touch size; header
  titles fit at 1024 px; unfinished orders from earlier days are grouped apart and dated;
  the filter chips take two rows instead of three.

### Kitchen screen
- **done** A cook signed in on a paired kitchen screen stays signed in for the shift (the
  screen locked itself after two minutes and hid the next ticket). See Q-76.
- **done** A red "Not updating since ..." banner when the hub stops answering.
- **done** "N more tickets below"; a chime for a new ticket; plain words instead of codes;
  "Late" as a word, not only a colour; ages in hours and days.

### Driver page
- **done** The run stays on screen away from the shop's network (for at most 4 hours, never
  written to storage); every stop can be marked and is sent in order on return; no idle lock
  while out of reach; "Collect $X" instead of a bare total; the phone number is a call link.

### Website and its service
- **done** A claimed order the hub never answers is closed after 12 hours, so its personal
  data is forgotten on the usual schedule.
- **done** One order waiting per phone number; limits per IPv6 /48.
- **done** "We could not load the menu" with Try again (it said "Loading" for ever).
- **done** The cloud service's logs are redacted. Focus returns to the item after its sheet
  closes. Route-level tests for what a stranger can send.

### Back office
- **done** A timed-out sign-in shows a PIN dialog over the page; nothing typed is lost.
- **done** Staff see only the sections their role may use; the menu opens read-only without
  the right to change it.
- **done** Leaving with unsaved menu or recipe changes asks first (side menu, Sign out,
  closing the tab).
- **done** (w89) Publish checks the draft revision; an invalid amount blocks Save; one
  dollar parser; a "check these prices" list before publishing; the business day and times
  follow the shop's zone; one set of report totals; a print layout.

### Install, backup, restore
- **done** `pnpm db:restore -- --hub`: restore on the installed hub. It could not run there
  at all.
- **done** Backup tools are found on a clean PC; pnpm installed without corepack; git checked.
- **done** Backups kept in tiers (48 hours, 7 days hourly, 30 days daily). See Q-76.
- **done** A failed or missing restore drill raises a monitor warning.
- **done** Logs rotate while the hub runs. `.env.example` lists every key, with a test.
- **done** An upgrade asks the hub to stop cleanly first.
- **done** The commit script refuses to run when the database tests would be skipped; the
  check builds the apps; a root README.

## Open (backlog, most valuable first)

1. **open** Friday-rush release gate not met: the load test (2026-11-09) was 147 pickup
   orders on a dev PC, before waves 12 to 24. Extend `tests/e2e/src/load` to the full mix in
   the pos-testing skill and rerun it on the hub hardware (M10, M11).
2. **open** The hub scripts that need a real Windows service or scheduled task
   (`install.ps1`, `upgrade.ps1`, `rollback.ps1`, `run-service.ps1`, `install-schedule.ps1`)
   are parse-checked and unit-tested only. First real run is the shop install.
3. **open** No service worker: a terminal that reboots while the hub is down cannot load the
   POS, so the on-terminal queue cannot be reached (BLUEPRINT assumes a PWA). Large.
4. **open** `outbox_events` is never pruned. Published rows are read by the open-orders list,
   so retention needs a design, not a delete. Indexed for now.
5. **open** The hub should cancel a web draft the website no longer lists (an order closed as
   unanswered can still sit on the POS).
6. **open** A 500 from a hub bug blocks that terminal's queue (the terminal treats any 5xx as
   "hub away" whatever `retryable` says). Decide in the POS drain.
7. **open** `services/worker` still logs every failed poll with `console.error`.
8. **open** `OrderEntryScreen.tsx` is about 2,700 lines; Finish and pay runs on five refs and
   fourteen state variables. Move it to a reducer with explicit states.
9. **open** Back-office forms that do not yet join the unsaved-changes question: pay rates,
   settlement, settings sections, staff, shift plan, time clock, close day, tender
   corrections, loyalty, AI review settings.
10. **open** One-tap removal in the menu editor (items, categories, coupons) has no undo;
    deleting a shift has no confirmation.
11. **open** Settings sections save with no version check (two managers, last one wins).
12. **open** The back office does not use `packages/ui` (its own tokens, banners, dialogs).
13. **open** No app shows its version; the hub reports `0.0.1`. Stamp the build.
14. **open** The dispatch board, time clock and caller list learn the shop's time zone only
    from the last order seen; put the zone on the session.
15. **open** Kitchen screen: one chime for all tickets (none special for "Changed"); cards
    below the first row on a 768 px screen are reached through the strip.
16. **open** Driver page: `@cassidys/domain` is not a dependency, so it carries its own phone
    and money formatters; same for the website's money formatter.
17. **open** Known timing-sensitive tests: `kitchen-printer-fault-pg`, `tender-correction`
    (5 s), `no-sale.test.tsx`. `menu-feed` "closes the feed on sign out" was fixed.
18. **open** `PROMISE_CATERING_MINUTES` remains in the hub config though catering was removed.
19. **open** Older gaps still standing: the open-orders board can mark a delivery "Out for
    delivery" outside a run; cancel and change-to-pickup do not kick the delivery planner
    themselves (the next command or the 15-second timer does).

## Owner

- **owner** Where releases live and how they reach the hub (Q-58): the upgrade script needs
  `git fetch --tags`. The repository is now on GitHub (private); tagging and the hub's access
  to it are still to decide.
- **owner** Off-site backups (Q-19): `pnpm db:offsite` is never installed by the installer.
- **owner** Q-76 (this wave's defaults): kitchen screen sign-in, backup window and disk use,
  the price-check threshold, what the website tells a second order from the same number.
