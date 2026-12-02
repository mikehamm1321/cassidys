# Wave 20: the owner's thirteen notes of 2026-11-25 (night plan)

The owner tested the practice hub on the evening of 2026-11-24, sent thirteen notes with
photos, and asked the lead to work through the night: "for anything that requires me, use your
best judgement and I will review in the morning." This file is the one plan. Every helper reads
the **Rules** and its own work package (WP). The lead keeps the **Status** table current.

- Base commit: `2ca7716` (`integration/2026-11`). Lead's checkout:
  `C:\Dev\cassidys-pos\.claude\worktrees\github-repo-access-5335c2` (read-only for helpers).
- Helper worktrees: each helper runs in the isolated git worktree the app made for it (its
  starting directory; a session hook refuses writes anywhere else). That directory replaces
  the path in WORKER_BRIEF; everything else in `docs/delegation/WORKER_BRIEF.md` applies as
  written. First commands: `pwd`, `git log -1 --oneline` (it shows `7544b02`, the merge of
  pull request 9, whose files are identical to `2ca7716`: that is the right base, carry on),
  then `pnpm install --offline --frozen-lockfile`. Give the `pwd` path in every report.
- **The app deletes a helper's worktree when a turn ends with nothing changed in it.** A
  two-phase helper therefore writes its phase-1 report into a new file
  `wave20-phase1-<id>.md` at the root of its worktree before it ends the phase-1 turn (the
  lead never merges that file). No helper ends a turn early for any other reason without
  first writing such a file.
- Nothing is merged to `main` tonight. The lead opens one pull request; the owner decides.
- Decisions the lead takes for the owner are marked **D-n** here and logged as questions in
  `docs/OPEN_QUESTIONS.md` with the default taken, so he can overturn each one.

## Rules for every helper (no drift)

1. Read `docs/delegation/WORKER_BRIEF.md`, then this section, then your WP. Do only your WP.
   If you notice something else wrong, put one line in your report; do not fix it.
2. **Two phases where the WP says so.** Phase 1 is read-only: find the cause, answer the WP's
   questions, propose the smallest change, list the files you would touch. End your turn with
   the phase-1 report. The lead answers with decisions and "go"; only then edit. A WP marked
   "one phase" goes straight through.
3. Work in your own worktree only. `export TEST_DATABASE_SUFFIX=<your id>` with
   `TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test`. Never
   `cassidys_dev`. No commits, no git writes, no dev servers, no browsers, no real printers.
4. **Test first.** The failing test comes before the fix and is shown failing in your report
   (one line). Never weaken a test. When the owner's note changes behaviour an existing test
   pins, change that test, and list it in the report with the note number.
5. Integer cents. One pricing engine. Hub authoritative. Printing through the durable queue.
   Fulfillment and payment states stay separate and enforced on the hub.
6. The screens are the owner's layout at 1024x768, touch first. Add only what the note asks
   for. Staff-facing words are plain and short. Do not change what a screen tells staff to
   say to a customer unless your WP says so.
7. Search before reading; read parts of files; run one test file while working; run
   `node scripts/dev/check-pkg.mjs <your packages>` once at the end.
8. **Local model (free, on this PC).** Allowed for small, checkable drafting only: a first list
   of missing test cases for one small module, a summary of a long log, sample data. Call
   `python "C:/Users/micha/.claude/skills/local-llm-delegate/scripts/ask_local.py" --task "..." --file <path> --effort low`.
   Never for pricing, payments, permissions, order state, or any code that ships unread.
   Check what it returns; say in your report where you used it.
9. Final report, at most 300 words: summary; files changed; tests run with counts; the test
   that failed first; deviations; open questions; what the lead should double-check. Longer
   notes go in `.agent-drafts/<id>/NOTES.md` in your worktree.

## Status

