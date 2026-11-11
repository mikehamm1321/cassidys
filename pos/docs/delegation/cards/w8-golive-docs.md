# TASK CARD w8: go-live checklist, security controls and staff guides brought up to date

Worker id: `w8` · Worktree: `C:\Dev\cassidys-wt\w8` · Migration: none · **Documents only**

## Objective

The POS has moved a long way since its go-live and security documents were drafted: cards
are now charged on the shop's own Echelon terminals and the POS only records Cash or
Credit (ADR-0014), Stripe is switched off, online ordering exists (ADR-0015), and many
features were added. Bring four documents in line with the code as it is, so the owner can
trust them. M10-T10, M6-T15, M11-T05.

## Read first

- `docs/delegation/WORKER_BRIEF.md` (the rules on paths and git apply to you; you run no tests)
- `docs/decisions/ADR-0014*.md`, `ADR-0015*.md`, `docs/specifications/ONLINE_ORDERING.md`,
  the top 60 lines of `docs/PROGRESS.md` and its session entries dated 2026-11-10
- The code is the authority. For every statement you write or keep, find the route,
  screen or test that makes it true.

## You own

- `docs/GO_LIVE_CHECKLIST.md` (find it with a search if it lives elsewhere under `docs/`)
- `docs/security/PCI_SCOPE.md`
- `docs/training/quick-cards.md`
- `docs/runbooks/manager-guide.md` (or the manager guide under `docs/runbooks/`, whatever it
  is called; if none exists, create this file)
- `.agent-drafts/w8/EVIDENCE.md` is not available to you (subagents cannot write report
  files there): put the evidence table in your final message instead.

Do not touch any other file. Not `PROGRESS.md`, `BLUEPRINT.md`, `OPEN_QUESTIONS.md`, ADRs or
specifications: if one of them is wrong, list it in your report.

## Do

1. **Go-live checklist**: every step checked against the code. Remove or rewrite steps about
   Stripe readers and on-reader tips; add what now exists: recorded Cash/Credit tenders and
   the nightly comparison with the terminals' batch report (Card settlement tab), daily
   close, register and drawer, online ordering switch and what happens when the hub is
   silent, web orders waiting to be accepted, AI phone orders, shift planning, backups and
   restore drill. Keep every human gate visible: only the owner does live keys, real money,
   the shop install, spending, importing or deleting real customer data. Mark each step
   "ready", "needs the shop", or "waits for a decision (Q-xx)".
2. **PCI scope note**: state plainly why no card data touches the POS (standalone
   terminals; the POS records a tender type and an amount), list each control with the file
   or test that proves it (for example the settlement import refusing card-number-like
   text, the transcript redaction, the storefront having no payment fields), and what
   changes when online card payment through Echelon's hosted page arrives (M8-T05, not
   built). No claims of compliance: this is evidence for the owner and their processor.
3. **Quick cards** (cashier, kitchen, driver, manager): check every button name and screen
   name against the code (`apps/pos/src`, `apps/admin/src`) and fix what drifted; add short
   cards for: taking a web order, pausing online ordering, recording a refund, suggested
   delivery runs, My schedule (shown to staff once it exists: mark it "coming"), and for
   managers: Schedule, Card settlement, AI calls.
4. **Manager guide**: one page per back-office tab as it is now (what it is for, the three
   things you do there, what cannot be undone).
5. Writing: plain English for a shop owner and staff, short sentences, no jargon, no
   marketing. Exact button names in bold.

Removed by the owner, never mention as features: gift cards, paid-outs, misc charges,
inventory, multi-location, training videos, catering, table-side ordering.

## Done when

- Every button and screen name in the four documents exists in the code (give the file and
  line in your evidence table: document line, claim, proof).
- No statement about Stripe being in use, on-reader tips, or any removed feature remains.
- Your report lists: what you changed per document, what you could not verify, and every
  wrong statement you found in documents you do not own.
