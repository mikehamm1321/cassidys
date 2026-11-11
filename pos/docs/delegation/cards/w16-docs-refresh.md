# TASK CARD w16: staff guides and the go-live checklist caught up with waves 2 and 3

Worker id: `w16` · Worktree: `C:\Dev\cassidys-wt\w16` · Migration: none · **Documents only**

## Objective

Since the go-live documents were rewritten, more was built: delivery and later orders on
the website, the Staff tab, Settings sections, loyalty points (earning only), staffing
suggestions, My shifts on the POS, the Web/AI order marker and sound, catering removed.
Bring the documents in line with the code again, and write the test script the owner will
follow to try everything by hand before go-live.

## Read first

- `docs/delegation/WORKER_BRIEF.md` (paths and git rules apply; you run no tests)
- The session entries dated 2026-11-10 in `docs/PROGRESS.md` (search `### 2026-11-10 night`),
  `docs/specifications/ONLINE_ORDERING.md`, `docs/OPEN_QUESTIONS.md` `## Q-62` and `## Q-63`
- The code is the authority: for every button, screen and message you name, find its file
  and line.

## You own

- `docs/GO_LIVE_CHECKLIST.md`, `docs/training/quick-cards.md`,
  `docs/runbooks/manager-guide.md`, `docs/security/PCI_SCOPE.md`
- `docs/runbooks/owner-walkthrough.md` (new)

## Do

1. **Go-live checklist:** the staff screen is built (Staff tab): replace "not built yet";
   add website delivery (off until a manager switches it on; needs a delivery area on the
   menu, Q-06), orders for a later time, the order marker and sound (and that nobody has
   heard it on a real terminal: a step for the shop), loyalty (off), staffing suggestions,
   Settings. Keep the four marks (ready, needs the shop, waits for Q-xx, not built yet).
2. **Quick cards:** web delivery order (attach the customer and address before sending;
   the "quoted, now" warning; it cannot be turned into a pickup), an order for a later time,
   the Web/AI marker and the sound switch, My shifts (no longer "coming").
3. **Manager guide:** Loyalty tab and Schedule's "How busy is it usually?" panel as they
   are; check the Staff and Settings sections the lead added against the code and fix them.
4. **PCI scope note:** add the new evidence where it bears on card data (the storefront
   still has no payment fields; a typed delivery address is personal data, not card data,
   and where it is kept).
5. **Owner walkthrough** (new): one page per area, each a numbered script the owner can
   follow on the dev PC in about an hour in total, with what they should see at each step:
   take a counter order and pay cash and credit; a refund; a delivery with a driver; a web
   pickup order from a phone and accepting it; pausing the website; a web order for later;
   add an employee and sign in as them; plan a week and see My shifts; close the day and
   enter a card batch. Exact button names in bold. Where a step cannot be done on the dev
   PC (no delivery area on the dev menu, no printer), say so in one line.
6. Plain English, short sentences, no jargon. Removed features are never mentioned as
   features: gift cards, paid-outs, misc charges, inventory, multi-location, training
   videos, catering, table-side ordering.

## Done when

- Every button and screen name exists in the code (evidence table in your report: document
  line, claim, `file:line`; the 40 most important).
- Report: what changed per document, what you could not verify, wrong statements found in
  documents you do not own. Under 1500 words.