| WP | Notes | Helper (tier) | Phase | State |
|---|---|---|---|---|
| A `builder` | 1 | Opus | one | DONE, committed f366675 (agent a3b77fe90a250bf30) |
| B `notes` | 2 | Sonnet | one | DONE, committed 0d98771 (agent acbefff1c2eeb333a) |
| C `tickets` | 3a, 4a, 10 | Opus | two | DONE, committed 4e11c9d (agent a21755e9484887647) |
| D `pricing` | 8 | Opus | two | DONE, committed 280fcfd after one send-back (agent ad9bdbd2f907a5df0) |
| E `sync` | 7 | Opus | two | DONE, committed fe759fe (agent a76f18622bfe59ce5) |
| F `zone` | 9 | Opus | two | DONE, committed b7f39c4 (agent aa7cf5183e5acbe34) |
| G `drivercash` | 6 | Opus | two | DONE, committed e495d44 (agent a968207039185543d) |
| H `payflow` | 3b, 4b, 5, 11, 12, 13 | Opus maps, lead designs | two | DONE, committed acbe0fb (agent a2998e21710eff4cc) |
| Full check | all | scripts | | 05:05 green: 35 tasks, format, 128 script tests |
| Screen check | all | Sonnet verifier | | DONE 05:50: ten checks at 1024x768 on a throwaway hub; two failures found and fixed (f048fbd), then all ten pass |
| Practice hub | | lead | | NOT updated (still `2ca7716`): the app's safety check stopped it; it waits for the owner's yes |
| Pull request | | lead | | opened to `main`, not merged: the owner decides |

A helper's worktree is `C:\Dev\cassidys-pos\.claude\worktrees\agent-<agent id>`.

The lead continues a helper with SendMessage to its agent id; a helper's result is brought in
with the scratch script `take-tree.mjs <id> <worktree path>` (the same three-way apply as
`scripts/dev/wave.mjs take`, for a worktree the app made), one helper at a time, then the
package checks, then `scripts/ship.mjs` by path.
| Lead | design of H, every tier-4 diff, integration, checks, pull request, report | Fable | | |

## Decisions after phase 1 (final unless the owner overturns them)

- **WP-B done** (02:10): five preset buttons in all five note spots; taken into the lead's
  checkout; layout at 1024x768 still to be checked in a browser.
- **WP-C go:** ranch needs no code (Q-97 already says only wings and twists carry it on a
  delivery receipt; the practice hub's menu lacks the pizza grant's order-type list: the lead
  runs the menu update on the practice hub at deploy). Cancel prints are gated by
  `locations.settings.cancelTickets` (off by default; also the "take it down" wall ticket).
  Sandwich meat add-ons 1.5 oz; a missing weight prints "?" through one new optional contract
  field; bacon has no weight for build-your-own or Hawaiian in the recipe file (owner to give).
