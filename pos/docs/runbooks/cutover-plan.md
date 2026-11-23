# Cutover plan: from SP-1 to the new POS, and the way back (M11-T07)

For the owner. This is the plan for moving the shop from SelbySoft SP-1 to the new POS in
four stages, what to do on the day, and exactly when and how to go back. Nothing here is done
by itself: installing at the shop, live money, spending and importing real customer data are
yours. The plan is yours to approve or change; the numbers (5 minutes, four weeks) are
proposals.

The idea in one line: **SP-1 stays installed, switched on and up to date until the very end,
so going back is always a few minutes' work.**

Cards do not change at any stage. They are charged on the shop's own Echelon terminals, as
today. The new POS only records an order as **Cash** or **Credit** (ADR-0014). So going back
to SP-1 never touches a card payment.

## 1. What must be true before cutover day

Everything in `docs/GO_LIVE_CHECKLIST.md`, sections 1 to 8, ticked by a person with the date.
Do not repeat it here; two parts matter most for this plan:

- **Q-08 hardware and Q-16 kitchen stations** answered (Q-27 store hours were, on
  2026-11-23), with real
  printers and drawers working at the shop (checklist sections 1 and 4).
- **A backup and a restore drill that passed, and the spare PC plan** (sections 2 and 3).

Also needed, from checklist section 9: the walkthrough done once
(`docs/runbooks/owner-walkthrough.md`), every employee has read the quick cards
(`docs/training/quick-cards.md`), and every shift lead has read the manager guide and the
runbooks. The rollback rule in section 5 of this page is written on paper and kept by the
register before the first shadow shift.

Not needed before cutover (the checklist says they can wait or are off): loyalty points,
order texts, AI phone orders, card payment online (Q-57), website delivery (Q-06).

## 2. The stages

Each stage has an **entry test** (do not start until it is true) and an **exit test** (do not
move on until it is true). If an exit test fails, stay in the stage, or step back one.

### Stage 1: install alongside SP-1

SP-1 stays the system of record: every real order is still rung on SP-1. The hub and
terminals are installed beside it (`docs/runbooks/hub-install.md`), with the owner's go-ahead.

- **Entry:** checklist sections 1 to 8 done.
- **What happens:** hub installed, the root fingerprint written down, terminals trusted and
  paired, printers tested from the **Print manager**, a backup running, a restore drill
  passed, the spare plan read (`disaster-recovery.md`). Staff practise with test orders only.
- **Exit:** the hub answers at `https://localhost/v1/health` after a restart;
  `pnpm db:backup-status` shows a fresh backup; the checklist's twenty real SP-1 tickets
  entered on the new POS give the same totals and the same tax, and the cooks read the
  kitchen tickets without asking; the owner signs off. Going back is tested once: SP-1 takes
  an order from a cold start in under five minutes.

### Stage 2: shadow shifts on slow days

Slow shifts are rung on **both** systems: the cashier rings it on SP-1 as usual (that is the
real order; SP-1 prints the kitchen ticket the cooks use) and a second person enters the same
order on the new POS. Pick quiet shifts, for example weekday lunch, at least three, not in a
row on the first try.

- **Entry:** stage 1 exit passed.
- **Each night, compare (SP-1 against the new POS):**
  1. the number of orders;
  2. total sales and the tax;
  3. **Cash** recorded (new POS, **Daily close** tab, "Payments recorded") against the cash
     counted and SP-1's cash figure;
  4. **Credit** recorded (same place) against the totals of each Echelon terminal's batch
     report, typed into **Card settlement** (`docs/runbooks/end-of-day.md`);
  5. every difference is written down with its cause (a forgotten **Credit** press, an order
     entered twice, a wrong size). A difference with no cause is a defect.
- **Exit:** three shifts in a row where orders, sales, tax, cash and Credit agree (or every
  difference is explained and fixed), no open defect that stops an order being taken, priced
  or printed, and the speed test done (the same ten orders on SP-1 and the new POS, timed:
  the new POS is not slower).

### Stage 3: pickup-only pilot

A fixed window, for example weekday lunch. On the new POS only the **pickup** and counter
orders are rung; real money, real tickets, with SP-1 switched on and ready beside it.

- **Entry:** stage 2 exit passed; the pilot window agreed with the staff; the rollback rule
  on paper; a manager who knows the runbooks on site the whole window.
- **What happens:** orders in the window go only on the new POS and print on the kitchen
  printers. SP-1 is not used for them, but stays on, with its order screen open and its
  printer paper loaded. Delivery is not sold in the window, **Take website delivery** stays
  off (its default), AI phone orders stay off. Website pickup orders (pay at pickup) may be
  on once the hosted site is up (checklist section 8); **Pause website orders** is the first
  rollback move.
- **Each night:** the stage 2 comparison, now with the new POS as the record, and the **Daily
  close** done for real (`end-of-day.md`).
