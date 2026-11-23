# POS release go / no-go (audit of 2026-11-19)

**Recommendation: GO for staging and the practice runs. NO-GO for the live shop.**

Staging means a development or spare PC, test data, fake or bench printers, nobody's real
money. Nothing in this audit argues against that, and the next evidence can only come from
it. The live shop stays a no-go until the gates marked NO below are met; several of them need
the real hub PC, the real printers or an answer from the owner, and no amount of code changes
that. This is not a certificate: it records what was checked, by whom, and what was not.

## Update, 2026-11-23: everything that needs no shop hardware

One line of code now (`integration/2026-11`, a pull request to `main` that the owner merges).
The recommendation is unchanged: **go for staging, no-go for the live shop.** What moved, gate
by gate (the table under "The playbook's hard gates" is the 2026-11-19 text; read it with this):

| # | Gate | Was | Now | Why |
|---|---|---|---|---|
| 1 | No open S0, no unmitigated S1 | met in software (2026-11-22) | **met in software again, after a new S1 was found and fixed** | The Friday-rush load test found R-99: food added to an order that was sent with only drinks or salads never reached the kitchen. Fixed, with a test, and the load test passes. |
| 3 | No duplicate charge, order or print | yes, in software | unchanged; **one item waits on the owner** | R-91: one press of card Retry sent twice can answer "not retried" once (the card is presented once). Card payments are off; the fix is payment code (Q-90). |
| 4 | Payments tie to the provider, ledger and close | no | no; **two things waiting on the owner are now written as questions** | Money back while the driver holds the cash (Q-89), cash at the counter for a planned delivery (Q-88). A payment taken while the hub is away is now held on the terminal until recorded (R-76). |
| 5 | The kitchen gets every due ticket | yes, in software | **yes, in software, after R-99** | See gate 1. The bench printer walk matched the runbook after six corrections to the runbook. |
| 6 | The shop keeps working through an outage | yes, in software | **partly** | Walked in a browser: an order with its customer on it is finished, saved and sent by itself when the hub is back. A new customer cannot be looked up or saved while the hub is away, so a new order could not be finished (R-98). **Since 2026-11-23 (Q-94, owner: yes) the cashier types a name and a phone and the order is finished**; the hub finds or makes the customer's file when it is back (walked in a browser). A delivery still waits for the hub: its address must be checked. |
| 7 | A restored backup passes its checks; recovery timed | partly | **partly, closer** | Timed here: backup 0.8 s, drill 3.7 s, a restore from an older release 7.7 s, on a small database and a development machine (`disaster-recovery.md`). GitHub's check now runs the restore test. Still not on the hub PC; off-site copies not installed (Q-19). |
| 8 | Regressions run for any change | partly | **yes, with one known flake** | GitHub's check now scans for secrets, audits dependencies, lints the scripts and runs the restore test (R-83); green on 94090ee. R-91's test fails there on some runs (it did on fe2b977). Four other tests that failed only on a busy machine no longer hold a clock (R-84); about thirty stopwatch checks remain in the AI-order tests (R-97). |
| 9 | Rollback and paper fallback tested | no | **no; rehearsed on a development machine** | Upgrade, the two "After upgrading" steps and rollback were rehearsed by hand on a database with a full Friday of history (`hub-install.md`). The three failure runbooks were walked against a bench printer and a stopped hub and corrected. None of it at the shop, by the people who would do it. |

Gates 2 (prices and tax: the owner and the accountant) did not move.

**Also done:** every screen changed since 2026-11-19 was walked in a browser on a development
hub (R-92; still to do on a shop terminal), and the load test ran again: the full Friday and
the 5x peak with 12 terminals both pass on a 4-thread development machine
(`LOAD_TEST_REPORT.md`), with every target met and long tails that only the hub PC can explain.

**What the owner needs to answer is on one page:** `docs/OWNER_TODO.md`.

## Update, 2026-11-22: the owner's answers are built