- **WP-D go (D-8 final):** under `MAX_SECTION` a topping added to a specialty section that is
  not the dearest is charged at the partial price; a build-your-own section's toppings stay
  free when it is not the dearest (the owner's 11 worked examples keep their values). His case
  becomes $35.84. Sandwich extras have no price anywhere (Q-28): nothing invented, asked.
- **WP-E go (D-7 final):** cause is the POS itself: the builder kept an old copy of the order
  while the caller's customer was attached. New pizzas go through the latest `apply`; a cart
  change refused for its revision is sent once more by itself.
- **WP-F go (D-9 replaced):** ADR-0016 forbids sending the suggestion's pin to the hub. Red
  banner only for OUTSIDE or a no-delivery customer; otherwise amber "Could not check this
  address" and a "Deliver here" button: an audited staff confirmation with no coordinates,
  single-zone fee, refused with several zones or a no-delivery shape. No PIN (question logged).
- **WP-G waits** for the pay-flow map (how a driver's collected cash is recorded) before go.
  Proposal accepted in outline: `DRIVER_BANK_CENTS` 2000, no bank issue, no drawers on the
  driver's path, one `CASH_OUT` command, three lines and one button.

---

## WP-A `builder` (note 1, one phase, Opus)

**Owner:** "When i did half and half for a byo it defaulted to both halves having that same
topping, and wouldn't let me subtract anything."

**Photo:** ticket line "1 x Large 1/2 Cheese Pizza / 1/2 Cheese Pizza $24.99", "Left half:
Cheese Pizza + Pepperoni $1.55", "Right half: Cheese Pizza + Pepperoni $1.55". In the builder,
"Left half" is the chosen section and the area "On this pizza: tap one to take it off" is
**empty**, so there was nothing to tap.

**Wanted:** on a build-your-own pizza that is split, a topping tapped while "Left half" is
chosen goes on the left half only. A topping that was on the whole pizza before the split may
be copied to both halves, but then it must be removable from one half. "On this pizza" always
lists what is on the chosen section (and can be tapped off), and Minus works on a half.

**Do:** reproduce both ways in (whole then split; split then add) in a component test, find the
cause, fix it in the builder. You own the pizza builder's files and their tests under
`apps/pos/src/order/` (name the exact files in your report). Do not change pricing.

## WP-B `notes` (note 2, one phase, Sonnet)

**Owner:** "item notes should have preset buttons: crispy, extra sauce, pesto as sauce, pesto as
topping, on account (for school purchase orders or business invoices)...they are handmade on
paper so the system just needs to leave a comment for it, and a custom note field."

**Photo:** the item panel for Buffalo Wings with "Note for this item" and a text box holding
"Crispy" typed by hand.

**Wanted:** above the text box, five large buttons: Crispy, Extra sauce, Pesto as sauce, Pesto
as topping, On account. A tap adds that phrase to the note (comma separated); a second tap
takes it out; typed text stays. The same on the pizza's note ("Pizza note"). The note prints
on the kitchen ticket exactly as today. "On account" is only a comment: no payment logic.
Keep the five phrases in one exported constant so they can become a back-office setting later.

**Do:** you own the item-note and pizza-note components and their tests in `apps/pos/src/order/`
(name them in your report). Buttons at least 56 px high, fit 1024x768 without pushing the
bottom rows off the screen.

## WP-C `tickets` (notes 3a, 4a, 10, two phases, Opus)

**Owner, note 3:** "this order for tim hammill was in process, i hit next and this ticket
printed out. it shouldn't have the ranch automatically listed under the pizza" (the payment
words on that receipt belong to WP-H).
**Photo:** driver receipt: "1x Buffalo Wings, 10 pc / Regular (sauced) / 2x Ranch", "1x Combo
Sandwich / Swiss cheese / Side green salad / Ranch / NO LETTUCE / NO TOMATO", "1x Extra Large
Combination / 1x Ranch". On the screen the pizza had no ranch.

**Owner, note 4:** "when i cancelled the order 3 tickets printed out saying those items were
cancelled, no ticket should print out when an order is cancelled."
**Photo:** "CANCELLED: DO NOT DELIVER" driver receipt, "CANCELLED" make-line ticket,
"CANCELLED" appetizers ticket.

**Owner, note 10:** "when the ticket printed out, there was no weight for the bacon. also extra
meat on the sandwich should be 1.5 oz not another 4 oz."
**Photo:** make-line ticket lists weights before each topping ("15.00 CHEESE", "1.75
PEPPERONI"...). The order had bacon on the Hawaiian half of a large half-and-half, and a
Salami Sandwich with "ADD SALAMI".

**Phase 1, answer:** (1) Where does "1x Ranch" under the pizza come from: menu data, a rule, or
the formatter? What is the smallest change so a pizza does not get it, and do the wings keep
theirs? (2) Every place a cancel enqueues a print job. (3) Where portion weights live
(`docs/specifications/RECIPE_PORTIONS.md`), what exists for bacon per size and per half, why
it was blank, and where the sandwich "extra meat" weight comes from.

**D-4a (lead):** no ticket prints when an order is cancelled, kitchen or driver. One hub
setting `CANCEL_TICKETS` (`off` default, `on` keeps today's behaviour and its tests). The
kitchen display still shows the cancel.
**D-10 (lead):** extra meat on a sandwich is 1.5 oz. A topping with no weight for a size prints
a visible "?" in place of the weight, never a blank, and you list the missing weights in your
report; do not invent a weight for bacon.

## WP-D `pricing` (note 8, two phases, Opus; the lead reads the diff)

**Owner:** "i added bacon to the hawaiian half of this large pizza, and the price didn't
change. same when i added extra salami to a salami sandwich."
**Photos:** "1 x Large 1/2 Chicken Delight / 1/2 Hawaiian $34.29"; after "+ Bacon" under
"Right half: Hawaiian" the line is still $34.29. Salami Sandwich $9.89 with "ADD SALAMI".

**Phase 1, answer:** the half-and-half rule as written in `docs/specifications/MENU_PRICING_SPEC.md`
and as coded in `packages/pricing`; exactly why the bacon added nothing; what the menu data
holds for extra toppings on a specialty half and for extra meat or cheese on a sandwich; what
the shop's own menu says (search `docs/discovery/` and the menu data; give file and line).

**D-8 (lead, provisional until phase 1):** a topping the customer adds always costs its price
for that size and portion (a half costs the half price), on top of the price the pizza had
before. A sandwich extra costs what the shop's menu says; if no price is written anywhere, do
not invent one: report it.

## WP-E `sync` (note 7, two phases, Opus)

**Owner:** "i was taking a delivery order entering a large combo then this error appeared 'this
order changed on another terminal', the customer file remained but the combo dissapeared."
**Photo:** toast "This order changed on another terminal. The ticket was reloaded. Tap again to
apply your change." The ticket shows the caller's customer ("DEV CALL A ...", 195 Hangar Way)
and "Nothing on the ticket yet". Only one terminal was in use.

**Phase 1, answer:** which second writer raised the order's revision (attaching the caller or
customer, the delivery check, the promised time, an autosave, a quote), with file and line;
how the POS treats a conflict on a cart change today; how to reproduce it in a test.

**D-7 (lead):** (1) one terminal never conflicts with itself: fix the second writer at its
source. (2) On a real conflict the POS reloads the ticket and applies the waiting cart change
again by itself when it still applies; the item must not vanish. The toast appears only when
the change cannot be applied.

## WP-F `zone` (note 9, two phases, Opus)

**Owner:** "the delivery address was obviously within the radius but it gave me that message.
same after I changed the address even closer."
**Photos:** red banner "We do not deliver to this address. Tell the customer. They can pick the
order up, or give another address." Below: "The address could not be located. Check the street
and number, or try again. Address lookup is unavailable or unresolved. Choose pickup or try
again." The map shows the pin inside the circle, with "Pin from the picked suggestion. The hub
has not placed it." Addresses: 195 Hangar Way and 100 Atkinson Lane, Watsonville, CA 95076.

**Fixed constraints:** no paid Mapbox lookups (`MAPBOX_STORED_LOOKUPS` stays off, owner rule).
Read ADR-0016, ADR-0017, `GEOCODING.md`, `DELIVERY_ZONES.md`.

**Phase 1, answer:** why "could not be located" ends in the red "We do not deliver" banner;
which coordinates exist at that moment (the picked suggestion's pin, a saved customer
address); what the two ADRs allow the hub to do with a suggestion's pin.

**D-9 (lead, provisional):** "not located" is not "outside the area": the red banner is only
for an address the hub placed outside. With a pin from a picked suggestion, the area check
uses that pin for this order. With no pin at all: an amber "Could not check this address"
and staff may continue after confirming on the map. The delivery fee rule does not change.

## WP-G `drivercash` (note 6, two phases, Opus; the lead reads the diff)

**Owner:** "the delivery driver cash drawer is too confusing, make it more simple. the drivers
always start with the same amount $20. The system doesn't need to have a separate amount for
each driver. The manager counts out their change after the drivers do, so it just needs to see
total deliveries $-total deliveries paid card=amount cash owed by driver."
**Photo:** Dispatch, "Cash bank - Driver A (dev)": "Cash drawers", "Add drawer with initial
count", "Confirm initial drawer count: Count the cash in this physical drawer once when adding
it...", fields "Drawer name" and "Initial counted drawer cash". The driver list says "Needs
cash bank".

**Phase 1, answer:** the present flow from `docs/specifications/DRIVER_SETTLEMENT.md` and the
code (what a driver needs before a run, what cash-out asks for, what the daily close reads);
how tips and fees enter the numbers today; the smallest change that gives the owner's screen
without breaking the close.

**D-6 (lead, provisional):** one hub setting for every driver's starting bank
(`DRIVER_BANK_CENTS`, default 2000). No drawers, no first counts, no per-driver amounts on the
driver's path, and a driver never "needs a cash bank" before a run. Cash-out for a driver shows
three lines: total deliveries, paid by card, cash owed by driver (the first minus the second),
and one line under them for the $20.00 bank coming back. One button records the cash-out.

### WP-G final design (lead, 02:45). Your proposal is approved with these points.

- `DRIVER_BANK_CENTS` (default 2000) in `apps/api/src/config.ts` and `.env.example`. It is the
  shift's bank; nothing is issued or journaled for it; no amount is typed at shift start.
- Before a run a driver only needs to be clocked in. "Needs cash bank" is gone.
- Cash-out screen for a driver: "Total deliveries", "Paid by card" (everything on those
  deliveries the driver did not have to collect: card on the shop terminal, online, customer
  credit), "Cash owed by driver" (the first minus the second), and under them "Bank coming
  back $20.00". One button "Record cash-out" records that the driver handed in exactly the
  cash owed. A small secondary control "Different amount" asks the amount and a reason.
- `CASH_OUT`: one idempotent command, one transaction. Deliveries are sent unpaid when the
  driver collects (tonight Finish & pay on a delivery says "Cash (driver collects)"). After
  cash-out no delivered order of that shift is left unpaid: where today's code records the
  driver's cash when the order is marked delivered, keep that; for a delivered order that
  still has money due, `CASH_OUT` records the cash as collected by that driver. Then the
  shift's delivered orders that are paid in full are completed with the lifecycle's own
  DELIVERED to COMPLETED step and its events. An order still out for delivery keeps today's
  rule (say in your report what that rule is).
- The "Register" drawer is made by the hub without a count the first time it is needed. Old
  shifts that have an issued bank still settle.
- The daily close must still balance: a test with a cash delivery and a card delivery,
  cashed out this way, closes with the right cash and no bank shown as issued or owed.
- You may edit `packages/contracts/src/cash.ts` (additive), `.env.example`, and add a dated
  section to `docs/specifications/DRIVER_SETTLEMENT.md`. Do not touch `tender.ts` beyond
  calling it; another helper changes cancels and Finish & pay tonight.

## WP-H `payflow` (notes 3b, 4b, 5, 11, 12, 13, two phases; Opus maps, the lead designs)

**Owner, note 3:** the driver receipt "shouldn't say 'nothing to collect' they still need to
collect the cash." (Photo: "PAYMENT: PAID / Paid cash $82.04 / PAID: CASH / NOTHING TO
COLLECT" on a delivery he had finished with Cash at the counter screen.)
**Owner, note 4:** "It should just require a manager code to cancel IF IT WAS ALREADY SENT
THROUGH AND PRINTED IN THE KITCHEN. if it was just an employee entering it on the computer and
they exited the screen, it shouldn't need a code."
**Owner, note 5:** "it records this payment and gives the option to undo the payment, but
because no payment actually transacted through the system it should just have the sales and
itemized ticket recorded no separate payment processing record." (Photo: after the cancel,
"Payment record - order #2: Cash $82.04, 10:12 PM, Owner (dev), [Undo this payment]".)
**Owner, note 11:** "when i selected on hold for the carryout order, it was under open orders
but there should be a button on the order taking screen that says 'on hold' that brings up a
list of orders on hold, that can be edited without a manager pin."
**Owner, note 12:** "when i went to cash the order through it said 'ready' then 'picked up' but
it needs to be simpler-it should be complete ticket-cash/credit, amount, done then the ticket
prints." (Photo: Orders board sheet "Order #1 - Pickup, Picked up - Unpaid" with Complete,
Receipt, Cancel order (manager), Close.)
**Owner, note 13:** "when i finished it no reciept printed out so I don't know how the register
reciepts look for the cashiers."