- **Exit:** the pilot window runs at least five times with no rollback trigger and the
  comparison agrees each time, speed is acceptable to the owner, no open critical defect.

### Stage 4: full cutover

All hours, all order types the shop has switched on, on the new POS. SP-1 stays installed and
current (see section 6) for four weeks.

- **Entry:** stage 3 exit passed; the owner approves the cutover date; the SP-1 data frozen
  and exported (section 5 says what that means); the hub's backup status fresh.
- **Exit:** the four weeks in section 6 end cleanly.

## 3. Cutover day, hour by hour

Pick a slow day. The owner or a shift lead (the "lead") is on site all day. Names are for you
to fill in before the day.

**The night before**
- Lead: close the day on SP-1 as usual. Freeze SP-1's menu, prices and customer list: no more
  changes there from now, so what the new POS holds is what the shop sells.
- Owner: check the menu in the back office (**Editor**, **Changes**: nothing waiting to be
  published); `pnpm db:backup-status` shows a fresh backup.
- Lead: charge or plug in every terminal; load paper in every printer; put the rollback rule
  by the register.

**Before opening (about 1 hour before)**
- Lead: from the GO_LIVE_CHECKLIST section 10, "Before opening": Hub light green on every
  terminal; a test print from the **Print manager** on every station; Internet light green;
  `pnpm db:backup-status` fresh; the website taking orders, or paused on purpose with **Pause
  website orders** (**Orders** then **Web orders**).
- Lead: every cashier signs in once with their own PIN. One test order each as **Cash** and as
  **Credit**.
- Lead: SP-1 on, paper loaded, a customer screen ready. This is the way back.

**Opening and the first hour**
- Cashiers: ring every order on the new POS. Cooks: cook from the printed tickets (or the
  kitchen screen at `https://<hub>/kds/`).
- Lead: stand by the register. Watch the Hub and Printer lights, and the kitchen tickets for
  the first ten orders: does every ticket come out, and can the cooks read it?
- Lead: after the first hour, write down how it went (any order that was slow, any ticket that
  was wrong). Decide with the owner: carry on or go back.

**During the day**
- Lead: after each rush, glance at the order board (**Open orders**, F9) for orders not sent
  to the kitchen.
- Cashiers: a card taken on the Echelon terminal is recorded as **Credit**; cash as **Cash**.

**Close**
- Lead: end-of-day steps in `end-of-day.md`: the order board, **Driver shifts** if any,
  the time clock, the Printer light, run each Echelon terminal's batch report.
- Owner or manager, back office: **Daily close** (compare **Cash**, **Credit** and **Online**
  with the cash and slips), **Card settlement** (type each terminal's batch, **Save batches**,
  explain every difference), then **Close day**, tick the box, **Confirm and close day**.
- Lead: write down what went wrong for the next morning, and run `pnpm db:backup-status`.

## 4. The rollback

### The triggers: go back to SP-1 now when any of these is true

1. **The hub is down and not back in 5 minutes.** The Hub light is red and the red banner
   "The hub is not answering" is showing (`hub-failure.md`). Spend the five minutes on that
   runbook: check the hub PC's power and cable, restart the hub service or the PC. If it is
   not answering when the five minutes are up, go back.
2. **Kitchen tickets are not printing, and not back in 5 minutes.** The Printer light is red or
   the banner says tickets are failing (`printer-failure.md`). The kitchen screen still shows
   the tickets, so if the kitchen can cook from it you may carry on; if it cannot, go back.
3. **Totals do not match.** Any order whose total, tax or items on the new POS differs from
   what SP-1 would have charged, or the day's **Cash** or **Credit** does not match the cash
   and the Echelon batch and the difference has no cause by close. One wrong total on an
   order that has not been paid: go back for the rest of the day; the owner decides whether to
   try again.
4. **Anyone cannot take an order** for 5 minutes (screen frozen, sign-in failing, the menu
   missing) and a restart of that terminal does not fix it.
5. **The owner or the lead says so.** No reason is needed.

Write the trigger and the time on the paper by the register before you do anything else.

### How to go back, in minutes

1. Say it out loud to the shop: "We are on SP-1."
2. Ring every new order on SP-1 from now on. The cooks cook from SP-1's tickets.
3. Website orders: on the POS press **Orders** (F9), **Web orders**, then **Pause website
   orders**. The website then tells customers to call. If the hub is down you cannot press it;
   the website itself says "We cannot reach the shop right now, so we are not taking online
   orders" within about a minute (checklist section 8).
4. Do not switch off or uninstall anything. Leave the hub running if it is running.

### Orders and cash taken on the new POS that day

- **Orders already sent to the kitchen** on the new POS: let the kitchen finish them. Orders
  not yet sent: ring them again on SP-1.
- **Orders taken on the terminals while the hub was down:** they wait on the terminal and go
  to the hub when it is back (`hub-failure.md`). Do not ring them a second time on the new
  POS. If the cook has a ticket, ring that order on SP-1.
