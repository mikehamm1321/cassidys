# TASK CARD w11: stale runbooks, and catering off the screens

Worker id: `w11` · Worktree: `C:\Dev\cassidys-wt\w11` · Migration: none

## Objective

Two kinds of leftovers. (A) Three runbooks still describe a card reader that is switched
off. (B) The owner removed catering ("we don't need a catering function", Q-62), but staff
can still see it on the POS.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/decisions/ADR-0014*.md`, `docs/OPEN_QUESTIONS.md` `## Q-62`,
  `docs/GO_LIVE_CHECKLIST.md` and `docs/runbooks/manager-guide.md` (the current wording)
- For (B): every use of `CATERING` and `Catering` in `apps/pos/src`, `apps/admin/src`,
  `apps/ordering/src` (`grep -rn`), and where the POS lets staff choose an order type

## You own

- (A) `docs/runbooks/end-of-day.md`, `docs/runbooks/internet-outage.md`,
  `docs/runbooks/try-it.md`, `docs/runbooks/card-payment-exceptions.md`,
  `docs/runbooks/stripe-sandbox-setup.md`
- (B) in `apps/pos/src/**` and `apps/admin/src/**`: only the lines that offer or filter by
  catering to staff, and their tests

## Do

A. Runbooks: the code is the authority; for each statement find the screen, route or test
   that makes it true.
1. `end-of-day.md`, `internet-outage.md`, `try-it.md`: rewrite what describes the Stripe
   reader as in use. Cards are charged on the shop's Echelon terminals; the POS records
   Cash or Credit. Add what is missing and true now: the Card settlement tab at end of day;
   what the website does when the internet or the hub is down. Fix button names against the
   code (the POS button is **Driver shifts**).
2. `card-payment-exceptions.md` and `stripe-sandbox-setup.md`: put a short box at the top:
   "Not in use: card payments through the POS are switched off (ADR-0014). Kept for the
   record." Change nothing else in them.
3. Plain English for shop staff, exact button names in bold, no jargon.

B. Catering off the screens:
4. Remove the **Catering** filter chip from the order board and any place the POS or the
   back office offers catering as a choice to staff. Do **not** change
   `packages/contracts`, `packages/domain`, the database or the API: the order type stays
   valid in the data model so that old orders still read and nothing needs a migration.
5. An existing order of that type (there may be some in test data) must still open and
   show its type in words; it just cannot be chosen or filtered for.
6. Tests: the chip is gone; an order of that type still shows on the board under "All
   types"; nothing else on the board changed.

## Done when

- No runbook you own says the Stripe reader is in use; each of your button names exists in
  the code (give file and line for each in your report, at most 30 rows).
- `node scripts/dev/check-pkg.mjs app-pos` (and `app-admin` if touched) passes.
- Report: per file what changed; every place catering still appears in code you did not
  own, as a list for the lead.