**Phase 1 is a map, no edits. Answer with file and line, at most 500 words:**
1. Finish & pay: the choices per order type, what each records and what state the order is
   left in; what "on hold" is in the code.
2. Driver receipt: how the payment block is chosen; what an unpaid delivery prints.
3. Every cancel path (discard a draft, cancel a sent order, cancel after it left) and which
   asks for a manager; when the "Payment record" sheet opens after a cancel; how money held on
   a cancelled order reaches the daily close ("mark kept"); quote the decisions Q-81 and Q-84
   in `docs/OPEN_QUESTIONS.md` in two lines each; how ADR-0019 returns customer credit on a
   cancel.
4. Orders board sheet: the steps Ready, Picked up, Complete; what the hub requires to complete.
5. `RECEIPT_AUTO_PRINT`: where it is read, what triggers a receipt, whether the practice hub's
   `.env` sets it (say only set or not set, never a value from `.env`).
6. Editing an order that was sent and is unpaid: when a manager PIN is asked, and where.

### WP-H final design (lead, 02:45, after the map). Build it in this order, tests first.

Each part is separate: its own tests, its own paragraph in the report. Existing tests that pin
the old behaviour are changed and listed with the note number. The lifecycle table in
`packages/domain/src/orders/lifecycle.ts` does not change. Money rules do not loosen except
exactly as written here.