The owner answered Q-78 to Q-85 and each answer is built, reviewed and fixed (see "After the
owner's answers" in `POS_RISK_REGISTER.md`). The recommendation is unchanged: **go for
staging, no-go for the live shop**, but for fewer reasons:

- **Gate 1 (no open S1) is now met in software.** The one open S1 (R-72, an unpaid delivery
  marked out by hand) is fixed.
- **Gate 4 is closer:** the day cannot close while a cancelled order holds money, driver cash
  can be refunded once the driver is cashed out, and an order taken ahead counts on the day
  it is made with the money shown at both closes. Still open in gate 4: "Credit" is not tied
  to the Echelon batch, the counted register close (Q-40), and giving money back while a
  driver still holds it.
- Everything in the list "Needs the shop's hardware" and "Needs people" below still stands,
  and one item is added: **on a hub that is already installed, do the two "After upgrading"
  steps in `docs/runbooks/hub-install.md`** or salads and sides keep printing in the kitchen.
- **Before staff use it, someone must look at the changed screens** (nothing since
  2026-11-19 was seen in a browser): the Orders board (the "Add at the counter" list, an
  order named by its day and time, "Cancel order (manager)", steps hidden by permission),
  the sold-out sheet with its Sizes and Toppings tabs, the pay screen offering Cash on a
  delivery, the payment record's undo choices, the day close's held-money list and
  "The shop kept this money", the dispatch board and driver's phone saying what a driver
  needs before leaving, the $0 bank question, and the website's sold-out sizes.

## How this was reached

- The reliability playbook (`docs/CassidysPOSDebugReview`) was walked a second time by nine
  read-only reviewers, one per area, against the code after wave 25. They reported 62
  distinct findings (two were found twice, independently); 22 they proved by running code.
- The lead reproduced the serious ones. Eleven workers and the lead fixed 50 of them, each
  with a test that failed before the change; 12 are open, most waiting on the owner. Two more
  reviewers then read every fix with fresh eyes and found 20 further things, 5 of them major
  (3 in the lead's own commits). The 5 major ones and 3 minor ones are fixed; the rest are
  recorded as R-85.
- Evidence is in `POS_RISK_REGISTER.md` ("Second audit": R-27 to R-85), the 58 updated rows of
  `POS_TEST_TRACEABILITY.md`, and `POS_ARCHITECTURE_GAPS.md`.
- **Not done in this audit:** no real printer, card terminal, Windows hub PC or shop network
  was touched; the Friday-rush load test was not run again after these changes; no browser
  walk-through of the changed screens was done; no outside security, payment or tax review
  took place.

## The playbook's hard gates

| # | Gate | State | Evidence, or what is missing |
|---|---|---|---|
| 1 | No open S0 and no unmitigated critical S1 in the core service path | **NO** | No S0 was found. One S1 is open: an unpaid delivery marked "Out for delivery" by hand cannot have its cash recorded or be completed (R-72). It is an owner decision (Q-83), kept open because existing tests keep that path on purpose |
| 2 | The pricing suite passes, including real-menu fixtures the operator checked | **PARTLY** | 541 golden fixtures and 365 engine tests pass, 134 of them verified against the owner's menu document. The menu is still marked placeholder: unpriced items (Q-26 to Q-30), tax rounding (Q-01) and delivery fees (Q-06) wait for the owner and the accountant |
| 3 | No duplicate charge, order or print under the duplicate and lost-answer tests | **YES, in software** | Orders: idempotent sends, replay after a hub restart, two terminals on one order. Prints: one job per intent, uncertain sends never resent (re-read path by path by a reviewer). Charges: the POS takes no card payments (ADR-0014); Cash and Credit records are single under double taps and two terminals. On real printers: not yet (Q-08) |
| 4 | Payments tie to the provider, the ledger and the shift close | **NO** | The daily close ties orders, tenders, tax and driver cash to the cent in tests and in the load test. But "Credit" is what the cashier pressed: nothing ties it to the Echelon batch except a manager comparing by hand. The counted register close is not built (Q-40). Driver cash cannot be refunded in the books (R-73) |
| 5 | The kitchen gets every accepted, due ticket, or the system visibly halts and queues it | **YES, in software** | No station on: Send is refused. A ticket that waits 30 seconds warns, 2 minutes is critical, including when the printing service itself is hung (new, R-64). A stalled printer pauses instead of marking its queue uncertain. All timing values are unproven on the shop's printers |
| 6 | The shop keeps working through an internet outage; card functions that cannot work are blocked | **YES, in software** | Terminals queue orders and replay them once; after this audit a long outage no longer strands the queue (R-51). The website stops promising orders the shop has not taken. Cards are on standalone terminals, untouched by the POS |
| 7 | A restored backup passes its checks; recovery has been timed | **PARTLY** | Restore of an older backup onto a newer release now works and a failed restore changes nothing (R-59), with an end-to-end test. It has only run on a development PC. Off-site copies are not installed (Q-19). Recovery time at the shop has not been measured |
| 8 | Regressions run for any schema, printer, terminal or menu change | **PARTLY** | CI runs lint, typecheck, every test with PostgreSQL, boundaries, format and build. It does not run the restore test, lint the scripts, scan for secrets or audit dependencies (R-83) |
| 9 | A manager-approved rollback and a paper fallback are tested | **NO** | The runbooks exist (`cutover-plan`, `disaster-recovery`, `internet-outage`, `printer-failure`, `hub-failure`). None has been walked through at the shop by the people who would use it |
| 10 | Independent payment and security review for production payments | **NOT APPLICABLE YET / NO** | The POS handles no card data in the shop. Before online payment (Q-57) or before the website goes public, an outside review is still required. This audit's reviewers are not that |

## What must be true before the live shop

Needs the owner's answer:
1. Q-83 (delivery marked out by hand), Q-84 (cancelled orders holding money at the close),
   Q-81 (refunds on driver cash), Q-79 (order numbers for orders taken ahead), Q-78 (where a
   free item prints), Q-80 (one-tap sold out for toppings and sizes), Q-82 (rules for a driver
   leaving), Q-85 (two timing rules).
2. The older gates: real prices and tax (M2-T18, Q-01), the delivery area (Q-69; the fee,
   minimum and tax of Q-06 and the store hours of Q-27 were answered and built on
   2026-11-23), printers (Q-08), off-site backups (Q-19), counted register close (Q-40).

Needs the shop's hardware:
3. One Friday-rush load test on the hub PC, after these changes.
4. The install, re-install, service stop and restore scripts run once each on the real Windows
   PC, including a re-install that is made to fail part way (R-63, R-82).
5. Each printer model brought up: status readings, a paper-out, a paper change mid-rush, a
   power-off mid-ticket, and the pause and retry timings set from what is seen.
6. A timed restore to a spare PC from the off-site copy.

Needs people:
7. A practice rush with staff, and each runbook walked through on paper and on screen.
8. A parallel day against SelbySoft, totals compared (the cutover plan).
9. An outside review before any online payment.

Still to do in code (none blocks staging):
10. A lasting "payment taken, not recorded" marker when cash is taken while the hub is away (R-76).
11. Remove or gate the unused worker entry point (R-81); CI gaps (R-83); the two time-sensitive tests (R-84).
12. A browser walk-through of the screens this audit changed: the kitchen screen's cancelled
    card and "Got it", the day-close warning, the terminal's waiting notice, the schedule
    sheet's clock-change messages, the website's closed banner, the pizza builder's move note.

## Residual risks accepted for staging

- Printer timings (pause after an uncertain send 15 s to 2 min; status limit 5.5 s; retry at
  most a minute apart) are reasoned, not measured.
- A free item now prints at one station (Q-78). If the answer is "every ticket", it is a
  small change back.
- The card-number mask can, rarely, mask a 13 to 19 digit number that starts like a card and
  passes the check digit (about one such number in ten); a phone number is never touched.
- A cancelled order holding money is shown at the close, not blocked (Q-84).

## Sign-off

| Role | Name | Decision | Date |
|---|---|---|---|
| Lead (this audit) | Fable | Staging: go. Live shop: no-go | 2026-11-19 |
| Owner | | | |
| Outside payment and security reviewer | | | |