- **Cash and cards:** cash taken on the new POS stays in the drawer; it is the day's cash. Cards
  were charged on the Echelon terminals, so those payments are real whatever the POS shows.
  Make sure each one is recorded as **Cash** or **Credit** on the new POS before you close, or
  written on paper if the hub is not back.
- **At close:** put the day's orders, from both systems, into one number: SP-1's totals plus
  the new POS's totals. Do the **Daily close** and **Card settlement** for the new POS as
  usual, so the day is saved; do SP-1's close as usual. Cash is counted once, against both
  totals added together. Write the difference, if any, and its cause, on the paper.
- **A wrong amount on the new POS:** a wrong button is fixed with **Payment** then **Undo this
  payment**, **Wrong button**, **Yes, undo it**; a refund is recorded with **Record a
  refund** (the money goes back from the register or the Echelon terminal).

### How to try again

1. The day after, the lead and the owner write down what happened: the trigger, the time,
   how it was found, what was done.
2. A fix is made and tried on the dev PC; hub problems are checked with the runbooks
   (`hub-failure.md`, `printer-failure.md`, `disaster-recovery.md`).
3. Step back one stage: a rollback in stage 4 goes back to stage 3 (the pilot window); one in
   stage 3 goes back to stage 2 (shadow shifts). Two clean shifts at that stage, then forward
   again.
4. A hub that was replaced from a backup is restored by `disaster-recovery.md`, not by this
   page.

## 5. Customer data

**Q-11 is open: what SelbySoft can export (customers, addresses, order history) is not known.**
Until the owner has the answer, assume nothing comes over.

- **What can come over, once Q-11 is answered:** customers and their addresses, if SP-1
  gives a file. The customer import (M5-T11) is not built yet; it is built when the export
  file's real format is known, and it begins with a dry-run report that you read first.
- **What cannot come over, today:** anything SP-1 cannot export; old order history (the new
  POS starts with its own); gift card balances (the new POS has no gift cards).
- **Who does it:** importing real customer data is done **only by the owner**. No one else
  does it, and no helper does it for you. Until it is done, the new POS starts with
  no customers and gains them as orders are taken.
- **Not holding up cutover:** a shop can cut over with no imported customers. It then starts
  with the customers it takes from the cutover day on. Checking ten known customers after the
  import is a checklist item (section 5) for whoever imports.
- The SP-1 data "frozen and exported" in stage 4's entry test means: SP-1's customer list and
  sales reports saved to a folder the owner keeps, so they can be looked at later.

## 6. The four weeks after

- **Every day:** the **Daily close** and **Card settlement** (`end-of-day.md`), and the
  comparison with SP-1 and the Echelon batches, as in stage 2. Keep SP-1 on, with its last
  day entered each night, by whoever enters the new POS's totals into it (or for the first two
  weeks, both). This is the "current" in "installed and current": the way back stays a few
  minutes long.
- **Every day:** `pnpm db:backup-status` is fresh. Once a week, a restore drill result is
  looked at in `backups/drill-log.jsonl` (the nightly drill writes it).
- **Every week:** the owner and the lead read the list of differences and decide if anything is
  still unexplained.
- **When SP-1 is switched off:** after four weeks in a row where each day agrees (or every
  difference is explained), no open critical defect, the speed still acceptable, and the owner
  says yes. Until that moment, the rollback in section 4 still stands. A rollback in these
  weeks moves the date by the days lost.
- **After SP-1 is off:** keep its installer and the exported files; do not delete them.

## Checked against

- `docs/GO_LIVE_CHECKLIST.md`: sections 1 to 10 (the owner-only list, "Before opening", the
  rollback rule, Pause website orders, Take website delivery, Daily close, Card settlement, **Print manager**, **Undo this payment**, **Record a refund**).
- `docs/runbooks/owner-walkthrough.md`: Orders (F9), **Web orders**, **Pause website orders**,
  **Resume website orders**.
- `docs/runbooks/hub-install.md`: `https://<hub>/pos/`, `/kds/`, `/v1/health`, the installer,
  fingerprint, pairing.
- `docs/runbooks/backup-restore.md`: `pnpm db:backup-status`, the nightly restore drill and
  `backups/drill-log.jsonl`.
- `docs/runbooks/disaster-recovery.md` and `hub-failure.md`: the red banner, terminal queues,
  restoring onto the spare.
- `docs/runbooks/printer-failure.md`: the Printer light, **Print manager**, the kitchen screen.
- `docs/runbooks/end-of-day.md`: the order board, **Daily close**, **Card settlement**,
  **Close day**, **Confirm and close day**.
- `docs/OPEN_QUESTIONS.md`: Q-06, Q-08, Q-11, Q-27, Q-57.
- `docs/BLUEPRINT.md`: M11-T01 to M11-T08; M5-T11 (customer import, not built).