**H1 (note 3b, D-3b) Finish & pay on a delivery.** The choices are "Cash (driver collects)"
in the first place (F1; it is today's "Driver collects" hold choice with a new name), Credit,
and Customer credit when the file has some. The counter Cash choice is no longer offered in
Finish & pay for a delivery, whatever `counterCashAllowed` says (the Pay sheet on a sent order
keeps it as today). The driver receipt needs no change: an unpaid delivery already prints
"COLLECT $total".

**H2 (note 13, D-13) `RECEIPT_AUTO_PRINT` defaults to `on`** (`apps/api/src/config.ts`,
`.env.example`, the line in `docs/GO_LIVE_CHECKLIST.md`). Tests and harnesses that need it
off say so themselves. One receipt per settled order, never two.

**H3 (note 12, D-12) "Complete ticket".**
- Hub: one new idempotent command for a PICKUP or DINE_IN order that was sent to the kitchen
  (fired) and is ACCEPTED, IN_PRODUCTION, READY, PICKED_UP or SERVED. If money is due it
  carries the tender (Cash with the amount given, or Credit; the same validations, drawer
  rules and receipt trigger as the tender route today). In ONE transaction: record the tender;
  if the order is then settled, walk the remaining lifecycle steps with the existing transition
  code (to READY, to PICKED_UP or SERVED, to COMPLETED) so every usual event is written
  (loyalty reads OrderCompleted). All or nothing. A payment that leaves a balance records the
  payment and completes nothing. An order already paid in full completes with no tender. A
  scheduled order not yet fired is refused with a plain message. No manager; whoever may record
  a payment. No "your order is ready" text to the customer for the walked steps (if the texts
  hang on the READY step, pass a flag; if that is not small, leave it and say so).
- POS, Orders board sheet, pickup and dine-in: the step buttons Ready, Picked up, Served and
  Complete are replaced by one primary button "Complete ticket". With money due it opens the
  pay sheet (Cash or Credit, amount, Done); on Done the order is completed and the receipt
  prints (H2). Paid in full: one tap completes. Delivery orders keep today's buttons.
- The order screen's own bottom row is not changed by H3.

**H4 (note 11, D-11) "On hold".**
- Order screen: a button "On hold" in the row with 86, Discard order, Discounts, Lunch
  specials, Finish & pay (the row must still fit 1024 wide; R-119's rule covers five or more
  buttons). It opens a sheet listing pickup and dine-in orders that were sent and are not paid
  in full, today's first: number, type, customer name or phone, time, amount due. Use the
  existing open-orders list and filter on the terminal; no new endpoint unless needed.
- A row tap opens that order on the order screen to change it. Each row also has "Complete
  ticket" (H3).
- Hub: adding or changing a line, or changing type, table or time, on a sent order needs no
  `ORDER_EDIT_SENT` while NO payment is recorded on it. A paid or part-paid order keeps the
  rule. Voiding a sent line (`ORDER_VOID_SENT`) and discounts over the limit keep their rules.

**H5 (notes 4b and 5, D-4b, D-5) cancels.**
- No manager for an order the kitchen never got: a draft (as today), and an ACCEPTED order that
  was never fired and has no payment on it. Everything else as today.
- When an order that has not left the shop (ACCEPTED, IN_PRODUCTION, READY) is cancelled, the
  hub in the same transaction undoes each Cash and Credit (`CARD_EXTERNAL`) record on it, the
  way it already undoes customer credit (extend the `CANCELLED_ORDER` authority to exactly
  these two kinds, for exactly this case; the cancel itself needed `ORDER_CANCEL` or a
  manager). Use the existing undo routine and its drawer rules. NOT undone by itself: cash a
  driver holds, a real card payment, anything the undo routine refuses; then today's behaviour
  stays (the order keeps the money, the Payment record sheet opens, Q-84 at the close).
- The undo inside a cancel prints nothing (no "CHANGED" driver slip).
- POS: after such a cancel, no Payment record sheet. One notice: "Order #2 cancelled. Give
  back $82.04 cash." or "Order #2 cancelled. Refund $82.04 on the card terminal." (both lines
  when both kinds were there). Cancel after the order left or was completed (Q-81) is unchanged.

Not tonight (the lead asks the owner): whether a pickup order paid in full when it is ordered
should complete by itself; whether voiding a sent item on a held order should also need no
manager; new names for the "Payment record" sheet.
