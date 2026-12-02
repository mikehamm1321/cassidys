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

## The backlog after wave 25 (2026-11-15, the same day)

Owner: "now work through the backlog". The 19 items, with what happened to each.

1. **done on a development PC; still open on the hub PC.** The load test is now the full
   Friday rush: 250 orders from three terminals with delivery, splits, refunds, undos,
   cancels, scheduled, website and phone-agent orders, a printer outage, an internet cut, a
   hub restart, duplicate sends and two terminals on one order. Forty checks fail the run,
   including the books to the cent. Three runs passed; no product fault found. Report:
   `docs/audits/LOAD_TEST_REPORT.md`. **The gate still needs one run on the shop's hub PC.**
2. **open (needs the shop).** The hub's Windows scripts have still never run against a real
   service or scheduled task. First real run is the shop install.
3. **done.** The POS has a service worker: it opens from its saved copy when the hub is down
   and says the hub cannot be reached, with the count of orders waiting. Nobody can sign in
   without the hub. Seen in a browser with the dev hub stopped.
4. **done, switched off.** Finished queue jobs can be deleted after a number of days
   (`OUTBOX_RETENTION_DAYS`; 0 = off, the default). Never a failed or waiting job, never the
   timed send of an unfinished order. Q-77.
5. **done.** The hub cancels a web draft the website closed unanswered (asked twice, only on
   the website's own answer; never an order already sent to the kitchen).
6. **done.** A hub bug (500, not retryable) is tried three times over a minute, then that
   one order is marked stuck and kept, and the orders behind it go on.
7. **done.** The worker service logs through a redacting logger with the same backoff as the
   hub.
8. **done.** Finish and pay is a reducer with an explicit state table
   (`apps/pos/src/order/finish/useFinishPay.ts`); `OrderEntryScreen.tsx` went from 2,716 to
   about 2,100 lines and no existing test changed. The new table tests found a real bug (a
   payment press parked during a kitchen resend could never be sent again): fixed.
   Still large: line editing, the lunch flow, the keyboard shortcuts and the sheet block.
9. **done.** Every back-office form joins the "Leave without saving?" question.
10. **done.** Undo and Redo in the menu editor (last 20 steps, "Removed ... Undo"); deleting
    a shift asks first.
11. **done.** Each settings section carries a revision; a stale save is refused with
    "Someone else changed these settings".
12. **not done, on purpose.** The back office keeps its own look (wave 16); moving it onto
    the touch kit is a redesign, not a fix. Ask if wanted.
13. **done.** The hub reports its real build (the git tag or commit) and every sign-in
    screen shows "Version ...".
14. **done.** The POS takes the shop's time zone and day cutoff from the health check.
15. **done** for the sound (three higher notes for a changed or cancelled ticket). The
    cards below the first row on a 768 px screen are still reached through the strip.
16. **done.** The driver page and the website use the shared money and phone formatters.
17. **done.** `kitchen-printer-fault-pg` and `no-sale` raced; both fixed and run 20 times.
18. **not done, on purpose.** `PROMISE_CATERING_MINUTES` feeds the order-type table, which
    still has CATERING in the wire contract; removing it is a contract change for no gain.
19. **done** for the planner: cancel, a change of order type and a manual "Out for
    delivery" update the delivery plan at once. The manual move is kept (a day with no
    driver shifts needs it) and now takes the order off a planned run in the same step.

### Left after wave 25

- The load test and the install scripts on the real hub PC (items 1 and 2).
- **done 2026-11-23** Kitchen-screen bumps (and recalls) kick the delivery planner themselves.
- **done 2026-11-23** A back-office tab left open across an upgrade says "Saved", says the page
  is older than the hub, and offers Reload this page (it showed a parse error and "Not saved").
- The service worker was tried in one browser on the dev hub, not on a shop terminal.
- **done 2026-11-23** One redaction list (`apps/api/src/logging.ts` reads the shared one);
  `pnpm privacy:sweep` runs the queue retention too.
- The 5x peak phase of the load test (12 terminals) was last run on 2026-11-09.

## Owner

- **owner** Where releases live and how they reach the hub (Q-58): the upgrade script needs
  `git fetch --tags`. The repository is now on GitHub (private); tagging and the hub's access
  to it are still to decide.
- **owner** Off-site backups (Q-19): `pnpm db:offsite` is never installed by the installer.
- **owner** Q-77: whether the hub may delete finished queue jobs after 30 days (built, off).
- **owner** Q-76 (this wave's defaults): kitchen screen sign-in, backup window and disk use,
  the price-check threshold, what the website tells a second order from the same number.
