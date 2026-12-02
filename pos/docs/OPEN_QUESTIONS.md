# Open Questions — Owner Decisions

> Each question has an ID referenced in `BLUEPRINT.md` as *(confirm Q-xx)*.
> Until answered, Fable builds the behavior **configurable** using the default shown, labeled `placeholder`.
> When answered: fill in **Answer**, date and source, set Status to `Answered`, then update config/fixtures and note it in `PROGRESS.md`.
> New questions get the next free number.

| ID | Topic | Question | Default until answered | Blocks | Status | Answer (date, source) |
|---|---|---|---|---|---|---|
| Q-01 | Location & tax | Store address(es), time zone, and the exact sales-tax rate on prepared food? | America/Los_Angeles; tax 0% in fixtures (placeholder) | M2-T11, M2-T17 | Answered (partly) | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §1: Watsonville, CA; sales tax **9.75%** on food and drink; time zone America/Los_Angeles. Owner, 2026-11-23: "we don't have untaxed items": everything is taxed at 9.75%, as built. Still open: how the accountant wants tax rounded (default: half-up, once per category per order). |
| Q-02 | Pricing | Half-pizza topping price: half of the whole-pizza price, or full price? Do you sell thirds/quarters? | Half = 50% of whole, rounded half-up; WHOLE/LEFT/RIGHT only | M2-T04 | Answered | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §3.6: halves, thirds and quarters are all sold (one style per pizza; Personal never split). A topping on any section costs **half** the regular add-on price, whatever the section size. Engine: partialToppingPricing FLAT_HALF, sectionStyles all three (ADR-0011). |
| Q-03 | Pricing | Half-and-half specialty pizzas: charge the higher-priced half, average both, or sum the halves? | Higher half | M2-T07 | Answered | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §3.6: price each section as a whole pizza (its specialty price or the cheese price) plus its own half-price toppings; **the pizza costs the most expensive section**; whole-pizza toppings add full price. Engine: splitPricing MAX_SECTION (ADR-0011). |
| Q-04 | Pricing | How do "N-topping" prices count toppings? Does double/extra count as 2? Credit for removing a specialty topping? Substitution rules? | Double = 2 toppings; no removal credit; 1-for-1 swap for equal/lower tier | M2-T05, M2-T06 | Answered (partly) | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §3.5: no N-topping price tiers at Cassidy's (every topping is a flat per-size add-on); leaving a topping off a specialty does not lower the price (no credit); adding a topping to a specialty costs the regular add-on; if the topping is already on it, ask whether they want extra. Still open: whether extra cheese and the alternative sauces (pesto, creamy, BBQ) cost an add-on (doc says "likely"), and substitution rules. |
| Q-05 | Coupons | Can coupons be combined? With combo deals? List current coupons and specials | One order-level coupon + automatic line deals; no double discount on a line | M2-T09 | Answered (partly) | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §12: discounts in use: $3 off an XL, $2 off a Large, $1 off a Medium, 15% business, 20% employee, 15% school, 10% other, manual %, gift certificate redemption; each needs an owner/manager approval rule. Still open: per-pizza vs per-order for the $ offs, and stacking. |
| Q-06 | Delivery | Delivery fee(s), zones, minimum order, and is the delivery fee taxed? | Fee $7.00, minimum $25.00, fee taxed (the area: Q-69) | M2-T11, M5-T05 | **Answered** 2026-11-14 (fee) and 2026-11-23 (minimum, tax) | Owner, 2026-11-14: "only for delivery $7 fee". Owner, 2026-11-23: "Minimum delivery is $25. Fee is taxed." Built 2026-11-23: see "Owner's answer, 2026-11-23 (Q-27 and Q-06)". The area is still the 2-mile circle until he draws it (Q-69, Q-70). |
| Q-07 | Permissions | Discount size that needs a manager PIN? Which actions need a manager? | > 10% or > $5 needs manager; voids after send, refunds, no-sale need manager | M3-T02, M6-T10 | Open | |
| Q-08 | Hardware | Number of terminals (model/OS), kitchen printers (exact Star model, USB/LAN), cash drawers (how many, and what each is plugged into: a printer's drawer port, or the PC), network setup, KDS screens? | Assume 3 terminals, 2 kitchen + 1 receipt printer | M0-T05, M4 | Open | |
| Q-09 | Payments | When the internet is down: cash only, or accept the risk of offline card payments? | Cash only | ADR-0009, M6 | Open | |
| Q-10 | Tips | On-reader tip prompt at the counter? Delivery tips added later? Tip pooling? Pay tips without deducting card fees? | On-reader tips for card; delivery tip on reader at door or added by driver; no fee deduction | M6-T08 | Open | Interim 2026-11-08 (Q-39): counter card payments carry no tip until this is answered; delivery keeps the driver-tip flow. |
| Q-11 | Migration | Can SelbySoft export customers, addresses, order history, gift card balances? In what format? | Assume CSV export available | M0-T06, M5-T11 | Open | |
| Q-12 | AI phone agent | Current agent stack and repo location; how orders reach SP1 today (XML folder path/format); do phone lines run through Twilio (for caller ID)? | Claude + LiveKit + Twilio; XML drop folder | M5-T06, M7 | Answered (partly) | 2026-11-16, read from the agent's own repository `mikehamm1321/cassidys-phone-ordering` (its `docs/PROJECT_STATE.md`): Claude with a LiveKit Cloud voice worker, a Twilio test number, backend on Vercel with Neon. Orders do **not** reach SP1 by XML: staff retype them from the agent's dashboard. The shop's own number has not been routed to the agent. Owner, same day: the agent reaches the hub through the hosted ordering service (ADR-0018). Still open for caller ID (M5-T06c): the shop's lines themselves are not on Twilio. |
| Q-13 | ProfitPlus | What is ProfitPlus technically (spreadsheet, app, database)? How should sales/usage data flow in and out? | CSV export/import | M9-T06 | Partly answered | 2026-11-09 owner chat: "Yes, use ProfitPlus": ProfitPlus stays the inventory and recipe system; the POS does not build its own (M9-T01–T05 deferred). Still open: a sample of the file ProfitPlus imports, so the export columns can be matched (default: specifications/PROFITPLUS_EXPORT.md). |
| Q-14 | Business day | What time does the business day end (for late-night orders)? | 04:00 local | M3-T04 | Open | |
| Q-15 | Order numbers | Do order numbers reset daily? Starting number? | Reset daily at business-day start, start at 1 | M3-T04 | Open | |
| Q-16 | Kitchen | Kitchen stations (make line, oven, cut/expo, wings/fryer, salads) and which items print where? Paper, KDS, or both? | One make-line printer + one expo/receipt printer | M4-T01, M4-T06 | Open | |
| Q-17 | Fees & surcharges | Any service fee, card surcharge, or cash discount program? (California fee-display rules apply) | None | M2-T11 | Open | |
| Q-18 | Drivers | Bank, vehicle reimbursement, tips and cash settlement | $20 bank; cash tips retained; manager-recorded card-tip cash payout and counted cash/receipt handoff. Company trucks, fuel and insurance; no personal-vehicle mileage in normal settlement. | Implemented M5-T09b/T10 through3769498; Q-36 approval | Answered | 2026-11-08 owner chat and vehicle follow-up; specifications/DRIVER_SETTLEMENT.md |
| Q-19 | Cloud | Hosting preference and monthly budget for cloud services (online ordering, backups, reports)? | Decide in ADR-0008 before M7 | ADR-0008, M7, M8 | Open | 2026-11-10: now needed before go-live (online ordering, Q-56); asked again plainly as Q-58. |
| Q-20 | Volume | Typical and peak orders per hour (Friday), split by delivery/pickup/dine-in; average ticket | 60 orders/hour peak; 60% delivery | §15.3 targets, M10-T06 | Open | |
| Q-21 | Accounting | Accounting system (QuickBooks Online? accountant's preferred export)? | CSV journal export | M9-T10 | Open (default built) | 2026-11-09: the default is built: Reports → For your bookkeeper downloads one balanced journal entry per day in QuickBooks Online's import layout, with placeholder account names (specifications/ACCOUNTING_EXPORT.md). Still needed from your bookkeeper: which system, the account names to use, and one test import. 2026-11-10 (M6-T09): a card refund on an order that was not cancelled posts to "Refunds given" (like a late discount); on a cancelled order it clears the customer credit. Sales tax is not reduced by a refund: ask the bookkeeper whether it should be. |
| Q-22 | Online ordering | Website domain and current online-ordering provider (if any)? | New subdomain e.g. order.<domain> | M8 | Answered | 2026-11-10, owner chat (Q-56): cassidyspizza.com, a site with no ordering; no provider today. |
| Q-23 | Review | Who reviews payment/security code before it goes live (owner, hired reviewer)? | Owner + Claude code review | H-PAY gate | Open | |
| Q-24 | Gift cards | Do you sell gift cards today? Balances to carry over? | Defer gift cards to after go-live | M6-T14 | Closed: not built. The shop does not use gift cards (owner, scope review 2026-11-10) | |
| Q-25 | Labor | Number of employees, current time clock/payroll provider, break tracking needs | Basic time clock; payroll export CSV | M9-T08 | Partly answered | 2026-11-09 owner chat, on the California time clock defaults and a manager fixing their own shift (logged under their name): "Yes that is fine." Both stay as built (specifications/TIME_CLOCK.md). Still open for M9-T09: pay rates for labor %. |
| Q-26 | Menu | Prices for: heart-shaped pizza (Large only), a slice, pan specialty pizzas (likely specialty + pan add-on), fried mushrooms S/L, fries S/L, bottled water, large/to-go soda, coffee, apple juice, milk, sides (ranch, pizza sauce, jalapeños, chips, BBQ sauce, anchovies), extra ranch, salad bar single/all-you-can-eat, merchandise | Item absent from the published menu until priced | M2-T17 | Open | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §14 |
| Q-27 | Menu | Store hours per day (the menu document has none) | 11:00 am to 10:00 pm Sunday to Thursday, 11:00 am to 11:00 pm Friday and Saturday | M2-T17, M3-T06 | **Answered** 2026-11-23 | Owner, 2026-11-23: "Opening hours are 11 am-10 pm Sunday-Thurs, then 11-11 Fri-Sat." Built 2026-11-23: see "Owner's answer, 2026-11-23 (Q-27 and Q-06)" and Q-95 (the counter is never blocked). |
| Q-28 | Menu | Sandwich upcharges (cheese choices, extras) and the Pizza Sandwich build | Sandwiches at 9.89 with free options. Pizza Sandwich build answered 2026-11-09 (up to three toppings; forced side and cheese on sandwiches); toppings included in the price (owner, 2026-11-09); sauce choice open in Q-51 | M2-T17 | Partly answered | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §7 |
| Q-29 | Beer & wine | Tap, bottle and house-wine prices; ID check flow at the counter | Not on the published menu until priced; AI agent never sells alcohol | M2-T17, M3-T07 | Open | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §9 |
| Q-32 | Combos & deals | The menu document lists no combos or deals (family deal, pizza + wings + 2-liter, lunch special). Are there any? Items, sizes, price, days and hours, and whether the counter should offer them automatically when a cart qualifies | No combos published; the combo builder (M3-T09) waits for the first real deal | M3-T09 | Open | 2026-11-07 |
| Q-31 | Split pricing | A topping added to both halves separately (left pepperoni + right pepperoni) prices as two half toppings (1.55 + 1.55 = 3.10 at Large, same as a whole topping); but a half topping on one half only is a flat half price (1.55) while the other half's specialty covers its own toppings. Confirm this matches how you charge; also whether a topping on 2 of 3 thirds is 2/3 or the flat half price | Flat-half rule as configured (ADR-0011); thirds/quarters portions priced by fraction | M3-T08, H-MONEY-POLICY | Open | 2026-11-07, builder card |
| Q-30 | Free ranch | Confirm the free-ranch counts (1 per order with any pizza; +2 per 10 wings, +1 per 5 wings, +2 per large twists, +1 per small twists) and the price of extra ranch | Rule built as configuration from §5; extra ranch unpriced | M2-T17, M4-T02 | Open | 2026-11-07, docs/discovery/CASSIDYS_MENU_AND_PRICING.md §5 |

Recovered follow-up notes (format repair only, 2026-11-08): Q-05 still needs the
owner's rule when a coupon meets an already-discounted line (skip or refuse).
Q-04 substitution pricing remains open; the earlier EXTRA-count question assumed
N-topping tiers, which the owner's answer says Cassidy's does not use. The earlier
Q-03 cheaper-half topping question is superseded by the owner's per-section/MAX_SECTION
answer above, with the remaining split-pricing confirmation tracked in Q-31.

## Q-18 implementation checkpoint — bank, reimbursement and settlement

Owner answers, 2026-11-08 chat: starting bank $20; drivers are paid employees;
drivers keep cash tips; card tips are paid in cash from the register with a manager;
drivers count cash, bundle it with receipts and hand it to the manager; a manager
shows the driver what is owed. Owner authorized engineering judgment on established,
efficient procedures rather than requiring an exact copy of current practice.

Selected design: explicit $20 bank confirmation, separate recorded cash hand-in
and card-tip payout, manager approval, expected/count/difference shown separately,
no automatic wage/tip deductions. Details, sources and examples are in
specifications/DRIVER_SETTLEMENT.md. This is a recorded design, not implemented
payment behavior. No additional approval is needed to retain these owner answers.

Owner follow-up, 2026-11-08: company-owned trucks, company-paid fuel and insurance;
employees are added to insurance when becoming drivers. No personal-vehicle mileage
reimbursement belongs in this normal workflow. Any future personal-vehicle exception
needs its own explicit policy; do not infer permission to use an uninsured vehicle.
Shop-funded float is the recommended
design, not a confirmed historical fact about who currently supplies the $20.
Payment implementation still follows the existing H-PAY review process; no live
keys or real-shop actions authorized by inference. Q-18 business questions are
answered; do not keep blocking design work on the former vehicle question.

## Q-07 interim reading — discount limit (2026-11-09 overnight, M6-T10c)

The hub now asks for a manager above the discount limit. Q-07's default says "more than
10% or more than $5 needs a manager". It is applied **per kind** for now: a percent
discount over 10%, or a dollar discount over $5. So 10% off a $200 catering order ($20)
needs no manager, and $5 off a $6 order does not either.

**The stricter reading** would ask for a manager whenever the discount is over 10% *or*
over $5 in money, whatever kind was typed, and re-check when lines are added later.
**Recommendation:** the stricter reading, since it caps the money given away. Say which
you want (and the real limits) when you answer Q-07; it is a small change.

**Why it matters more now (2026-11-09):** a sent order whose total is $0 now settles as
comped and can be completed (risk R-02). Under the current reading a cashier can make a
small order $0 alone (a $5 amount discount on a $4.50 item) and close it. The stricter
reading would need a manager for that, since it is 100% off.

## Q-13 follow-up — Should the POS keep inventory, or should ProfitPlus? (answered 2026-11-09: ProfitPlus)

**Answer (owner chat, 2026-11-09):** "Yes, use ProfitPlus." ProfitPlus keeps inventory,
recipes and counts; the POS sends it sales. M9-T01 to T05 are deferred (not built);
M9-T06 becomes the ProfitPlus sales export. **Still useful:** a sample of a file
ProfitPlus imports (or a screenshot of its import screen), so the columns can be
matched exactly; until then the export uses the default layout in
`docs/specifications/PROFITPLUS_EXPORT.md`.

The original question, kept for the record:

Added 2026-11-09 overnight. The Blueprint's M9 builds inventory, recipes, counts and
food-cost variance into the POS (M9-T01 to T05) and a ProfitPlus connector (T06). You
already keep inventory and recipes in ProfitPlus, so building both would mean two
places to keep recipes and counts, and two food-cost numbers that disagree.

- **Paused until you answer:** M9-T01 to T06. Nothing is lost by waiting; the sales
  side is ready.
- **Ready now:** the sales reports (M9-T07). The product-mix CSV (what sold, by item and
  size, per day or any range) is what most inventory tools import to work out usage.
- **Recommendation:** keep ProfitPlus as the inventory and recipe system for go-live and
  feed it the product-mix CSV (or whatever format it imports; tell us what it is: a
  program, a website, a spreadsheet). Build POS inventory later only if ProfitPlus
  cannot take sales in.

## Q-58 — Where the online ordering site runs, and what it may cost per month (answered in part 2026-11-10)

**Answer (owner chat, 2026-11-10):** "the website is going to be cassidyspizza.com which is live
already hosted on replit."

What follows (lead's reading, ADR-0008 updated to match):
- **Host: Replit**, where the site already is. The ordering service (`apps/cloud-api`, Node
  and PostgreSQL) and the storefront are built to run there: one Node process that serves the
  API and the built storefront, a `DATABASE_URL` from Replit's PostgreSQL, and the hub key and
  status secret as Replit Secrets. Nothing Replit-specific goes into the code.
- **Address:** ordering lives on the shop's own name, either `cassidyspizza.com/order` (if the
  ordering app becomes or sits behind the existing site) or `order.cassidyspizza.com` (a second
  Replit deployment). Decided when the existing site's project is seen; both work unchanged.
- **Still the owner's:** the deployment itself (his Replit account), an always-on deployment
  type (a sleeping app would make the shop look closed and delay orders; Replit bills for
  that), and adding the secrets. Step-by-step notes come with the runnable service.
- **Needed from the owner when convenient, not blocking:** what the current site is built
  with (a Replit project link or its files), so the "Order online" button and the page style
  match it.

The original question, kept for the record:


Added 2026-11-10. Online ordering is now part of the build before go-live (Q-56). A site that
customers reach from their phones cannot run on the shop's hub: it needs a small hosted
service (the "cloud" of ADR-0008 and Q-19). Three decisions are yours:

1. **Budget.** A small host with a managed database costs about $15 to $40 a month at this
   size. Is that acceptable? (Nothing is bought until you say so.)
2. **Address.** Recommendation: `order.cassidyspizza.com`, with an "Order online" button on the
   site you have now. Who can change the settings of the cassidyspizza.com domain (who is it
   registered with)?
3. **Accounts.** The host and the domain account must be in the business's name. I can prepare
   the steps; you or a person you name creates the accounts (I never create accounts).

**Until answered:** the storefront and its service are built and tested on this PC only. No
money is spent and nothing is put on the internet.

## Q-57 — Echelon's documentation for online payments (waiting for the salesman's email)

Added 2026-11-10. Online orders will be paid through Echelon (Q-56). To build that I need what
the salesman is sending: which gateway Echelon uses for online payments, whether it has a
hosted payment page (so card numbers never touch our site), a test account, and the developer
documentation. **When it arrives:** drop the files into `docs/` (or forward what he says) and
tell me. **Until then:** the storefront is built up to the payment step with a test payment
stand-in; "pay at pickup / pay the driver" works without Echelon.

Also worth asking him: does a refund of an online payment have to be made in Echelon's portal,
or can software request it?

## Q-56 — Echelon stays; the POS records Cash or Credit; online ordering before go-live (answered 2026-11-10)

**Answer (owner chat, 2026-11-10):** the owner keeps Echelon payment processing.

- **In person:** cards are charged on the shop's standalone Echelon terminals, "not handled by
  POS". Phone orders for delivery paid by card are keyed into the Echelon terminal too.
- **How SP-1 does it today:** "2 buttons when they go to process the order: cash or credit. For
  the cashiers up front, they just hit cash for both types of payment and put the credit card
  receipt in the register after charging them using the Echelon terminal. For the delivery
  orders, they select cash or credit and it shows up on their printout when they go to settle
  their deliveries: the total cash they owe and the total credit cards."
- **Online:** no online orders today; cassidyspizza.com is a site with no ordering. "Online
  ordering should be part of the milestones, not after go live." Payments are to be set up
  "only for online orders", when the build gets there.

What follows from it (ADR-0014):

- The POS gets **Cash** and **Credit** when an order is paid. Neither charges anything; both
  record who took the payment. Built as M6-T06.
- Driver settlement shows cash owed and the credit card total (M5 follow-up, with M6-T06).
- The Stripe reader work stays in the code, switched off. No more Stripe work: M6-T08 on-reader
  tips and M6-T10e are closed as not needed. Stripe go-live steps leave the go-live checklist.
- M8 online ordering is back on the path to go-live; its payment step waits for Q-57 and its
  hosting for Q-58.
- This answers Q-22 (domain cassidyspizza.com, no provider), Q-53 (yes, before go-live) and the
  card half of Q-39. It answers Q-40 in part: see there.

## Q-55 — How the shop handles money on SP-1 today (parked by the owner, 2026-11-10)

**Current update (Q-59):** the split-check timing deferral below is superseded: M6-T07 is restored before go-live. Explicitly unused gift cards/paid-outs/misc charges remain excluded. M6-T11 and T12a–c have since shipped; Q-40 now gates additional physical count/float policy, not the completed daily-close foundation. The original answer and interpretation below are retained as history.

**Answer (owner chat, 2026-11-10):** "Leave q-55 alone for now, we don't use any of those
features except the cash drawer has a button 'no sale' which is used for opening the register."

What follows from it:

- **Parked.** No more questions on this until the owner raises it or the shadow shifts (M11)
  need it.
- **Split checks are not used on SP-1.** M6-T07 (split payments) is therefore deferred to after
  go-live (BLUEPRINT §17 scope note, 2026-11-10). Q-54 still allows building it in the sandbox
  if the owner wants it back.
- **"Paid out", "Misc charge" and "Gift card" are not used.** No equivalents are planned
  (gift cards were already deferred, Q-24).
- **"No sale" is used, to open the register.** The counter cash drawer work (M6-T06/T11, still
  waiting on Q-40) must have a No Sale button that opens the drawer and is logged with who
  pressed it. Whether it needs a manager PIN is part of Q-40 (the earlier default said yes; if
  cashiers press it all day, a logged press without a PIN fits the shop better).

The original question, kept for the record:

Added 2026-11-10. The new POS has to match what the shop does today, and nobody has written
that down yet: `docs/discovery/CURRENT_WORKFLOWS.md` is still an empty form. The build is not
blocked today, but the pilot is: the go-live checklist compares the day's totals with "SP-1's
way of counting", and split payments and the daily close should work the way your staff expect.

A few sentences each is enough (or photos of the SP-1 screens and an end-of-day printout):

1. **Splitting a check.** When two people pay for one order, what do you do on SP-1 today:
   split by amount, by item, or evenly? How often does it happen?
2. **Refunds and voids.** When a paid order goes wrong, do you refund to the card, give cash
   from the drawer, or give a credit? Who is allowed to?
3. **The cash drawer.** How much is in it at opening? Who counts it, and when? What happens
   when it is over or short?
4. **End of day.** Which report do you print, and which numbers on it do you actually use
   (for the deposit, the bookkeeper, tips)?
5. **The buttons "Paid out", "Misc charge" and "Gift card"** on SP-1's start screen: which of
   them do you use, and for what?

**Until answered:** split payments (M6-T07) are built as "pay part of the balance by card,
more than once", which covers two cards on one order. The part-cash half at the counter waits
for Q-40 (counter cash) either way. The daily close keeps waiting on Q-40.

## Q-54 — Approve the rest of the card work, in the test sandbox only (approved 2026-11-10; finished by Q-56)

**Finished 2026-11-10 (Q-56):** the owner keeps Echelon and its standalone terminals, so the
Stripe reader work stops here. What was built (refunds, the stuck-payment tools) stays in the
code, switched off with `CARD_PAYMENTS=off`.


**Answer (owner chat, 2026-11-10):** "Approve Q-54". Items 1 to 3 (refunds and voids, the
stuck-payment tools, split payments) are approved for building and committing in the Stripe
TEST sandbox, without asking again for each piece; item 4 (tips) waits for Q-10 and Q-39. Not
included: live keys, real money, the shop rollout (go-live checklist, separate approval).
Independent reviews, tests and browser checks continue as before.

**Progress:** item 1 built 2026-11-10 (M6-T09): card refunds, all or part, with a reason and a
manager PIN; a refund after a cancel is offered at once. Checked against the real TEST sandbox
($5.00 then $7.34 refunded and booked once each). Card tips and cash are not refunded yet (Q-10,
Q-39, Q-40). Item 2 built 2026-11-10 (M6-T10b): a manager can check a stuck card payment
with Stripe, cancel it, and release a reader a finished payment still holds; a cancel no
longer waits for a reader that does not answer. Checked against the real TEST sandbox. Item 3
(split payments) was deferred under Q-55; Q-59 now restores M6-T07 using the current Echelon architecture, without reactivating Stripe.


Added 2026-11-10. Card payments work today only as "take the full balance on the reader", in
the Stripe TEST sandbox you approved (Q-38). Before go-live the POS also needs:

1. **Refunds and voids** (M6-T09): a manager refunds all or part of a card payment, with a
   reason and their PIN; a sent order that is cancelled before payment is voided. Refunds go
   back through the same card company that took the payment, never as cash by default.
2. **The manager's tools for a stuck card payment** (M6-T10b): resolve a payment the hub could
   not confirm (look it up at the card company, then mark it paid or cancelled), and release a
   held reader.
3. **Split payments** (M6-T07): part card, part cash, or two cards on one order.
4. **Tips on card payments** (M6-T08): waits on your answers to Q-10 and Q-39 (who gets
   counter tips); built only after those.

All of it stays in the TEST sandbox: no live keys, no real money, no shop rollout (those are the
go-live checklist, M10-T10, and your separate approval). Each piece gets tests, an independent
review and the browser checks, as before.

**Recommendation:** approve items 1 to 3 in the sandbox now (refunds first); item 4 after Q-10
and Q-39. Until you answer, I work on the parts of go-live that move no money.

## Q-53 — Your own online ordering, after go-live? (answered 2026-11-10: build it before go-live)

**Answer (owner chat, 2026-11-10):** the shop takes no online orders today; cassidyspizza.com
has no ordering. "Online ordering should be part of the milestones, not after go live." M8 is
back on the path to go-live (Q-56); hosting is Q-58, payments Q-57.

The original question, kept for the record:

Added 2026-11-10 (scope review). The plan had an online ordering website with customer
accounts and its own cloud service (M8). It is not needed to replace SP-1, so it now waits until
the new POS runs the shop. Do you take online orders today (which service), and would you want
your own site later? Default: **not built**; revisit after go-live, with Q-19 (cloud budget).

## Q-52 — How long to keep customer data, and do privacy laws apply? (answered in part)

**Answer (owner chat, 2026-11-09):** "customer profiles are kept indefinitely, same with
sales." Items 1 and 3 answered as built: no automatic erasure of profiles, sales records kept
forever. Item 2 (90 days for caller-ID and AI caller details) stays the default. Still open:
item 4 (does CCPA apply; ask the accountant or attorney).

Added 2026-11-09 (M10-T08 privacy). The POS can now export everything it holds about a
customer and erase them on request (docs/security/PRIVACY.md). Built with these defaults;
each is a setting:

1. **Customer profiles** (name, phones, addresses, notes): kept until a manager or you erase
   them. Should profiles with no order for a long time be erased automatically (for example
   after 3 years)? Default: **no automatic erasure** (it deletes data, so it is your call).
2. **Caller-ID log and the AI phone caller's name and number:** cleared after **90 days**.
3. **Past orders** keep the customer's name and address as they were on the order, until the
   customer is erased; sales, tax and payment records are never deleted. How long must sales
   records be kept? Default: **forever** on the hub (the accountant usually says at least 4
   to 7 years).
4. **Do California privacy rules (CCPA) apply to the shop?** They usually start at a revenue
   or customer-count threshold. Ask your accountant or attorney; either way the export and
   erase buttons are there.

**Recommendation:** keep the defaults; ask the accountant about items 3 and 4 at the next
visit.

## Q-51 — Chicken Pesto pizza and its bacon choice; Pizza Sandwich details (answered in part)

**Item 2 answered (owner chat, 2026-11-09):** "pizza sandwich toppings don't cost extra it is
just the price of a sandwich with up to 3 toppings" (as built: 9.89 with up to three toppings
included). Still open: item 3 (can the cashier change the sauce).

**Answer in part (owner photo, 2026-11-09):** SP-1 rings a Medium **Pesto Chicken** at 16.79 +
10.00 = 26.79 (the specialty row), with pesto sauce, chicken, tomatoes, red onions and garlic,
and a forced **Bacon / No Bacon**. Built that way. **Sizes confirmed (owner chat,
2026-11-09):** "pesto chicken sizes are the same as the other specialty prices" (Personal
10.99, Small 18.79, Large 34.29, Extra Large 41.49, as built). Item 1 is answered. Still
open: item 3 below. Answered and built 2026-11-09: a Pesto Chicken half asks the bacon
question on that half, and once answered it stays in the grid with the specialty's ingredients
("The pesto needs to ask even if it's a half pizza…").

Added 2026-11-09 (your message: pizza sandwiches, and forced modifiers for the Chicken Pesto
pizza's bacon and the sandwiches' side and cheese).

Done now: the **Pizza Sandwich** is on the menu at 9.89 with up to three pizza toppings,
chips or a side salad (forced), extra or no cheese, and a dressing. The other sandwiches ask
**chips or salad** and **American, Swiss or no cheese** every time (forced, nothing picked in
advance); extra cheese moved to the extras. Managers and the owner can make any group forced
in the admin (Menu → Modifier groups → "Forced: the cashier must pick").

1. **Chicken Pesto pizza.** It is not on the menu you sent on 2026-11-07 (the closest are
   Chicken Delight and Pesto Lovers Delight). What is on it, and its price per size? And the
   bacon choice: is it "with bacon / no bacon" (must answer), or something else?
2. **Pizza Sandwich toppings.** Default now: the three toppings are included in the 9.89
   and nothing more is charged. Is that right, or do toppings cost extra?
3. **Pizza Sandwich sauce.** Default now: pizza sauce and mozzarella come on it, with no
   sauce choice. Should the cashier be able to change the sauce?

**Recommendation:** send the Chicken Pesto recipe and prices (a photo of the SP-1 screen or
the menu is enough); I will add it with the forced bacon choice.

## Q-50 — Wall tickets for orders taken ahead: which orders, and how many copies? (answered 2026-11-09)

**Answer (owner chat, 2026-11-09):** "1. Yes every ticket. 2. The same kitchen printer. It gets printed and put on the wall." Kept: every order taken for a later day prints a wall ticket, on the kitchen printer its kitchen tickets go to (one copy with the shop's one kitchen paper printer). If a second paper printer is ever added, the wall copy should still print once, on the kitchen printer: revisit then.

Added 2026-11-09 (your request: an order taken in advance prints a ticket for the wall
right away, with the day and time on top, and prints again on the day). Built and working.

1. **Which orders?** Default now: **every** order taken for a later day prints a wall
   ticket. If you only want them for big orders, tell me the size (e.g. 5 pizzas or more).
2. **How many copies?** One per kitchen paper printer the order goes to. With one printer
   that is one copy. If the shop has two paper printers, tell me which one should print the
   wall copy.

**Recommendation:** keep "every advance order" (small advance orders are rare and still
worth seeing), and one copy on the main kitchen printer. (The wall ticket never prints the
customer's name; please keep names and phone numbers out of order notes.)

## Q-49 — Longer PINs for the owner and managers? (answered 2026-11-09: 4 digits for now)

**Answer (owner chat, 2026-11-09):** "4 digits for now." Kept: 4-digit PINs for everyone. Slow guessing is limited per terminal and alerted to the owner (M10-T01); revisit if the alert ever fires.

Added 2026-11-09. PINs are 4 digits and one PIN signs a person in. The hub now limits and
records wrong PINs and warns you when they pile up, but a determined employee guessing
slowly could still find someone's PIN in a day or two. The owner's and managers' PINs
matter most (pay rates, refunds, approvals).

**Default now:** 4 digits for everyone.
**Recommendation:** 6 digits for the owner and managers (100 times harder to guess), 4 for
everyone else. They type it a few times a shift; it is a small cost.

## Q-48 — How should hub alerts reach your phone? (answered 2026-11-09: ntfy, plus a heartbeat)

**Answer (owner chat, 2026-11-09):** "Do what you think is best." Chosen: **the ntfy app**
for alerts (free, no account) and an **outside heartbeat** (e.g. healthchecks.io, free) for
the hub PC going dark. Both are switched on at the hub install (M10-T03): the installer
makes a private topic name and the owner subscribes to it in the ntfy app; the owner makes
the free heartbeat account (an account in the owner's name; an agent never makes one) and
pastes its ping link into the hub's settings. Steps: docs/runbooks/monitoring.md.


Added 2026-11-09. The hub now checks itself every minute: is it answering, can it reach its
database, are kitchen and screen updates flowing, are orders reaching the kitchen, is the
disk filling up, are backups running. Each problem is written to a log on the hub. To get
it on your phone, pick one:

1. **The ntfy app (recommended):** free, no account. Install "ntfy" on your phone and
   subscribe to a private topic name I give you; alerts arrive as notifications (urgent
   ones can ring through Do Not Disturb). Works today: it is built and tested.
2. **Email:** needs an email account for the hub to send from (e.g. a Gmail app password).
3. **Text message (SMS):** needs a paid service such as Twilio (about $1 a month plus about a
   cent per text) and an account in your name (H-SPEND).

**Also worth deciding:** if the whole hub PC loses power, nothing on it can send an alert.
A free outside "heartbeat" service (e.g. healthchecks.io) can text or email you when the
hub stops checking in. It needs a free account in your name.

**Default now:** alerts go to the hub's log only, and the shop's terminals show the kitchen
and printer problems as before.

## Q-47 — Order numbers after restoring the database (answered 2026-11-09: keep the default)

**Answer (owner chat, 2026-11-09):** after the example (next order #142, then #143 and up; #45–#141 skipped that day only; the next business day starts at #1), "do whatever is developer standard". Kept: a jump of 100, or 5 per minute the backup is old if more.

Added 2026-11-09. If the hub ever has to be restored from a backup, the backup can be up
to 5 minutes old, so a few orders taken just before the failure are gone from the system
while their tickets are already on the line. To make sure no new order gets the same
number as one of those tickets, **order numbers jump forward by 100** after a restore
(order #42 is followed by #142). Everyone also signs in again.

**Default now:** a jump of 100 (enough for any 5-minute window at Cassidy's volume), or 5 numbers per minute the backup is old if that is more.
**Recommendation:** keep it. The jump only happens after a restore, which should be rare.

## Q-46 — Limits on AI phone orders (open; risk R-13)

Added 2026-11-09. So a runaway or misled phone agent cannot flood the shop, the hub now
limits each agent key. **Defaults now** (settings, easy to change):

- at most **20 new orders and 120 price checks a minute** per agent;
- an order over **$300 or 30 items** is not taken by the agent: it tells the caller it will
  pass them to staff (a catering-size order is better taken by a person).

**Recommendation:** keep these unless you take big phone orders often; tell me your largest
usual phone order and I will set the cap just above it.

## Q-45 — May managers see labor cost? (answered 2026-11-09: owner only)

**Answer (owner chat, 2026-11-09):** "Owner only." Labor dollars, labor % and pay rates stay
with the owner (`PAY_RATES_MANAGE`), as built. Managers keep hours and overtime on the
time clock.

The original question, kept for the record:

Added 2026-11-09. Labor % needs labor dollars. Managers already see each person's hours
on the timesheet, so with daily labor dollars they could work out anyone's hourly rate:
compare two days, or add a one-hour shift on an empty past day and read the cost. The
independent review showed both.

- **Default now (privacy first):** only you see labor dollars and labor % (in Reports)
  and pay rates (the Pay rates tab). Managers still see hours and overtime on the time
  clock.
- **The option:** let managers see labor % too (useful for staffing on a busy night),
  accepting that a determined manager could work out rates.
- **Recommendation:** keep it owner-only unless you want managers running labor; it is a
  one-line permission change either way.

## Q-44 — Plan staff shifts in the POS? (open; M9-T09 schedule view)

**Current update (Q-59):** advance planning is restored as M9-T09a. The earlier recommendation to postpone it is superseded; scheduling rules/details still need the owner's answer.

Added 2026-11-09. The Blueprint's M9-T09 asks for labor % (built) and "a basic schedule
view". Planning who works when, ahead of time, is a feature of its own: entering the
week's shifts, showing them to staff, maybe comparing planned with worked hours.

- **Built now:** the Time clock tab's weekly view of who worked when, the payroll file,
  and labor % per day in Reports (with the pay rates you set on the Pay rates tab).
- **The option:** a week grid where a manager plans shifts, shown on the terminals, with
  planned against worked hours.
- **Recommendation:** keep however you schedule today (paper, a group chat or an app) for
  go-live, and add planning later if it would save you time. It is a scope decision, so
  nothing is built until you say yes.

## Q-43 — Three small ticket and screen choices (1 answered 2026-11-09; 2 and 3 open)

Added 2026-11-09 overnight while testing the order screen by hand. None is a bug; each is
your taste, so nothing changed. Tell me if you want any of them different.

1. **"Regular crust" on every pizza.** The ticket (screen and kitchen printout) lists the
   regular crust on every pizza, because crust is a required choice with a default. SP-1
   style would print only Pan. **Default now:** shown. **Recommendation:** hide the
   untouched default on tickets (Pan and other changes still print).
   **Answer (owner chat, 2026-11-09):** "no, regular crust is default unless they choose
   pan." Built: the Crust group no longer prints Regular on kitchen tickets, the KDS or
   the POS ticket (tapped or untouched); Pan prints. It is a per-group menu setting
   ("Print the default on tickets" in the admin Modifier groups editor), so wing style
   (Regular, sauced) and the sandwich side (Chips) still print as before.
2. **The total leaves out the pizza still being built.** While a pizza is on the builder
   it shows on the ticket with its price, but Subtotal/Total count it only after Done.
   **Default now:** counted after Done. **Recommendation:** keep, but say "+ pizza being
   built" under the total so nobody reads out a low total mid-pizza.
3. **Pan sizes show the add-on price** ("Large Pan +$3.10") beside full prices on the
   regular sizes ("Large $21.89"). **Recommendation:** show the full price on pan tiles too
   ("Large Pan $24.99"), so every tile answers "how much is it?" the same way.

## Q-42 — A "pause phone orders" switch for busy nights? (open; M7-T08)

Added 2026-11-09 overnight. The AI phone agent now asks the hub at the start of each call
whether the shop is taking phone orders. Today the answer follows the store hours only
(and those hours are still placeholders until Q-27 is answered).

- **Default now: hours only.** Inside the hours the agent takes orders; outside them it
  tells the caller when you open ("We open tomorrow at 11:00 AM").
- **The option:** a manager button on the POS, "Pause phone orders", for a slammed
  Friday or a short-staffed night. While paused, the agent would say you are not taking
  phone orders right now and suggest calling back or ordering at the counter.

**Recommendation:** add the switch before live AI use (it is small: one setting, one
button, the status answer). It is a scope decision, so it waits for your yes. Q-27
(real store hours) matters more: the agent will read the hours out loud.

## Q-41 — Should AI phone orders ever go to the kitchen without a staff tap? (open; M7-T03, M7-T05)

Added 2026-11-09 overnight while building the AI phone ordering routes. When the phone
agent places an order, the hub prices it. The question is whether it then waits for a
person before the kitchen sees it.

- **Default now: always wait.** Every AI order arrives as a priced order marked "AI
  order waiting". A staff member opens it, checks it and sends it to the kitchen, the
  same way as a counter order. Nothing the agent says can fire a ticket by itself.
- **The alternative, later:** orders the agent is confident about, with no unclear
  items, go straight to the kitchen; unclear ones still wait (BLUEPRINT M7-T05 calls
  these NEEDS_REVIEW).

**Recommendation:** keep "always wait" through supervised testing (M7-T10) and the
first weeks of live use, then decide with real call data. No answer is needed to keep
building; the default is the safe one.

## Q-40 — Approve counter cash tender and counter cash drawers (answered in part 2026-11-10; M6-T06, M6-T11)

**Answer in part (owner chat, 2026-11-10, Q-56):** the counter works as on SP-1: the cashier
presses **Cash** or **Credit** when the order is paid; cards are charged on the Echelon
terminal and the slip goes into the register. Built as M6-T06 on that description. From
Q-55: "No sale" opens the register and is used all day, so it is a logged press without a
manager PIN (a setting). **Still open, with safe defaults:** a starting float and a counted
close per drawer (item 2 below). Default now: no drawer sessions; the daily close (M6-T12)
shows the day's Cash and Credit totals and the cash expected in the register, and the count
accepts card slips with the cash. Say if you want a float and a blind count per shift.

**Built on that (M6-T11, 2026-11-10), each changeable; say if the shop does it differently:**
- **Cashiers open the register with "No sale" without a manager's PIN.** Every press is logged
  with the name and the time, and the daily close will show the count. Cooks and drivers need
  a cashier's or manager's PIN. If you would rather have a PIN for cashiers too, say so (one line to change).
- **The register also opens when a card payment is recorded at the counter** (Credit), so the
  slip can go in, as today. It does not open for a delivery marked Credit. Can be switched off
  (`DRAWER_OPENS_ON_CREDIT=off`).
- **Only the terminal at the register opens it.** A manager says at that terminal which
  printer the drawer is plugged into. The phone-order terminals show no "No sale".

The original question, kept for the record:


Added 2026-11-09 overnight. Card checkout (M6-T05) is finished in the Stripe TEST
sandbox. The next blueprint task, M6-T06 counter cash tender, is new payment code. Q-36
approved delivery cash only, and Q-38 approved the card sandbox only, so the H-PAY gate
needs your yes before I build it. Until then I am working on card follow-ups and the
PCI scope note.

**What I would build**
1. **Cash tender at the counter.** The cashier taps the cash received ($5, $10, $20,
   $50, $100, exact, or a typed amount). The hub works out the change due and books the
   cash payment in the shared money ledger, with no rounding. The order shows paid or
   partly paid.
2. **A counter cash drawer (the minimum part of M6-T11).** A manager opens the drawer
   with a starting float. Every counter cash payment belongs to that open drawer. Closing
   it uses a blind count and shows the expected amount, the counted amount and the
   difference, the same way driver settlement already works.
3. **Drawer kick.** The drawer opens only for a cash tender, or for a logged "No Sale"
   with a manager. The kick goes through the receipt printer's drawer port. Until the
   real printers are known (Q-08) it is tested with the fake printer only.

**Defaults I would use (all changeable settings)**
- Starting float: $100.
- A difference over $5 at close needs a manager's approval.
- Counter cash needs the hub on the shop network. The internet can be down; cash
  still works. Card payments stay hub- and internet-only (Q-09).

**What this does not include:** no live card keys, no real shop use, no spending and no
hardware purchase. Paid-outs, cash drops and the daily close stay in later tasks.

**Recommendation:** approve M6-T06 together with the minimal counter drawer above.
Synthetic data only; the usual independent review, tests and browser check apply.

## Q-39 — Who takes card payments, and tips at the counter (closed 2026-11-10 by Q-56)

**Closed (Q-56):** the POS takes no card payments in the shop; cards go on the Echelon
terminals. Anyone who may take a payment may record Cash or Credit (permission
`PAYMENT_RECORD`: cashier, manager, owner; drivers record their own deliveries). Tips on a
card are entered on the Echelon terminal; whether the POS should also record them for the
driver's settlement stays with Q-10.

The original question, kept for the record:


Added 2026-11-08 overnight while building counter card checkout. Two decisions:

1. **Who may run a card payment on the reader?** Default now: cashier, manager and
   owner (new permission `CARD_COLLECT`; cooks and drivers cannot). Change it any
   time in roles; say if drivers should also take cards at the door later (M5/M8).
2. **Tips on counter card payments.** Default now: none. Counter card payments
   (pickup, dine-in, catering) charge exactly the order's balance due and the hub
   refuses a tip on them, because Q-10 (on-reader tip prompt, pooling, who earns
   counter tips) is still open. Delivery card tips keep the existing driver-tip
   flow. When you answer Q-10, counter tips get their own allocation rule first.

Nothing here touches live payments: card checkout runs only against the Stripe TEST
sandbox approved in Q-38 until H-PAY go-live.

## Q-36 — Cash foundation review and shared-ledger prerequisite (approved)

2026-11-08 owner: "I approve both. Commit the cash settlement foundation and build
the shared money ledger before completing settlement. Carry on, keep PROGRESS
updated and commit as you go. Do not stop anymore, use your best recommendations."
This approves the prepared foundation, the shared-ledger prerequisite adjustment,
and continued implementation/commits of the cash-settlement workflow. Do not ask
for repeated H-PAY approvals for this authorized work. Keep independent reviews,
tests and synthetic live checks. Real shop operations, live card keys, spending,
destructive real-data actions and unrelated scope are not implied by this approval.

The failed-delivery workflow is complete (b559bdb). The approved concrete review is
the pure cash/tip settlement projection in packages/payments and the proposed
payment/ledger specs. See milestones/M5-T10a-review.md for files, validation and
limits. Financial code and its workspace dependency may now be committed.

Approved sequence: commit this narrow calculation foundation and build the common
cash/payment ledger before finishing driver settlement, reusing it for M6. M6
currently depends on T10 but introduces the ledger that T10 needs; this explicitly
resolves that prerequisite cycle without a duplicate delivery-only ledger.
H-SCOPE covers that sequence adjustment. No real cash, Stripe/live keys, hardware,
shop deployment or provider spending is included. Q-18 answers are not being re-asked.

Implemented through3769498: shared ledger, actual delivery cash collection,
manager bank/hand-in/card-tip payout, explained variance and immutable settlement.
Real-hub synthetic browser evidence and limits: milestones/M5-T10-verification.md.

## Q-37 — M6 provider contract and test fake review (approved)

2026-11-08 owner: "Approved continue" in response to the prepared test-only
foundation review. Commit the five reviewed files and their documented design;
continue the blueprint without asking again about this foundation. This approval
does not activate an account, reader, live keys or real payments.

Recommendation: approve committing the prepared provider interface and fake-only
contract tests. This creates no real charge/refund and connects no Stripe account,
reader, network adapter or application checkout. Concrete review packet:
milestones/M6-T02-review.md; five reviewed files may now be committed.

The cash work approved by Q-36 is completed and committed. BLUEPRINT §16.3 gates
merges to packages/payments; its M6 prerequisite note expressly limits Q-36 to the
cash-settlement sequence, excluding unrelated provider work. This is a new bounded
provider contract, not another approval for the completed cash workflow. T01's
remaining provider/refund foundation design is reviewed with this approval; actual account setup,
sandbox adapter, live keys and shop rollout are not included in this request.

## Q-38 — Isolated Stripe sandbox setup and integration (approved)

2026-11-08 owner additionally reaffirmed processor portability: "make sure that it
is easy to switch credit card processors if we decide to later on, if someone has
a better rate." This reinforces ADR-0003, not a request to activate another
processor now. Keep a provider-neutral port/ledger and original-provider routing
for historical payments, refunds and unresolved attempts; acceptance requirements
are recorded in PAYMENTS_SPEC.md. No further owner decision is needed for this
architecture requirement.

2026-11-08 owner selected "Approve a new isolated sandbox" for the explicit
request to create a Stripe test sandbox/simulated reader and implement/test
M6-T03–T05 there. Proceed with this sandbox-only scope and commits without
repeating approval. No real payment, physical purchase, live key or shop rollout.

Recommendation: authorize a dedicated Stripe development sandbox with one simulated
reader, then sandbox-only T03 adapter, T04 verified-inbox/polling and T05 checkout
integration/tests. No physical hardware or real charge/refund is involved. Reuse an
owner-controlled sandbox if available; otherwise use Stripe's documented anonymous
sandbox provisioning and record its ownership/claim path. Never request keys in chat.

Concrete plan, local inventory, dependency/permission boundaries and acceptance
checks: runbooks/stripe-sandbox-setup.md. At proposal time no Stripe CLI, SDK or
sandbox credentials were configured; current setup evidence is in that runbook
and PROGRESS. Q-37 foundation shipped d247dfd; that
approval explicitly did not create/connect an account. This is the new provider
configuration gate in BLUEPRINT §16.3, not a repeat foundation/cash approval. Live
keys, shop operations, spending, actual hardware and new pricing/tip policy remain
separate. PROGRESS and the sandbox runbook record actual setup and verification.

## Q-35 — Undelivered stops (answered; implemented)



Owner approved all three recommendations in chat on2026-11-08:
- Drivers may report failure with a reason; managers decide the outcome.
- Manager chooses retry or cancellation. Retry returns to dispatch after the
  manager confirms food readiness. Neither choice changes price or refunds money.
- Every failed stop needs manager disposition before the run can close; successful
  stops remain delivered and unresolved stops remain visible.

This explicitly approves the scope extension for audited OUT_FOR_DELIVERY→READY
retry and OUT_FOR_DELIVERY→CANCELLED exception paths. Refunds remain separate.
Blueprint §8.3 and DISPATCH.md record the approved requirement. M5-T08d now
implements atomic exception commands, scoped UI and resolved-stop return, with
tests and live verification (fe0a209/07618f3/b559bdb; M5-T08d-verification.md).

## Q-34 — Address lookup provider (answered 2026-11-12: Mapbox; see Q-68 for what is still the owner's)

**Owner decision, 2026-11-12:** "I have a Mapbox account, so add the delivery map and address
suggestion features. I want it to have an actual map on the screen as the employees use it.
I already added the mapbox token in .env". Built as wave 12; the terms, the endpoints and
what the hub may store are in [ADR-0016](decisions/ADR-0016-mapbox-address-lookup-and-map.md).
The text below is the question as it stood.

Which service may receive customer address fields, under what privacy/storage
terms, and with what spending limit? Engineering recommends shortlisting Mapbox
Permanent and Geocodio with an applicable data agreement. The [geocoding spec](specifications/GEOCODING.md)
records dated official sources, costs and unresolved terms. Permanent local storage
is required for the current offline design; a free temporary API is not equivalent.

Default: disabled, no account, no address transmission and no spending. T03a's
synthetic-tested adapter port and permanent cache can ship; real provider activation
waits for the owner's choice, appropriate terms and H-SPEND if paid. This does not
block order history or configurable local delivery logic. No message has been sent
to any vendor and no terms have been accepted on the owner's behalf.

## Q-33 — Kitchen timing (open; M4-T10/T11)

**Owner decision, 2026-11-07:** orders scheduled for a future day must print first
thing that morning when the computers/software start. Example: an order entered
Tuesday for Friday prints Friday morning. Preserve the requested date/time on the
ticket and do not duplicate it on restart. This supersedes the assumption that the
first paper ticket waits until preparation time.

**Owner answers, 2026-11-07:** one morning paper ticket; KDS opens at preparation
time without another automatic paper copy. The first successful staff sign-in on
the shop's local calendar day releases that day's tickets, including when the hub
has stayed on overnight. Later sign-ins and restarts must not duplicate them.
Changes/cancellations still need clearly marked correction tickets. Tickets taken
later that same day join the morning release immediately. No new owner approval
is needed for these choices.

How long before a scheduled pickup/delivery should its kitchen ticket fire, and what
normal preparation times and busy-kitchen allowance should the counter quote?
Engineering placeholder for **preparation/KDS activation**: 15 minutes before the
requested time, configurable on the hub. This is for development and must not be treated as the shop's confirmed
timing. Recommend the owner supplies normal pickup/delivery/dine-in times and how
those change during a rush; no prices or payment policy change with this setting.

M4-T11 development estimate defaults (not owner-confirmed): pickup/dine-in 15
minutes, delivery 30, catering 45, plus 2 minutes per distinct active kitchen
order, capped at 60 additional minutes. All six values are hub configuration.
Scheduled orders retain their requested time. These estimate settings are separate
from the KDS activation lead above; confirm both before shop rollout.

## Q-59 — Restore the sequential blueprint (answered 2026-11-10)

Owner: “finish your last task” and “All the items that were marked ‘later’ or postponed for
post live production, re instate them so that we have the sequential blueprint again.”

T12c finished/committed first (ff8dd7a). This supersedes timing deferrals in Q-53/Q-55,
Q-44's parked advance planning and the old BLUEPRINT §17/§18 post-live list. The restored
work is now scheduled with explicit task IDs, dependencies and acceptance criteria. Completed
features remain complete; per-staff tip reporting still has an explicit unfinished task.

Interpretation: restore postponements, not explicit removals. Echelon remains the processor,
Stripe reader operation stays off, inventory remains in ProfitPlus, M12/SaaS and unused gift
cards/paid-outs/misc charges remain excluded. Reinstated phone links/saved methods require
provider capability and flow confirmation (Q-57); pricing/loyalty rules, staff scheduling
details, live payments/shop use, destructive data and spending keep their human gates.
No fresh approval is needed merely to plan, test or document the reinstated scope.

## Tooling notes (engineering, not owner questions)

2026-11-07 owner decision (chat): approved the reviewed cassidys-grill,
cassidys-to-tickets and cassidys-ui-review adaptations, shared project discovery,
and documentation corrections for uncertain printer delivery and the existing
placeholder tax rounding. Approved removal of rejected upstream review bundles
and resumption after M4-T06. Existing project rules and human gates remain in force;
this is not approval of payment integration, real pricing policy or live hardware.

| ID | Note | Revisit when |
|---|---|---|
| T-04 | 2026-11-08: Windows computer-control tool cannot enforce URL policy for Firefox, and host-runtime Playwright imports fail. Owner reminded lead of Fable's Chromium/Playwright route. Added pinned playwright-core1.65.0 in tests/e2e and used installed Edge in a fresh, localhost-restricted test context. | Resolved for project verification: smoke:customers passes live two-tap lookup/create/edit/reload/retry/queued-state checks. Native computer-control limitation remains; use the committed project runner instead. |
| T-01 | TypeScript pinned to 6.x (ADR-0007). TypeScript 7 (native compiler) is npm `latest` but `typescript-eslint` supports `<6.1`. | typescript-eslint publishes TS 7 support |
| T-03 | Two hub processes on one database split realtime delivery: each runs the outbox pump, each claims some events, and only the one terminals are connected to can deliver. Seen in dev on 2026-11-07 (a stale `pnpm start` from the previous evening). Needs a single-instance guarantee for the pump (advisory lock per location) or fan-out through LISTEN/NOTIFY before the pilot; also a dev check that kills or refuses a second hub on the same DATABASE_URL. | M10 hardening (BLUEPRINT §4 principle 6); earlier if a second KDS/board shows stale orders |
| T-02 | No PostgreSQL on the dev machine: M1-T04 integration tests, M1-T09, T10, T14 wait on Docker Desktop or a native Postgres 17 install (owner choice). | Resolved 2026-11-07: Docker Desktop + infra/local compose |

## Q-60 — No restricted tasks or milestones; build the full POS (answered 2026-11-10)

Owner: "Finish the rest of the POS ... There is no more restricted tasks or milestones I want
the full POS built." He also asked whether the blueprint is still needed.

- **Blueprint: kept** (review note at its top). Its task list, principles and section numbers
  are still used; its architecture chapters defer to the code and the specs.
- **Order:** BLUEPRINT §17's table is a recommended order, no longer a fence. Any open task may
  be built when it is the most useful unblocked work.
- **Outside dependencies** (Q-57 Echelon documents, Q-58 hosting, Q-08 printers, Q-12 phone
  box, Q-11 SelbySoft export, real prices): each task is built up to that boundary against a
  simulator or fixture and marked "built, waits for Q-xx".
- **Unchanged, because only the owner can do them:** live payment keys and real money,
  installing on the shop hub, spending, importing or deleting real customer data.
- **Reading used for the owner's earlier removals** (gift cards, paid-outs, misc charges,
  inventory staying in ProfitPlus, multi-location M12, training videos): still removed, since
  he took each out by name. Say the word and any of them comes back.

## Q-61 — Which coupon codes may customers use online? (open; default in effect)

Customers can type a coupon code when they order on the website, and the same pricing
engine checks it. A coupon that names no channel works everywhere, online too. So a code you
only meant for staff or for the phone would also work online unless you say otherwise.

- **Default now:** every active coupon without a channel works online, as it does at the
  counter. The website never shows the list of codes.
- **Recommendation:** when the real coupons are entered, mark each one for the channels it is
  for (the menu admin has the field). If you would rather have no coupons online at all,
  say so: it is one switch.
- **Also worth knowing:** someone could try to guess codes on the website. Guesses are limited
  to 60 a minute per address; say if codes should be longer or online coupons off.

## Q-62 — Catering and table-side ordering (answered 2026-11-10)

Owner: "we don't need table side ordering or catering. We don't need a catering function and
we don't have table service." M3-T17 and M3-T19 are removed and stay removed until the owner
names them. Basic future orders (order ahead) are not affected.

## Q-63 — Questions from the parallel work (open; none blocks building)

- **Card settlement (M6-T13):** one real Echelon batch report and one deposit line with card
  data removed; are fees taken daily or monthly; how does a same-day void show on the batch?
  Default now: totals are typed in or imported in our own test format; fees are never assumed.
- **Call transcripts (M7-T11):** will callers be told that calls are kept? Until the owner says
  so and switches it on, nothing is kept. Should a customer's data export list transcripts?
- **Schedule (M9-T09a, with Q-44):** default now: a change to a published shift shows to staff
  at once; a new shift waits for the next publish; the week runs Sunday to Saturday.
- **Route suggestions (M5-T13):** default now: a late order always goes alone; two stops are
  "the same direction" when they are at most a quarter turn apart seen from the shop.
- **Card terminals in an outage:** do the Echelon terminals use the shop's internet or their
  own line? Default now: the runbook says to follow the terminal's instructions or take cash.
- **Loyalty (M8-T10):** how many points per dollar, and what points buy. Default now: off.

## Q-64 — Who may mark an item sold out with one tap on the POS? (answered 2026-11-11)

**Owner: owners and managers only.** The one-tap "Sold out" button (wave 5, cards w17 and
w18) needs the right to publish the menu (`MENU_PUBLISH`), which managers and owners hold by
default. A cashier who notices the last tray is gone tells a manager, or the manager uses the
button from any terminal after signing in. Every tap is on the audit log with who and when,
and one tap brings the item back.

## Q-65 — A provider for order texts (answered 2026-11-11: Twilio; not connected yet)

**Owner: "Twilio or whatever is best".** The lead's choice is **Twilio**: it accepts an
idempotency key per message, answers with error codes the sender already understands
(retry or give up), has a test mode that sends nothing, and is the provider the US carrier
registration tools are built around. Order texts stay **off** until all of this is done:

What only the owner can do (the lead does not create accounts, enter keys or spend):
1. Create the Twilio account in the shop's name and add a payment method (H-SPEND: a local
   number is about a dollar a month, each text under a cent; plus the one-time and monthly
   carrier registration fees below).
2. Register the shop for US business texting (A2P 10DLC: brand and campaign, use case
   "order notifications to customers who asked"). Carriers block unregistered senders. This
   takes days to a few weeks; start it first.
3. Buy one local number, and put the account id, an API key (not the account's main token)
   and the number in the hub's own secrets file. Never in the repository or a chat.

What the lead builds next (Opus tier: personal data), all before anything is sent:
- a Twilio provider behind the existing `MessageProvider` (number and text out, a short code
  back, nothing logged), tested against Twilio's test credentials;
- `messageProviderFor` changed on purpose so a production hub may have this one provider,
  and only when all three secrets are present;
- STOP and HELP: Twilio answers them itself; the hub must also stop queueing for a number
  that said STOP (Twilio then refuses it with a code the sender treats as final);
- `docs/security/PRIVACY.md`: Twilio named as a company that receives customers' numbers,
  with its retention;
- the switch on the Settings tab (`customerMessages.enabled`), owner only.

## Q-66 — The self-ordering kiosk (answered 2026-11-11: postponed)

**Owner: "we don't need the self ordering kiosk, at least not for now, skip that."** M3-T18
is postponed: no decision record, no build, not part of go-live. It is not removed for good
(unlike gift cards or catering): if the owner asks for it later it starts with its decision
record (a new kind of device and order channel that customers, not staff, hold).

## Q-67 — The owner's first home test (2026-11-11): six changes asked for; defaults in effect

The owner ran the POS at home on two computers with the POSBANK A11 printer and an order
printed. His words, shortened only where marked:

1. **Start screen and order of steps.** "this starting screen isn't optimal layout and there
   isn't a logical sequence of steps. For example with selby soft there were 6 options for
   the manager/owner: order taking, master files for adjusting the system, settings, and
   reports. Here there is no logical sequence, and the options for 'dine in, carry out,
   delivery' should come at the end when the order is complete. If it is delivery, it should
   require an address. If it is dine-in/carryout, it should require a phone number/customer
   file only."
2. **Ticket on the screen.** "when you select a specialty it should list the ingredients of
   that specialty on the left on the ticket. Then when ingredients get added/subtracted from
   that specialty, it should say '-mushroom' or '+Bacon $3.15'. When it is half and half, it
   should list both recipes and the adjustments."
3. **Salad dressing.** "it should also ask what kind of dressing if a salad is selected."
4. **Recipes.** He supplied `Master Operations - Recipe Database.csv` (ounces of each
   ingredient per pizza and size). "We want the quantities for each ingredient to print out
   on the tag as well."
5. **Customer file.** "I got stuck here it wouldn't let me add a customer file." (His screen
   shows the street typed into the Label box and Street left empty.)
6. **Addresses.** "we want it to drop suggested addresses tied to google maps api or
   something, and also have a radius so that nobody can take a delivery order for someone
   outside of that radius."

**Built as wave 11 with these defaults (each a setting or data, changeable):**

- The POS opens on a main menu. Everyone sees order taking and open orders; owners and
  managers also see master files (the menu editor), settings and reports, which open the
  back office. He named four of SP-1's six options; the others are filled from what the POS
  already has (orders, kitchen and drivers, print manager).
- The order type is asked when the order is finished (at Send), not first. Delivery needs a
  customer with an address; pickup and dine-in need a customer with a phone number. This
  is enforced on the hub as well as on the screen.
- Only the ounces come in from the recipe file. Its cost columns are not imported: food
  cost stays in ProfitPlus (Q-13).
- A half pizza prints half of the whole-pizza ounces for that half's toppings. "Extra" prints
  1.5 times and "Light" half of the build-your-own amount. **To confirm.**
- Recipe names that do not match a menu name exactly are matched by a list in the loader and
  every unmatched row is reported, never guessed.
- The delivery radius is off until the shop's address and a radius in miles are entered in
  Settings. A wrong built-in radius would turn away real customers.

**Only the owner can decide or do:**

- **The address lookup service.** Google Maps needs a Google Cloud account, a card on file
  and a key, and is paid per lookup past a free allowance (H-SPEND, an account). The hub is
  built to ask a lookup service through one seam with the key kept on the hub; until a key
  is entered, addresses are typed by hand and the radius cannot be checked. This also
  answers Q-34 once chosen.
- **The radius in miles and the shop's address** (also part of Q-06).
- **What happens when the lookup is down** (no internet): the default is that a manager may
  approve a delivery whose distance could not be checked, so a lost connection never stops
  the shop taking orders.
- **Extra and light amounts**, above.

## Q-68 — Mapbox: what only the owner can switch on or decide (open; nothing here blocks ordering)

Mapbox is the address and map service (Q-34, ADR-0016). With only the token the owner put in
`.env`, the hub gives address suggestions while staff type and the POS shows a map; both are
inside Mapbox's free monthly amounts (100,000 suggestion requests, 50,000 map starts). The
steps are in [the delivery map runbook](runbooks/delivery-map-setup.md).

1. **Stored address positions: answered 2026-11-12, on.** The owner approved the charge
   ("Yes, turn on"); `MAPBOX_STORED_LOOKUPS=on` is in the dev hub's `.env` and one permanent
   lookup of a public landmark was accepted by his Mapbox account. The shop hub's own `.env`
   needs the same line at install. The question as it stood: (costs money; default: off) Mapbox allows a position to be
   kept only when it was asked for as a "permanent" lookup, which costs $5.00 per 1,000
   addresses with no free amount and needs a payment card on the Mapbox account. The POS
   keeps a position with each delivery order: that is what puts open deliveries on the
   dispatch map, lets the delivery radius be checked, and feeds the suggested driver runs.
   **Until this is on, those three do not use Mapbox** and the dispatch map shows the shop
   and the delivery area with the orders listed beside it. To switch it on: add a card in the
   Mapbox account, then add the line `MAPBOX_STORED_LOOKUPS=on` to the hub's `.env` and
   restart the hub. Each address is paid for once and then remembered for a year; a few
   hundred new addresses a month is one to two dollars. Engineering recommends switching it
   on; it is left off only because spending is the owner's decision (H-SPEND).
2. **How exact an address must be for the radius check (default: exact building only).**
   Mapbox says how sure it is of each position. Today a delivery is checked against the
   radius only when Mapbox places the building itself; a position estimated along the street
   is refused ("the address could not be placed exactly") and staff fall back to the ZIP
   rule or a manager's approval. Many US house numbers are only estimated along the street,
   typically within a few houses. Accepting those would check more addresses automatically
   and could misjudge a house right at the edge of the circle. Say if street-level positions
   should count.
3. **Limit the token to the shop (default: not limited; the owner's Mapbox account).** A
   public Mapbox token can be read by anyone who can open the POS screen. In the Mapbox
   account the token can be limited to the web addresses the POS is opened from; do this
   once the shop's hub address is fixed. Note that a token limited to web addresses cannot be
   used by the hub itself for suggestions: at that point create a second token, keep the
   unlimited one as `MAPBOX_TOKEN` on the hub and put the limited one in
   `MAPBOX_PUBLIC_TOKEN`.
4. **A spending cap.** Mapbox has no hard cap for an account with a card; the hub's own limit
   (60 suggestion requests a minute per terminal) keeps normal use far inside the free
   amount. Check the Mapbox usage page after the first month.
5. **Customer addresses now go to a company outside the shop** (street addresses only: never
   a name, phone or order). Whether the shop's privacy notice should say so is part of Q-52.

## Q-69 — The delivery area: 2 miles for now, the real shape later (owner, 2026-11-12; the drawing tool is built, the lines are the owner's to draw)

**Built 2026-11-12 (wave 13, ADR-0017):** back office → Editor → **Delivery** now has a map
to draw the real area on: shapes with their own fee and minimum, "we do not deliver here"
shapes cut out of them, and a button that turns the 2-mile circle into a shape to start
from. Steps: [manager guide](runbooks/manager-guide.md), "Drawing the delivery area".
Nothing in the dev menu was changed: the 2-mile circle is still what is in use until the
owner draws and publishes. What is still his to decide is Q-70.

**Owner, 2026-11-12:** "for now make the delivery radius 2 miles, but we will have to
customize it later it isn't an actual perfect circle there are staggered lines and areas we
do and don't go to".

**Built now (dev hub; data, changeable in the back office, Menu, Delivery):** one circle of
2 miles around the shop. The centre is the shop's listed address, 1400 Freedom Blvd,
Watsonville, CA 95076 (taken from public listings and **confirmed by the owner on 2026-11-12**:
"Yes, that's right"; this also answers the address part of Q-01), placed by Mapbox at 36.925226, -121.763197. The fee ($3.00) and order minimum
($15.00) are still the Q-06 placeholders. The circle measures straight-line distance, not
driving distance.

**For later, needs the owner:** the real area. The hub can already check an address against
a drawn shape (a polygon zone, DELIVERY_ZONES.md) and against several zones with their own
fees; what does not exist yet is a way to draw one. Proposed: in the back office, draw the
delivery area on the map (tap the corners; several shapes; streets or pockets the shop does
not go to cut out), with the fee per shape. The owner would then trace the real lines once.
Questions for then: is there more than one fee by distance; which pockets are left out; and
whether an address just outside may be taken with a manager's approval.

## Q-70 — The drawn delivery area: what only the owner can decide (open; defaults are built)

The tool is built (Q-69, [ADR-0017](decisions/ADR-0017-drawn-delivery-area.md)). These are
the choices in it that are the owner's; each has a default that works today.

1. **The real lines.** Draw them once in the back office (Editor → Delivery) and publish.
   Until then the 2-mile circle stays. Default: the circle.
2. **Is there more than one fee by distance?** Each delivery shape has its own fee and order
   minimum; a new shape starts with today's $3.00 and $15.00 (the Q-06 placeholders).
   Default: one fee.
3. **Where two delivery shapes overlap, which fee applies?** Default built: the shape that is
   higher in the list (the owner orders the list with Move up and Move down). A near area
   drawn inside a far one works by putting the near one on top. This applies between drawn
   shapes only: while the circle (or a ZIP area) is still in use beside a shape, an address
   inside both is refused, as before. Say if another rule is wanted (for example always the
   lower fee).
4. **The edge of a "we do not deliver here" shape.** Default built: an address exactly on the
   edge is not delivered to (the edge of a delivery shape is delivered to).
5. **An address just outside, or inside a no-delivery shape: may a manager approve it?**
   Default: no, it is refused like any address outside the area (the Q-67 proposal for
   unchecked distances is not built either).
6. **Should the POS say which pocket an address fell in?** Default: it says "outside the
   delivery area" for both. The POS and dispatch maps also do not draw the pockets yet.
7. **Website orders do not check the address against the area.** As before this work, the
   website prices delivery by the area the customer picks by name (asked only when there is
   more than one delivery shape), and neither the circle, the drawn shapes nor the
   no-delivery shapes are checked there; staff see the address when they accept the order.
   Default: unchanged. Say if the website should refuse addresses outside the area (it
   would need the address lookup, which costs per new address, Q-68).

## Q-71 — Reports, recipes and the back-office look: defaults built on 2026-11-13 (open; none blocks use)

Built from the owner's three requests of 2026-11-13 (recipe amounts editor, better business
reporting, a back office that looks like an expensive product). Each default below is in
effect; say which to change.

1. **Ingredient reports are counts, not ounces or cost.** "Toppings" counts how many pizzas'
   worth of each topping was sold (in a recipe, added, extra, light, removed). Ounces used and
   food cost are not shown because inventory and food cost were taken out of scope. The
   recipe ounces now exist per pizza and size, so "ounces used" could be added on request.
2. **A topping on the whole of a half-and-half counts once** (one pizza of pepperoni, not one
   and a half), in the Business summary and in Top toppings.
3. **Parts of the day:** before lunch (from the 4 AM day start), lunch 11 to 2, afternoon 2
   to 5, dinner 5 to 9, late 9 to close. The hours are a setting on the hub; there is no
   screen to change them yet.
4. **"On time" for a delivery** means delivered at or before the promised minute, with no
   grace period; minutes late are rounded up. The kitchen and delivery times section still
   also counts deliveries over 45 minutes door to door: two different measures, labelled
   apart.
5. **Distance bands** are straight-line miles from the shop: under 1, 1 to under 2, 2 to
   under 3, 3 or more.
6. **Tips per driver are not in the delivery report** (an earlier decision in REPORTS.md).
7. **Recipe amounts go live when saved**, without publishing the menu, and loading the recipe
   file again overwrites what was changed on the screen.
8. **The look:** the Net sales figure no longer has a maroon fill (colour is kept for what is
   chosen and the main action); the typeface is Public Sans, bundled with the software.
   Both are small to change back.

## Q-72 — The order-screen fixes: defaults built on 2026-11-13 (open; none blocks use)

1. **Toppings not on the poster that stay on pizzas:** chicken, seasoning, strawberries and
   cream cheese. Specialties include them, so a cashier must be able to take them off, which
   also means they can be added to any pizza at the topping price. Say if they should be
   specialty-only. Beef, green onion, spinach and black beans are gone everywhere.
2. **Sandwich add-ons "like meat":** answered in part (owner, 2026-11-14): pastrami, salami,
   ham, turkey, and a pepperoni button. Built as add-ons on the five meat sandwiches, printed
   `ADD PASTRAMI` and so on. **Still open: the price.** None was named, so they are free like
   the other sandwich extras until one is set (back office: Menu, Toppings & modifiers).
3. **Pesto on the Pizza Sandwich:** the poster lists Pesto Sauce among the toppings; on the
   sandwich it is left out (it is a sauce on pizzas). Say if a pizza sandwich can have it.
4. **On hold** is offered for every order type, not only pickup. A delivery has no Cash
   button at the counter (the driver collects), only Credit and On hold.
5. **Soda brands:** answered (owner, 2026-11-14): Barq's root beer and Fanta orange; both show
   their logos beside Coke, Diet Coke and Sprite. The flavour names on the buttons still read
   "Root Beer" and "Orange". The 16 oz bottle tile shows a Coca-Cola bottle.
6. **Pictures still drawn:** Strawberry Pizza and Pesto Chicken (no photo on the site). Cream
   cheese and creamy sauce use stand-in photos (goat cheese, béchamel). A photo of each, saved
   in `docs/`, is all that is needed to replace them.
7. **A new terminal has to be paired** before `localhost:4000/pos` opens on it; the dev hub now
   serves the built apps because `APPS_ROOT` was added to `.env`.
8. **A split pizza's whole-pizza toppings** (owner, 2026-11-14) are listed under each half.
   Answered (owner, 2026-11-14): "For halves, the price should read +$1.55 on the left and
   right." The hub still charges such a topping once ($3.10 on a Large); the ticket shows each
   half its share of that amount (thirds and quarters the same way, any odd cent on the first
   part), so the rows add up to what was charged.
9. **What a sandwich comes with** (lettuce, tomato, mayo, mustard) is on the five meat
   sandwiches, not the Pizza Sandwich. Taking one off is free and prints `NO MAYO`. Say if a
   sandwich comes with anything else, or if any sandwich differs.

## Q-73 — The owner's answers of 2026-11-14 to Q-05 … Q-26 (his words; what was built is in PROGRESS)

Owner chat, 2026-11-14, as he wrote them:

- **Q-05 Coupons:** "coupons do not get stacked, so if they have a $3 off XL, it only applies
  once per pizza. There should be a button for coupons/% discounts (we have 10% discount, 15%
  school and business discount, and 20% employee only discount) then there should be a button
  for lunch specials."
- **Q-07 Permissions:** ">10% needs manager, voids after send, opening tickets after send to
  edit, no sales need manager."
- **Q-08 Hardware:** "6 terminals, the latest star thermal printers probably USB to make it
  simpler we will have 3 kitchen printers 1 pizza make line, 1 delivery drivers, and 1 for
  appetizers. 2 receipt printers for carryout and dine in up front. the delivery drivers
  receipts should have all the items ordered, the customer info/address, total amount,
  cash/credit, and notes. for now no KDS screens."
- **Q-09 Internet down:** "cash only."
- **Q-10 Tips:** "no tip prompt. delivery tip on reader at door or at checkout online."
- **Q-14 Hours:** "on weekdays we stop taking orders for delivery at 9pm, and all orders at
  9:50 pm. Weekends at 10 pm and 10:50 pm."
- **Q-15 Order numbers:** "yes daily."
- **Q-16 Kitchen:** "already answered" (the three kitchen printers of Q-08).
- **Q-17 Fees:** "only for delivery $7 fee." (This also answers the fee part of Q-06.)
- **Q-18 Drivers:** "we own the trucks and pay the gas/insurance they just get paid hourly."
- **Q-19 Cloud:** "not sure just do what's best."
- **Q-21 Accounting:** "currently no system we just do it by hand and give to the accountant
  but I am sure she uses microsoft excel and quickbooks."
- **Q-22 Online ordering:** "no online ordering, want it to be linked to cassidyspizza.com."
- **Q-24 Gift cards:** "we do have gift cards but have discontinued them until further notice
  to clear all balances preparing for the transition." (Still not built.)
- **Q-25 Labor:** "we have about 30 employees."
- **Q-26 Menu:** "we don't do slices remove that from the menu if it is still there, same for
  fried mushrooms, fries, bottled water, coffee, milk. ranch is $0.75, chips $1, jalapeno
  $0.75, same for bbq and anchovies."

## Q-74 — After the answers of 2026-11-14: what was built on them and what is still yours (open; none blocks use)

Built from Q-73, each changeable:

1. **Discounts (Q-05):** one discount per order; "$3 off an XL" comes off one XL pizza, once,
   however many are on the ticket. The Discounts button shows 10%, 15% business, 15% school,
   20% employee and the three $ off coupons. 15% and 20% ask for a manager's PIN (Q-07).
   **Yours:** two customers each with a "$3 off XL" coupon on one order get $3 off in all
   today; say if each pizza should be able to take its own coupon. Staff cannot put the
   percent discounts on a website or phone-assistant order; say if they should.
2. **Lunch specials (Q-05, Q-32): built 2026-11-14 from your trifold flyer.** Monday to
   Friday, 11am until 4pm, at the counter and for staff phone orders: Personal one-topping
   pizza and soda $8.99; Sandwich and soda $11.49 (pastrami +$1.00); Personal pizza, single
   serving salad and soda $13.99; Sandwich, single serving salad and soda $14.59. A special
   counts when its order was started inside those hours the same day (rung up at 3:58, sent
   at 4:01 is fine); an order for a later time is judged at that time. **Yours:**
   (a) "one soda" is the 16 oz bottle or a fountain soda, not the 2 liter: right?
   (b) answered (owner, 2026-11-14): "the lunch special salads served with the pizza and
   sandwiches is the small one." It reads "Small salad" on the ticket, the kitchen ticket
   and the receipt. The menu still sells only one Salad ($9.79), so the special's saving
   row is worked out against that price; the customer pays the flyer price either way.
   **Yours:** is a small salad sold by itself, and at what price? Then it becomes its own
   menu item and the special uses it.
   (c) any of the six sandwiches, the Pizza Sandwich included: right?
   (d) the pizza is a build-your-own Personal with one topping; a second topping, pan crust
   or extra cheese is charged on top. Half toppings are allowed on it. Right?
   (e) a coupon or % discount on an order with a special comes off the other items only.
   Should a special and a discount be allowed on the same order at all?
   (f) not offered on the website or by the phone assistant yet. Should they be?
3. **Manager (Q-07):** No sale, voiding a sent item, and adding or changing an item once the
   kitchen has the order each need a manager's PIN (a manager signed in needs none). One PIN
   approves one change. A manual dollar discount over $5 still asks too.
4. **Printers (Q-08, Q-16):** pizzas print on the make line; appetizers, salads, sandwiches
   and sides on the appetizers printer; drinks on no kitchen printer; every delivery prints
   a driver's receipt. **Yours:** should sandwiches print on the make line instead? Do
   drivers take cards at the door or only cash? **Hardware:** the system drives Star printers
   over the network (Ethernet). A receipt printer with a cash drawer must be a network
   printer; USB works only for a kitchen printer plugged into the hub PC. Exact Star models
   are still needed before anything is bought (H-SPEND).
5. **Last-order times (Q-14):** Sunday to Thursday delivery stops at 9:00 pm and all orders
   at 9:50 pm; Friday and Saturday 10:00 pm and 10:50 pm. Online and the phone assistant
   refuse after that; the counter only shows a warning. **Yours:** are "weekends" Friday and
   Saturday, or Saturday and Sunday? What time do you open each day (Q-27)? Until then the
   website offers pickup times from 4:00 am. Does the business day still end at 4:00 am?
6. **Delivery fee (Q-17, Q-06):** $7.00, not taxed; the minimum order is still the $15.00
   placeholder. **Yours:** the real minimum, and whether the fee is taxed (ask the accountant).
7. **Sides (Q-26):** Ranch $0.75, Chips $1.00, Jalapeños $0.75, BBQ Sauce $0.75, Anchovies
   $0.75. Pizza sauce as a side is not on the menu (no price given).
8. **Unchanged, as you answered:** cash only when the internet is down (Q-09); no tip prompt
   at the counter (Q-10); order numbers restart each day (Q-15); drivers as built (Q-18);
   gift cards not built (Q-24).
9. **Cloud (Q-19): "just do what's best."** Not chosen yet: it needs a short comparison and
   a monthly cost for you to approve (ADR-0008, H-SPEND) before online ordering can go live
   on cassidyspizza.com (Q-22).
10. **Accounting (Q-21):** the daily journal export stays in QuickBooks Online's import
    layout; a plain Excel sheet of the same day can be added if the accountant prefers it.

## Q-75 — Automatic delivery assignment: defaults built on 2026-11-14 (open; none blocks use)

Owner, 2026-11-14: "do research on how the best systems batch and organize deliveries, then
apply it to our current system so that drivers simply get assigned deliveries and it shows up
on their phone. Include a way to manually change it." And: "I would say 3 deliveries at a time
max, but do whatever the research says and whatever you think best."

Built (docs/specifications/AUTO_DISPATCH.md). The numbers are our own defaults: no chain or
vendor publishes theirs. Each can be changed in Back office → Settings.

1. **Three stops at most** (your number; also what the published caps are). Orders ride
   together only when they lie the same way and are within 2 km of each other.
2. **Who gets the next run:** the driver back at the shop longest. **Yours:** is that how you
   want it, or should a manager's pick always come first?
3. **Drivers start their own run** from the phone. Until now only a manager sent a run out.
   **Answered 2026-11-14: "drivers can start their own runs".** Built that way.
4. **An order nobody marked Ready** is treated as up 15 minutes after it went to the kitchen,
   and starting the run marks it ready once the driver confirms the food is in the bag. This
   is so nobody has to press Ready for a driver to be assigned. **Yours:** how long does the
   kitchen really take on a normal night and on a Friday (Q-33)?
5. **Ready food waits at most 6 minutes** for an order going the same way that is still in
   the oven. **Yours:** too long, too short?
6. **Timing is judged in a straight line at 30 km/h (about 19 mph) with 3 minutes at each
   door.** It does not know about one-way streets, the river or the freeway. The manual
   changes on the Dispatch board are for that.
7. **Phones:** the driver page works on the shop's Wi-Fi only (the hub is never on the
   internet, ADR-0015), so a run shows up while the driver is in the shop. The page locks
   after 2 minutes without a touch and asks for the PIN again. **Answered 2026-11-14: "keep
   phones signed in 15 minutes".** Built: a driver signed in on a paired driver phone stays
   signed in through 15 minutes without a touch (`SESSION_IDLE_SECONDS_DRIVER_PHONE`). A
   manager, cashier or the owner signing in on a driver phone, and a driver on a shop
   terminal, keep 2 minutes: the longer time never carries manager rights, and shared
   terminals stay short. The 12-hour cap on any sign-in is unchanged.
8. **Batching needs map positions.** With stored positions off (Q-68) every order goes alone
   and drivers are still assigned in turn.
9. **For your attorney or accountant, not built either way:** nothing tracks a driver's
   location. If drivers use their own phones for work, California may require reimbursing
   part of the phone cost (Labor Code 2802).

## Q-76 — The quality review of 2026-11-15: defaults built (open; none blocks use)

The whole review and what is left is in `docs/audits/QUALITY_REVIEW_2026-11-15.md`. These are
the places where a default was chosen for you. Each can be changed with a setting.

1. **The kitchen screen stays signed in for a cook.** It used to lock itself to the PIN pad
   after 2 minutes without a touch and hide the next ticket. Now a **cook** signed in on a
   paired kitchen screen stays signed in for 12 hours (`SESSION_IDLE_SECONDS_KITCHEN_SCREEN`).
   A manager, cashier or owner who signs in on the kitchen screen still gets 2 minutes, so a
   screen left on the wall never carries manager rights. **Yours:** is 12 hours right, and
   will the kitchen have a cook's PIN to sign the screen in with each morning?
2. **Backups are kept longer.** Every 5-minute backup for 48 hours, then one an hour for
   7 days, then one a day for 30 days (it was 24 hours in all). With today's small database
   this is a few megabytes. If the database grows to 200 MB the 48-hour window alone would
   need about 115 GB; the disk alert warns long before that, and `--keep-all-hours 12` cuts
   it to about 30 GB. **Yours:** keep 48 hours, or less?
3. **A price check before publishing the menu.** A price over $200, or more than 5 times or
   less than a fifth of what it was, is listed under "Check these prices before you publish"
   and needs a tick. Nothing is blocked. **Yours:** is $200 the right line?
4. **A second website order from the same phone number is refused** while the first is still
   waiting for the shop ("You already have an order waiting. Call the shop to change it.").
   That tells anyone who types a number that it has an order waiting. **Yours:** fine, or
   should it say something vaguer?
5. **A website order the shop never answered** (the hub was off for 12 hours) is closed and
   the customer's page says the shop has not confirmed it and to call. Its details are
   forgotten 24 hours later, as for any closed order.
6. **Away from the shop, the driver's phone keeps the run on screen** for at most 4 hours
   and does not lock itself while it cannot reach the hub (it could not be unlocked there).
   A phone found unlocked shows that one run's open stops, nothing else. **Yours:** is
   4 hours right for your longest run?
7. **The back office warns 30 seconds before it signs out** and keeps what was typed behind
   a PIN prompt. The 2 minutes themselves were not changed. **Yours:** should the back
   office, on the office PC, stay signed in longer than 2 minutes?

## Q-77 — Deleting finished background jobs (built on 2026-11-15, switched off)

The hub keeps a record of every background job it has finished: screen updates, timed kitchen
sends, morning paper releases, texts. They pile up for good; nothing deletes them, and over
the years the table gets slow to read.

**Built, and off until you say so:** the daily cleanup can delete finished jobs once they are
older than a set number of days (`OUTBOX_RETENTION_DAYS`; we suggest 30). It never touches a
job that failed for good (staff deal with those), a job still waiting, or the timed send of an
order that is not finished yet. Nothing about orders, payments or reports changes.

**Yours:** switch it on at 30 days, another number, or leave it off?

## Q-78 — Where a free item prints in the kitchen (changed on 2026-11-19; say if you want it back)

A free item that comes with an order (the ranch with wings, for example) used to print on
every kitchen station's ticket. With two stations, two people could each pack it.

**Changed:** a free item now prints only at the station that makes that item, when that
station has food on the order. If it does not, the free item prints on every ticket, as
before, so it is never missed.

**Yours:** keep this, or put free items back on every ticket?

## Q-79 — The order number of an order taken ahead

An order for Saturday at 6 PM taken on Thursday gets Thursday's next order number (say #57)
and counts in Thursday's sales. Numbers start again at 1 each day, so on Saturday the counter
also hands out #57: two tickets "#57" can be on Saturday's make line and shelf, and the money
taken on Saturday is reported against a sale dated Thursday.

Nothing was changed. **Yours:** (a) leave it; (b) give an order taken ahead its number and
its sales day on the day it is made; or (c) keep the number and print it with a mark on the
ticket and the screens (for example "A57" for "ahead").

## Q-80 — Marking a topping or a size sold out in one tap

An item can be marked sold out in one tap, and that reaches the terminals, the website and
the phone agent. A topping cannot: it needs the menu editor and a publish, and a publish also
sends out every other change waiting in the draft. A size ("no more Large dough") cannot be
marked at all.

Not built. **Yours:** build one-tap sold out for toppings, for sizes, or both?

## Q-81 — Giving money back on a delivery the driver was paid for in cash

Cash a driver collected is recorded on the driver's shift. Once it is, the POS will not undo
it or refund it: not when the delivery is cancelled after the money was taken, and not for a
partial refund after a complaint. Staff hand the money back and the books do not show it, so
the drawer is short by that amount on the daily close.

This is refund logic, which is not changed without your say (the payments gate). **Yours:**
may refunds and undo be allowed on driver cash once the driver's shift is settled, taken from
the register drawer like any other cash refund?

## Q-82 — Rules for a driver leaving on a run

Three things the POS does not check today when a driver leaves:
1. That the driver was given a cash bank (they can leave without one being recorded).
2. That the driver is clocked in (a manager can send out someone who never punched in).
3. Before leaving, the driver's phone shows each planned stop with the customer's phone,
   address and delivery notes (gate codes). The plan changes every 15 seconds, so a driver
   can see details for a stop that is then given to someone else.

Changed on 2026-11-19: a driver who is out on a run can no longer clock out until the run is
back. **Yours:** should leaving be refused without a bank, and without being clocked in? And
should a planned stop show only the street and the number of items until the driver leaves?

## Q-83 — A delivery marked "Out for delivery" by hand, and who may finish an order

**Found on 2026-11-19, not changed.** A delivery can be marked "Out for delivery" and then
"Delivered" by hand from the Orders board, by anyone signed in, without a driver's run. That
is kept on purpose for a day with no driver shifts. But if the order is **not paid**, there
is then no way to record its cash: the driver's phone has no stop for it, the counter refuses
cash on a delivery ("the driver collects"), and it can no longer be cancelled. The order
never reaches "Completed", it stays on the list of unfinished orders at the day close, and
the cash is in nobody's count. The only way out today is to record it as Credit, which is
wrong.

**Yours, pick one:**
1. An unpaid delivery cannot be marked out by hand: it goes on a driver's run, or it is paid
   first. (Safest for the books; a day with no driver shifts then needs payment at the
   counter or a driver shift.)
2. The counter may take cash for a delivery that is not on any run.
3. Leave it, and staff are told not to do it.

Also: "Picked up", "Served" and "Completed" need only a sign-in, so a cook or a driver can
finish a paid order from the board. **Yours:** should those steps need the right to edit
orders?

## Q-84 — Cancelled orders that still hold money, at the day close

**Changed on 2026-11-19.** Cancelling an order does not undo a payment recorded on it. The
terminal now opens the payment record after cancelling a paid order so the money returned is
recorded, but staff can close it. The day-close review now lists "Cancelled orders that still
hold money" with each amount, for the day and the week before.

It does **not** stop the close, for two reasons: cash a driver collected cannot be undone in
the POS yet (Q-81), and a shop may keep a payment on purpose (a deposit).

**Yours:** should the day be impossible to close until each one is either undone or marked
"the shop kept this money" by a manager? (That needs a small new step at the close.)

## Q-85 — Two timing rules this audit settled the plain way; say if you want another

1. **An order the shop has taken is one sale, priced at one time.** A side added to a sent
   order an hour later gets the prices and the coupon dates of the moment the order was sent
   (a lunch price stays a lunch price on that order). Before, every change priced the whole
   order again at that minute, so the lunch price ended on food already sold. **Yours:** fine,
   or should food added later be priced at the time it is added?
2. **An order for later, taken by staff while the shop is closed** (prep time before
   opening) is accepted if the shop is open at the chosen time. A staff order for a time
   when the shop is closed keeps the old rule: it is accepted only while the shop is open now.
   Web and phone-agent orders are refused for a time when the shop is closed. Store hours
   themselves are still Q-27.

## Owner's answers, 2026-11-22 (Q-78 to Q-85)

- **Q-83:** "do what is best." Decided: an unpaid delivery cannot be marked out by hand (it goes
  on a driver's run or is paid first, and the counter may take cash for a delivery that is on
  no run); marking a delivery out or delivered by hand needs the dispatch right; "Picked up",
  "Served" and "Completed" need the right to edit orders.
- **Q-84:** the day cannot be closed while a cancelled order still holds money, unless a
  manager marks it "the shop kept this money" with a reason.
- **Q-81:** "tickets NEED to be able to be re-opened and cancelled with a manager password."
  Decided: an order that has left or is completed can be cancelled by a manager with a reason;
  cash a driver collected can be undone or refunded with a manager's approval (from the
  drawer once the driver's shift is settled, else off what the driver owes).
- **Q-79:** an order counts on the day it is made, and takes its number from that day in the
  order its ticket first goes out ("if it is the first ticket printed out, it should read
  ticket #1 for Thursday, and count towards Thursday's sales"). An order for a later day has
  no number until that day.
- **Q-78:** the kitchen prints only what the kitchen makes (pizza, wings, appetizers and the
  like). Salads, sides, free items and anything about discounts are on the delivery slip, the
  receipt and the front terminal's waiting orders, never on kitchen tickets.
- **Q-80:** build both (toppings and sizes), manager only.
- **Q-82:** not answered (the question was not clear); nothing changed. Asked again in plain
  words.
- **Q-85:** both fine as they are.
- **Q-82 (answered later the same day):** 1. Yes: a driver cannot leave on a run until their
  cash bank is recorded. 2. Yes: a driver cannot leave until they are clocked in. 3. The
  driver's phone keeps showing everything for each delivery, like a normal delivery ticket;
  nothing is hidden before the run starts.
## Q-86 — Support agents: a watch agent at the shop and a support line (open; step S0 built 2026-11-16, the rest is plan only)

Added 2026-11-16 at your request. The plan is `docs/specifications/SUPPORT_AGENTS.md`. Nothing
is built and nothing changes at the shop until you answer. What only you can decide:

1. **Go ahead with the first step?** Today a crash or a freeze on a screen leaves no trace.
   Step S0 makes every screen report errors and freezes to the hub, keeps a list of problems
   and shows it in the back office. No AI, no cost. **Recommendation: yes.**
   **Answered 2026-11-16: "go ahead with S0".** Built the same day; what it does and how to
   try it is in the plan under "S0 as built", and the steps for a manager are in
   `docs/runbooks/support-tab.md`. Nothing leaves the shop and nothing in it can act on the shop.
2. **May a cleaned summary of a problem be sent to an AI model outside the shop to explain
   it?** It holds no customer names, phones, addresses, notes, card data, PINs or keys, and a
   test proves that. Without it you get today's alerts, unexplained.
   **Recommendation: yes, with a monthly spending cap you set.**
3. **Who is told, and when?** Default: you, on the phone that gets alerts today, at any hour
   for critical problems and in one morning summary for the rest. Say if a manager should get
   them too, or if nights should wait until morning.
4. **A support phone line for staff and for you?** It needs a second phone number and uses
   the phone-ordering agent's service. **Recommendation: yes, after steps S0 to S3.**
5. **How a caller proves who they are.** Recommendation: a 4-digit call code shown on the
   POS to whoever is signed in (for staff at the shop), and for you away from the shop your
   mobile number plus a spoken passcode that is not your POS PIN. Without proof a caller gets
   how-to help only.
6. **May the agents ask for a few small actions**, each confirmed by a tap on a shop screen:
   a test page, a backup check, restarting the printing service? And one automatic rule: if
   the hub hangs without stopping, restart it. **Recommendation: yes to both, last, after the
   first steps have shown how often they would have been used.**
7. **May a problem report be opened as an issue in the project's GitHub repository**, so the
   next development session starts from the evidence? It holds the same cleaned summary.
   **Recommendation: yes.**
8. **Support calls:** no audio is kept; a short written summary is kept with the problem.
   Say if you want fuller transcripts, or none.
9. **Screens switched off at closing (new with S0).** A screen that stops without its page
   being closed looks the same as a frozen one, so switching a kitchen screen off at the wall
   at night sends your phone a warning a few minutes later; it clears by itself the next day.
   **Default now:** staff close the page (or sign out) before switching a screen off; it is on
   the manager's card. **Recommendation:** once the real opening hours are in (Q-27), the
   check should only run while the shop is open. Say if the warning should wait until then.
10. **A name in an error message (new with S0).** The cleaning removes phone numbers, emails,
    addresses, card numbers and keys from every stored text, but it cannot tell a person's
    name from an ordinary word when nothing marks it as a name. The review judged it unlikely
    here and it stays on the hub. It must be settled before step S1 sends anything outside.

## Q-87 — Three things the AI phone work turned up about the menu (open; defaults in effect)

Added 2026-11-16 while fixing what the phone agent is offered and asked. None blocks anything.

1. **The same topping on the whole pizza and again on one half.** The hub accepts "pepperoni
   on the whole pizza, and pepperoni on the left half" and charges the topping plus a half
   topping (on a Large: $3.10 + $1.55), which in effect is extra pepperoni on that half.
   **Default now:** accepted and priced that way at the counter; the phone agent is told to
   send it as "extra on the left half" instead, which costs the same. Is that the price you
   want for extra on one half, and should the counter allow the first way at all?
2. **A topping on half of a Personal pizza.** A Personal cannot be split into two kinds of
   pizza, but the hub accepts a topping on half of one (a Personal with pepperoni on the left
   half is $7.67). **Default now:** accepted at the counter; the phone agent no longer offers
   it. **Recommendation:** refuse it everywhere, the same as splitting a Personal.
3. **Spanish words for the menu.** The menu has no other names filled in at all, so a caller
   saying "champiñones" or "piña" is not understood by the hub; the agent has to translate.
   You can type other names for every item and topping in the menu editor (under an item's
   description, and the "Other names" column of the toppings table). Sizes (Personal, Small,
   Medium, Large, Extra Large) have no such field yet, so "grande" cannot be added today:
   say if you want it and it will be built.

## Q-88 — Cash at the counter for a delivery that is already planned (answered 2026-11-23: yes, until the driver has left; built; risk R-88)

Added 2026-11-23. With automatic delivery assignment on, the planner puts every ready delivery
on a driver's plan within seconds. A customer who walks in to pay for that delivery in cash is
then refused at the counter ("the order is on a plan"), because the driver's sheet already
counts on collecting it.

**Default now:** refused; the driver collects, or a manager takes the order off the plan first.
**Recommendation: yes, allow it until the driver has left.** Paying at the counter would take
the cash, mark the delivery paid and tell the driver's phone "paid, collect nothing". Once the
driver has left with it, it stays refused. If you say no, nothing changes.
This touches how a payment is recorded, so it waits for your yes (the payments gate).

## Q-89 — Giving money back while the driver still holds the cash (answered 2026-11-23: yes; built for refunds; rest of risk R-73)

Added 2026-11-23. Q-81 allowed refunds and undo on driver cash once the driver is cashed out.
Before that the POS answers "cash the driver out first": a complaint at the door, or an order
cancelled while the driver is still out, cannot be put right in the books until the driver is
back and settled.

**Default now:** refused until the driver is cashed out.
**Recommendation: yes, build "off what the driver owes".** A manager (PIN and a reason) takes
the amount off what the driver must hand in, the customer keeps or is handed the money, and
the driver's settlement, the day's close and the bookkeeper's journal all show it. It is refund
logic, so it would be built test-first and read by a second reviewer before you see it. If you
say no, the rule stays "cash the driver out first".

## Q-90 — One small fault in the card-retry code, found by a test (open; risk R-91)

Added 2026-11-23. Card payments through the POS are off (Q-56: the shop's Echelon terminals
take the cards), so nothing in the shop runs this code today. The code is still in the
project and one of its tests fails on GitHub's slower machine: when one press of **Retry**
after a declined card reaches the hub twice at the same moment, the card is presented once
(right), but one of the two answers can say "not retried".

**Default now:** left as it is, and that one test keeps GitHub's check red.
**Recommendation: yes, let it be fixed.** The change only makes the second answer look up
whether its twin saved the request; no money moves and nothing a customer pays changes. It is
payment code, so it waits for your yes and gets a second reviewer. If you say no, the test
stays red until card payments are taken out or taken up again.

## Q-91 — Should bumping an order on the kitchen screen mark it Ready? (answered 2026-11-23: yes; built)

Added 2026-11-23, from the browser walk-through. A cook's **Bump** clears the ticket from the
kitchen screen, but the order stays "being made" on the Orders board and for the delivery
planner until someone at the counter marks it Ready. (You have no kitchen screens for now,
Q-08; this matters the day one is switched on.)

**Default now:** bumping does not mark the order Ready.
**Recommendation: yes, when the last station bumps it.** An order on two stations would turn
Ready when both have bumped; a recall would turn it back. Drivers' phones and the board would
then follow the kitchen without a second tap. If you say no, the counter keeps marking Ready.

## Q-92 — Eleven changes to wording, layout and one shortcut (open; nothing is built)

Added 2026-11-23, from the interface review. Each changes your wording, a layout from the
order-screen rounds, or a shortcut, so none is built until you answer. The page with a picture
of today's screen, a mock-up and a recommendation for each is
`docs/audits/UI_REVIEW_2026-11.md`, "Decisions for the owner" (D-1 to D-11). The two that
matter most on a busy night: the printer warning as one line with a Details button (D-1), and
"driver shift" in place of "clocked in" on the dispatch board, where it means something else
than the time clock (D-4).

**Default now:** every screen stays as it is.

## Q-93 — Removing a "payment taken, not recorded" reminder (answered 2026-11-23: keep, and record it; built; risk R-76)

Added 2026-11-23. When Cash or Credit is taken while the hub is away, the terminal now keeps a
reminder on every screen until the payment is recorded. Anyone signed in at that terminal can
remove the reminder after a "Remove this payment reminder?" question; the removal is not sent
to the hub, so the activity log does not show who removed it.

**Default now:** anyone at the terminal may remove it, after the question.
**Recommendation: keep it, and record the removal on the hub** (who, when, which order), so a
removed reminder can be traced. Stricter: ask for a manager's PIN to remove one. Say which.

## Q-94 — Finishing a new order while the hub is away (answered 2026-11-23: yes; built; risk R-98)

Added 2026-11-23, from walking the hub-failure runbook in a browser. When the hub PC is down,
a terminal keeps what is rung in and sends it when the hub is back. But every pickup, delivery
and dine-in order needs a customer (your rule of 2026-11-12, Q-67), and a customer can be
neither looked up nor saved without the hub. So only an order whose customer was already on it
can be finished; for anyone else the cashier is stuck at the customer sheet.

**Default now:** such an order waits on the terminal; the runbook says to write it on paper too.
**Recommendation: yes, let the cashier type a name and a phone number and carry on.** The
terminal would send the customer file through its queue ahead of the order, and match it to an
existing customer by phone when the hub is back. If you say no, a hub outage means paper for
every customer who is not already on an order.

## Owner's answer, 2026-11-23 (Q-88 to Q-94)

Asked with a recommendation on each, the owner answered: **"For all the questions, do what
is best."** Read as: the recommended answer on each of Q-88 to Q-94, which for Q-88, Q-89 and
Q-90 is also the yes the payments gate asks for. Each is built test-first; the three that
touch payment code get an independent reviewer before they are committed.

- **Q-88:** yes, until the driver has left. Built 2026-11-23: the counter takes Cash for a
  delivery that is planned for a driver; once the run is out it is refused as before. The
  rule is the same in the payment code and in the database's own check (a new migration),
  and the planned order stays on its plan with the driver's phone saying "Paid".
- **Q-89:** yes, off what the driver owes, with a manager's PIN and a reason. Built
  2026-11-23 for a **refund** (part or all of what the driver collected, on a finished
  order): it comes off what the driver hands in, the register does not open, and the
  driver's cash page, the settlement, the daily close and the bookkeeper's journal each show
  it. **Not changed:** cancelling an order after the sale, and undoing the payment, still
  wait for the driver's cash-out; until then a refund of the whole amount does the same for
  the customer and the books. One thing to know before a rollback: `hub-install.md`.
- **Q-90:** yes. Built 2026-11-23 (risk R-91).
- **Q-91:** yes, when the last station bumps; a recall turns it back. Built 2026-11-23. One
  rule made explicit while building it: **every** kitchen ticket of the order must be bumped.
  A ticket left unbumped (a station that prints and has no screen in front of it) leaves the
  order for the counter to mark Ready, as before: a wrong "Ready" is worse than a missing
  one. Seen working on the practice kitchen screen (bump, bump, Ready; recall, back).
- **Q-92:** each of the eleven as recommended in `docs/audits/UI_REVIEW_2026-11.md`. Built
  2026-11-23; what came out differently is in that document's "Built from the owner's answer".
- **Q-93:** keep "anyone at the terminal, after the question", and record the removal on the
  hub. Built 2026-11-23: the activity log (back office) shows "Reminder of a payment taken,
  not recorded: removed at a terminal" with who, which terminal, which order, how it was
  paid and how much. Removed while the hub is away, it is kept on the terminal and written
  when the hub is back; if someone else is signed in by then, the entry says so and still
  names who removed it.
- **Q-94:** yes: a typed name and phone. Built 2026-11-23, a little differently from the
  words of the recommendation: the name and phone travel **with the order** (one of its own
  queued changes), not as a separate customer file sent ahead of it, so the two can never
  arrive out of step or one without the other. When the hub has the order it uses the file
  already there if that file has the phone and the typed name fits its name (the rule already
  used for phone callers, so a shared phone never puts an order under another person's
  name); otherwise it makes a new file. Said twice, it finds the file it made. Pickup and
  dine-in only: a delivery still needs the hub to check the address. The terminal makes up
  nothing about a customer: no file, no address, no history is shown until the hub answers.

Not covered by that answer, because only the owner has the facts or it costs money: opening
hours (Q-27), the delivery minimum and whether the fee is taxed (Q-06), tax-exempt items
(Q-01), prices still missing (Q-26, Q-29), the real delivery area (Q-69), hosting and its
monthly cost (Q-19, Q-58), and the rest of `docs/OWNER_TODO.md`. Their defaults stay.

## Owner's answer, 2026-11-23 (Q-27 and Q-06)

The owner wrote: **"Opening hours are 11 am-10 pm Sunday-Thurs, then 11-11 Fri-Sat. Minimum
delivery is $25. Fee is taxed."** Each is built test-first on the pull request.

- **Q-27, the hours.** In the shop's menu (`cassidysMenu`): 11:00 to 22:00 Sunday to
  Thursday, 11:00 to 23:00 Friday and Saturday. The website offers times inside them, the
  phone agent says when the shop opens, and both are refused outside them. The last-order
  times of 2026-11-14 stay as they are (ten minutes before each night's closing), and his
  hours settle the first half of Q-74 (5): the late nights are Friday and Saturday. The
  business day still ends at 4:00 am (the default; the second half of Q-74 (5) is open).
- **Q-06, the minimum.** $25.00 of food after discounts, before the fee and the tax. It sits
  on each delivery shape: a first shape in the back office starts at $7.00 and $25.00, and
  the menu update turns a minimum nobody chose into $25.00 (the old $15.00 placeholder, and
  the $0.00 a first shape started with until today); any other amount was typed in the back
  office, is kept, and is named for whoever runs the update.
- **Q-06, the tax.** The delivery fee is taxed at the food's rate. A Medium Pesto Chicken
  delivered was $26.79 + $7.00 + $2.61 tax = $36.40; it is $26.79 + $7.00 + $3.29 = $37.08.
  The same on every channel. The menu update switches it on for a running hub and says so
  (an overwrite: a switch has no third value to tell the owner's own "off" by).
- **A running hub** gets all three from the menu update (wave 23); a dry run prints what
  would change. The hours are set only while the hub has none of its own. Run on the
  development hub on 2026-11-23: it set the hours, the tax and the practice area's minimum,
  and a second run had nothing left to do.

## Q-95 — Outside opening hours the counter is not refused; the screen warns (answered 2026-11-23: yes, never refused; built)

**What I found.** As the code stood, opening hours on the menu refused every order outside
them, the counter included: at 10:00 pm sharp a cashier could not ring up the customer at
the counter, and an order for right now could not be keyed in before 11:00 am. (An order
for a later time inside the hours was always taken; that is unchanged.)

**What is built (2026-11-23).** By your own rule of 2026-11-14 for last-order times ("the
counter is never blocked"): outside the hours the website and the phone agent are refused;
the counter and a staff-keyed phone order are not. The order screen shows "Outside opening
hours: Monday 11:00 am to 10:00 pm" so the cashier knows (seen in a browser at 5:30 am shop
time: `docs/audits/ui-review-2026-11/after-q27-outside-hours.png`). An order already sent
could always be changed after closing (audit of 2026-11-19); that is unchanged.

**Owner, 2026-11-23: "No counter closing after hours."** So it stays as built: the counter
is never refused outside the hours, and the order screen warns.

## Owner's answers, 2026-11-23 (third message): no untaxed items, the 2-mile circle

Asked for the A11's manuals, the bench test, untaxed items, the delivery area, the unpriced
items and the SelbySoft file, the owner wrote: **"1 download it yourself 2 I will do that when
I get home 3 we don't have untaxed items, for now use a 2 mile radius we will adjust later,
and we may be able to do so."**

- **The manuals** could not be downloaded: POSBANK's downloads need a member login and the
  manual site that has the command manual blocks automated reading. They wait for his driver
  CD. POSBANK's public product page did give the line width (42 characters).
- **Q-01, untaxed items:** none. Everything is taxed at 9.75%, as built. The rounding rule is
  still the default.
- **Q-69, the delivery area:** the 2-mile circle, to be adjusted later. It is in the shop's
  menu now (`cassidysMenu`, and the file a new hub loads): 2 miles around 1400 Freedom Blvd,
  straight-line distance, $7.00 fee, $25.00 minimum, fee taxed. A hub with no delivery area
  gets it from the menu update (wave 24); a hub with any area of its own is left alone. He
  changes or redraws it in the back office (Editor, Delivery).
- **Q-11, SelbySoft's customer file:** "we may be able to do so". Read as: possibly; nothing
  to build until a file exists. Still open.
- **The unpriced items (Q-26, Q-29):** not answered; still off the menu.

## The owner's thirteen observations, 2026-11-23 (an order taken on a second computer at home)

He took a delivery order (wings, a Combo Sandwich, an Extra Large Combination) on his father's
computer, printed it on the A11, and sent thirteen observations with photos. What was built
from them is in `docs/PROGRESS.md`, "the owner's thirteen observations". What was decided for
him along the way, each with the default now in effect:

## Q-96 — A delivery sent unpaid: "Driver collects" (default built)
**Answered by the owner, 2026-11-24: "Do what is best."** It stays as built: "Driver collects" on a delivery, "On hold" on a pickup or dine-in.

He wrote: "On hold should only be for carryout or dine in." On hold was the only way to send
a delivery that is paid at the door, so removing it outright would have left no way to take
a phone delivery. **Built:** on a pickup or dine-in the choice is still "On hold"; on a
delivery the same choice (sent unpaid, nothing recorded, the driver's receipt says COLLECT)
is named "Driver collects". **If he means something else** (every delivery paid before it is
sent): say so; it is one change on the pay screen, and phone deliveries would then need a
card number read to the shop's terminal or cash at the counter.

## Q-97 — Free ranch: where else it still shows
**Answered by the owner, 2026-11-24:** "Remove from everything except the delivery receipts, they should be line items under the wings or twists, just like those other items are but without a price, tied to the wings and twist. If they want something else like marinara instead of the Ranch, the employee will have to leave a note. Only ranch added as a side should have a price." **Built** (a Fable worker). On the driver's receipt the free ranch prints under the line that earned it, as one more line of that item, with no price and no "FREE": `2x Ranch` under the wings, `2x Ranch` under the large twists. It is gone from the kitchen ticket and the wall ticket, the kitchen screens, the customer receipt, the Orders board's "Add at the counter" list, the order-history sheet, the website's cart, and the price explanation the phone agent is given. No swap button: a different sauce is a note on the line. Ranch from Sides keeps its price. The quote now records which line earned each (`complimentary[].sources`, a new optional field; no money changes: 32 hand-computed fixtures gained the field and nothing else, three new ones pin "ranch on the right line"). An order stored before tonight still prints its ranch the old way, so no slip loses one. **Consequences he should know:** on a pickup or dine-in order nothing now reminds the counter to add the ranch (a pizza's free ranch on a pickup is still counted, and shown nowhere); and the phone agent's recorded test answers must be recorded again, since the quote's explanation lost its "Free:" line (the phone agent's own repository; `packages/ordering/test/ai-parity.test.ts` is skipped where those files are absent).

He wrote: "Remove the Free ranch notes, make it such that it only appears on the delivery
ticket if the order merits it (wings and twists with their respective ranches, no free ranch
with pizza on a delivery)." **Built:** a pizza earns no free ranch on a delivery (wings and
garlic twists still do, on every order type; a pizza still earns one on pickup, dine-in and
catering); the order screen no longer shows the "Free: N × Ranch" row or its "No ranch"
button; the driver's receipt prints the list only when the order earns some. **Left as they
are, at the new numbers, until he says:** the Orders board's "Add at the counter" list, the
kitchen screens ("N × Ranch (free with the order)"), the customer receipt, the order-history
sheet, the website's cart ("Free: N × Ranch") and the phone agent (which can still record
"no ranch"; no screen can now put it back). **Default:** left. Also his to say: does a
catering order that is delivered keep the pizza's ranch (today: yes)?

## Q-98 — Suggestions while typing a customer's name
The profile form now names a number that is already on file and lists matching customers
while the phone is typed. He also asked for "a suggestion list for existing customers as it
is typed out". The hub can search customers by phone only; a search by name is a new query
on customer data. **Default:** phone only. **If yes:** a name search on the hub (from three
letters), with the same limits as the phone search.

## Q-99 — The recipe file's counts, and what prints for a sandwich
Kitchen tickets now print recipe amounts for sandwiches, garlic twists, bread sticks and
garlic bread, as they did for pizzas. From his recipe file as it stands: Bread, Pickle and
Chips are "1" and print as `1.00` (a count, not ounces); Dough is left off, as on a pizza;
the twists' "Ranch sauce" is stored as creamy sauce and prints CREAMY SAUCE; "Garlic Bread
w/cheese" has no menu item, so its cheese prints with no amount. **Default:** as built. He
corrects the amounts in the back office (Recipes) or says how counts should print.

## Q-100 — A second tap takes a specialty off, on a whole pizza too
He asked to be able to deselect a specialty on one half. **Built:** a tap on the chosen
specialty takes it off on a half, and on a whole pizza as well (the same tile, the same
rule; it is the only way back to a plain pizza when the specialty is on the second page).
The cost: a double tap on a whole Combination now leaves a Cheese Pizza (the heading, the
ticket and the price all show it). **If he prefers:** halves only.

## Q-101 — The size of the shop's screens
**Answered by the owner, 2026-11-24:** the PrISM hardware quote is the baseline. Its screens are 15-inch touchscreens, 1024 by 768 (`docs/discovery/HARDWARE_BASELINE.md`): every screen is now checked at 1024 by 768, full screen, 100% scaling. At that size a sandwich's last page had its second row of extras and its whole "Comes with" row out of sight. Now every option of every item is in view with no scrolling (one page of one sandwich, the one with the salad side, still scrolls 52 pixels when a warning banner is up), and a check a person can run (`pnpm --filter @cassidys/test-e2e options-fit`) fails if a tile is ever covered or out of sight again: the check that would have caught R-107.

The order screen was built and checked at 1024 by 768 and larger. On his father's computer
the browser window was shorter, and the sandwich's Extras tiles slid underneath the "Comes
with" tiles (R-107, fixed: the options now scroll, and the Cancel / Next bar stays in
sight). On a window under about 700 pixels high the options are still cramped. **Needed from
him:** the size and scaling of the screens the shop will use; if any is that short, the item
options need a compact layout of their own.

## Q-102 — Better ingredient photos: which ones
**Answered by the owner, 2026-11-24: "First choice replacements."** Seven are replaced (pepperoni, salami, linguica, ham, mushroom, bell pepper, white onion), each the research's first choice from Wikimedia Commons, credited in `docs/design/PICTURE_CREDITS.md`. **Sausage is not:** both candidate photos are pizza slices where pepperoni shows as much as the sausage, and no square crop leaves it out; a Sausage tile that shows pepperoni would mislead. It needs the shop's own photo. Anchovies, black olives, pesto and mozzarella had no good candidate and stay.

He wrote: "Improve the photos for the ingredients. They look gross. Find better photos." A
researcher judged all 45 ingredient pictures (12 to replace) and found openly licensed
replacements on Wikimedia Commons, each licence read on its own page, for the seven he named
(pepperoni, salami, sausage, linguica, mushroom, bell pepper, white onion) and for ham; none
good enough for anchovies, black olives, pesto and mozzarella. Nothing was downloaded. The
list with links is in the session's notes (`.agent-drafts/photos/PHOTO_CANDIDATES.md` on his
PC, not in git). **Needed from him:** yes to the first choices, or his own picks, or his own
photos (the best pictures on the screen are the ones from his website).

## The night of 2026-11-24 (the owner asleep; his answers built, and a hardening pass)

Decided for him along the way, each with the default now in effect. The plan of the night is
`docs/delegation/cards/night-2026-11-24-plan.md`.

## Q-103 — A phone number from another country, typed by hand
He asked for a fixed phone pattern, "(xxx)-xxx-xxxx". **Built:** the phone boxes show
`(831) 555-0142` as it is typed, ten digits, nothing else. A number already stored that does
not fit (another country's) is shown and edited exactly as stored, and a pasted or scanned
"+44..." number is kept as it is. **Not possible any more:** typing a new number from another
country by hand (the "+" key does nothing in the pattern). **Default:** left so. **If he wants
it:** a small "other country" switch beside the box.

## Q-104 — Coupon codes on the shop's own network; a signed-in session used from another device
The security review of the night (`docs/audits/POS_RISK_REGISTER.md`, R-109 to R-114). Fixed
the same night: a wrong coupon code typed on the website was answered with real ones; a locked
employee's PIN could still be tested; junk web orders could pile up on the order screen
without limit. **Left for him (both small, both change how screens talk to the hub, so not
done unasked):** (a) the hub gives the whole menu, coupon codes and the shop's policies
included, to any device on the shop's network that asks, paired or not (the website strips
these; the hub does not): the fix is to give an unpaired device the customer's version;
(b) once someone is signed in, their session would also work from another device on the
network that learned its token: the fix is to accept a session only from the terminal it was
started on. **Default:** left; terminals belong on a staff-only network (T-06).

## Q-105 — The printers in the quote: the TM-U220 is a different kind of printer
The quote lists two Epson TM-T88V (thermal, 42 characters a line: the same as the POSBANK A11
the tickets were bench-tested on, so nothing changes) and two Epson TM-U220 (impact: pins and a
ribbon, slower, 33 to 42 characters, and white-on-black printing is not confirmed). Our kitchen
ticket prints NO lines and notes white on black. **Needed before a TM-U220 is trusted in the
kitchen:** one unit on the bench, as the A11 was (R-108). **Default:** the kitchen stays on
the printers already tested. Nothing was bought or ordered.

## Q-106 — Maps and addresses: what waits for him
A read-only review of everything that touches the map (the findings and what was fixed are in
the session entry). **Fixed the same night, at no cost (no new paid lookup):** under the red "We do not deliver to this address" warning the order screen now says which it is and what to do next (the map lookup could not place the address, it is placed too roughly, the area is mis-set, the customer is marked "no delivery"), where it said "inside an area the shop does not deliver to" for all of them. The night's change had also taken the red warning itself off the failed-lookup cases; **the owner, the same morning: "Why doesn't a failed Maps address say no delivery anymore? We need to say we don't deliver there."** It was put back that morning for every reason the hub blocks a delivery to the address on the order; a "no match" from the address service is asked again after a day, not kept for a year; one lookup for a building, not one for each apartment; the hub says on the back office's Support tab when its settings would refuse every delivery, and warns in its log when the paid-lookup key is the one sent to browsers; the dispatch board speaks in miles. **His to decide:** (a) what a manager may do when an address
cannot be located (today: the delivery is refused; suggested: a manager's approval with
"address not verified" on the ticket, only for a ZIP the shop delivers to); (b) whether an
address placed by estimate along its street may be accepted when it is well inside the area
(suggested: yes, beyond 0.15 mile from the edge); (c) two separate Mapbox keys, one for the
hub's lookups and one for the map in the browser, and a billing alert at Mapbox (his account);
(d) new things a driver or manager would feel, none built: one navigation link for a whole run
in drop order, a "test this address" box on the delivery-area page, a drive-time estimate on
the board and the driver's receipt, a monthly counter of paid lookups. **Default:** none.

## Q-107 — How the screens look: what was changed, and what is only proposed
A Sonnet helper compared our screens with seven current pizza and restaurant systems
(`docs/audits/POS_VISUAL_BENCHMARK_2026-11.md`), style only: the layout is his and was not
touched. **Changed (small, each seen at 1024 by 768):** a price on a picture tile is larger and sits on a white chip; a chosen tile has a gold ring as well as its fill; on Finish & pay the chosen way to pay is marked like a chosen tile and the Total is larger; "Finish & pay" fits on one line; "Sold out" is a tag, not drawn like a button; the kitchen screen's "more tickets below" strip no longer covers Start and Bump (seen with a stand-in strip, not with four real tickets). Before and after pictures: `docs/audits/ui-night-2026-11-24/`. **Proposed, not done (his taste):** a tint on the half of a tile that carries a half-and-half topping; larger photos on tiles; one band colour instead of three; softer one-line banners when several stack; flatter tiles; "Cancel item" in a red outline.

## Customer credits (the owner's note of 2026-11-24)

He wrote: "for credits on customer files, I want the system to track and apply them with
manager codes, for example a burnt pizza they get a credit on their account. Manager password
approves credit, selects dollar amount, then to apply manager code to apply." The rules are in
`docs/specifications/CUSTOMER_CREDITS.md` and ADR-0019. Five decisions were put to him the same
day with a default each; he answered: **"Full payment, limit $100 or custom with manager code
approval, everything else you decided is fine. Approved."**

## Q-108 — A credit on an order: off before tax like a discount, or a way to pay after tax
**Answered by the owner, 2026-11-24: "Full payment."** A credit is a way to pay, beside Cash
and Credit: the order's price and tax are those of the full order, and the credit pays part or
all of the total. A $12.00 credit on a $21.89 pizza: tax on $21.89, total $24.02, $12.00 paid
by credit, $12.02 still to pay. (The default offered was the other way, like a discount; the
first design was changed the same hour.) It shows as its own line beside Cash and Credit at
the end of the day. His accountant may still want to say how redeemed credit is booked; the
journal gives it its own account.

## Q-109 — The most one credit may be
**Answered by the owner, 2026-11-24: "limit $100 or custom with manager code approval."**
The usual limit for one grant is $100.00 (`CUSTOMER_CREDIT_MAX_GRANT_CENTS`). A higher amount
is not refused: the screen says it is above the usual limit and the manager's PIN approves
that exact amount knowingly; the record says it was over the limit. A guard against a slip of
the finger stays at $1,000.00 for one grant (my reading of "custom": any amount a manager
approves, short of an obvious typo; he says if the guard should be higher).

## Q-110 — Cancels and refunds of an order that used credit
**Confirmed by the owner, 2026-11-24** ("everything else you decided is fine"). Cancelling the
order puts its credit back on the file. A refund of what the customer paid by cash or card
returns no credit.

## Q-111 — Do credits run out
**Confirmed by the owner, 2026-11-24:** never. A credit stays on the file until it is used or
a manager removes it.

## Q-112 — A manager's PIN even from a manager who is already signed in
**Confirmed by the owner, 2026-11-24:** yes, every time: giving credit, removing it, and
paying with it each ask for a manager's or the owner's PIN, even at a terminal where a manager
is signed in. The amount and the reason are entered first and the PIN after, so the manager
approves an amount they can see.
## Q-113 — Half-and-half: does a topping added to the cheaper specialty half cost extra
**The owner's note 8:** "i added bacon to the hawaiian half of this large pizza, and the price
didn't change." **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him.
**Built:** the pizza still costs its dearest half. A topping added to a specialty half now
always costs its half price, whichever half is the dearest: half Chicken Delight / half
Hawaiian with bacon on the Hawaiian half is $35.84, not $34.29. A build-your-own half's
toppings are still covered when the other half is dearer (half Combination / half pepperoni is
still $34.29), so the eleven worked examples he gave on 2026-11-07 keep their prices. Adding a
topping can never lower a price. **To change it:** say which pizzas should cost what.

## Q-114 — What extra meat and extra cheese on a sandwich cost
**The owner's note 8:** "same when i added extra salami to a salami sandwich." **Open: needs
his number.** No price for a sandwich extra is written anywhere (Q-28), so none was invented;
the extras are still free. He can set them himself in the back office: Master files,
"Toppings & modifiers", search "ADD SALAMI" (and "Extra cheese"), set the price, publish. The
register charges it from then on.

## Q-115 — Weights for toppings added to a build-your-own pizza
**The owner's note 10:** "there was no weight for the bacon." **Open: needs his numbers.** The
recipe file has no build-your-own weight at any size for: Salami, Linguica, Ham, Bacon,
Chorizo, Chicken, Bell Pepper, Garlic, Anchovies, Zucchini, Artichoke Hearts, Tomatoes, White
Onion, Red Onion, Seasoning, and Strawberries and Cream Cheese (Large only). None was guessed.
Until they are entered (back office, the recipe editor), the kitchen ticket prints "?" where
the weight would be, so a missing weight is seen. Extra meat on a sandwich is 1.5 oz, as he
said.

**Owner's answer, 2026-11-25:** "for the build your own weights, make it proportional to the whole
pizza weights, for example if a large has 4 oz pepperoni then half has 2 oz pepperoni." That is
how the ticket already works: a topping on part of a pizza prints that part's share of the
whole-pizza build-your-own weight (a half a half, a third a third, a quarter a quarter; extra or
light on a half is 1.5 times or half the whole, then halved). Pinned by a test in
`packages/contracts/test/recipe-portions.test.ts`. Asked how the sixteen missing weights should be
filled, he chose to type the whole-pizza weights in himself (back office, Recipes); nothing is
copied or guessed, and the parts follow on their own. **Open until he enters them:** the ticket
prints "?" for those toppings meanwhile.

**Owner's ingredient list, 2026-11-28:** he exported SP-1's ingredient setup (kept as
`docs/discovery/ingredient-list-2026-11-28.csv`) and asked for it to be put in. Asked three things,
he answered: the weight is the `standard_quantity` column ("yes that's right"); "Unit is ounces
too"; and "follow the file, pan gets its own weight". **Built:** `pnpm hub:setup ingredients --file
docs/discovery/ingredient-list-2026-11-28.csv` (shows the changes; `--apply` saves them) sets the
regular weights in Build your own and the pan weights in a new recipe, "Build your own, pan
crust"; a topping on a pan pizza prints its pan weight. It covers thirteen toppings, seven of the
sixteen missing ones (Salami, Linguica, Ham, Bacon, Chicken, Artichoke Hearts, Tomatoes). It also
changes the build-your-own pepperoni from the recipe file's 5.5 / 4.5 / 3.5 / 2.5 oz (XL to S) to
the list's 5 / 4 / 3 / 2 oz, which matches his "a large has 4 oz pepperoni". Heart-shaped rows are
skipped: the menu sells no heart-shaped pizza. **Still open, ten toppings with no weight:**
Chorizo, Bell Pepper, Garlic, Anchovies, Zucchini, White Onion, Red Onion, Seasoning, Strawberries,
Cream Cheese. They print "?" until weights are entered (back office, Recipes, or another export).
**Loaded on the practice hub on his yes, 2026-11-28** (after a backup).

## Q-116 — No ticket when an order is cancelled
**The owner's note 4:** "no ticket should print out when an order is cancelled." **Built as he
said:** a cancel prints no kitchen ticket, no driver receipt and no "take it down" wall ticket.
The kitchen screen still shows the cancel. **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him. only on this: the old behaviour is kept behind
one shop setting (`cancelTickets`), off by default, in case the kitchen later wants the paper.

## Q-117 — An address the system cannot check: may any staff member confirm it
**The owner's note 9.** Paid address lookups are off (his rule), so the hub cannot place a new
address, and it used to answer "We do not deliver" for every one. **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him.
**Built:** red "We do not deliver" only when the hub placed the address outside the area or
the customer is marked no delivery. Otherwise amber "Could not check this address", the map,
and a "Deliver here" button; the tap is recorded with who and when, and the usual zone fee
applies. No manager PIN is asked. It is offered only while there is one delivery zone and no
no-delivery area drawn. **To change it:** ask for a manager's PIN on "Deliver here", or turn
paid lookups on so the hub checks every address itself.

## Q-118 — Driver cash-out: what the three lines count
**The owner's note 6.** **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him.
**Built:** every driver's bank is one setting ($20.00); nothing is issued, counted or typed
for it. "Total deliveries" is the total of the orders that driver delivered on the shift.
"Paid by card" is everything on them the driver did not have to collect (card on the shop
terminal, online, customer credit). "Cash owed by driver" is the first minus the second.
"Record cash-out" records exactly that; "Different amount" asks the amount and a reason.
Cash-out also marks those deliveries paid and completed, so they do not have to be finished
one by one. An order still out blocks the cash-out. **To change it:** say what a line should
count, or whether a different amount should need a manager.

## Q-119 — Cash on a delivery means the driver collects it
**The owner's note 3:** the driver receipt "shouldn't say 'nothing to collect' they still need
to collect the cash." **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him.
**Built:** on a delivery, Finish & pay offers "Cash (driver collects)" first: the order goes
out unpaid and the driver receipt says COLLECT. Taking a delivery's cash at the counter before
the driver leaves is no longer offered there (the Pay sheet on the sent order still does it).
**To change it:** say if counter cash should be offered again on a delivery.

## Q-120 — A cancel takes the Cash or Credit record off the order by itself
**The owner's note 5:** "no payment actually transacted through the system." **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him.
**Built:** when an order is cancelled before it left the shop, the hub takes back the Cash and
Credit recorded on it at the counter by itself and the screen says once what to hand back
("Give back $82.04 cash." / "Refund $82.04 on the card terminal."). No Payment record sheet.
Not changed: cash a driver holds, and a cancel after the order left or was completed (Q-81),
which keep the manager's steps. This replaces, for that one case, the step he approved in Q-84
(marking held money at the close). **To change it:** say if a cancelled order's money should
again wait for a person to undo it.

## Q-121 — When a cancel needs a manager's code
**The owner's note 4:** "a manager code to cancel IF IT WAS ALREADY SENT THROUGH AND PRINTED IN
THE KITCHEN." **Built as he said**, with one reading by the lead: an order the kitchen never
got and that has no payment on it is thrown away without a code (a draft, or an order for
later that has not printed yet). An order for later that is already paid still needs a
manager, because money goes back.

## Q-122 — "On hold": which orders, and what may be changed without a manager
**The owner's note 11.** **Decided by the lead, 2026-11-25**, under the owner's "for anything that requires me, use your best judgement and I will review in the morning". Not yet confirmed by him.
**Built:** the "On hold" button lists pickup and dine-in orders that were sent and are not paid
in full (deliveries stay in Dispatch). Adding or changing items, the type, the table or the
time needs no manager while no payment is recorded on the order. Taking a sent item off still
needs a manager (it was already made), and so does a discount over the limit. **To change
it:** say if removing a sent item on a held order should also need no code.

## Q-123 — "Complete ticket": paid early, and the kitchen screen
**The owner's note 12:** "complete ticket-cash/credit, amount, done then the ticket prints."
**Built as he said** for pickup and dine-in, on the Orders board and in the On hold list.
Two things for him: (1) a ticket completed at the counter leaves the kitchen screen at that
moment; with paper kitchen tickets this changes nothing, but if the kitchen screen is used, a
customer who pays before the food is out would take the ticket off it. (2) A pickup order
paid in full when it is ordered still needs one tap on "Complete ticket" later; should such an
order complete by itself?

## Q-124 — A receipt prints by itself when an order is paid
**The owner's note 13:** "no reciept printed out." **Built:** the setting that prints the
customer receipt after the payment that settles an order is now on by default
(`RECEIPT_AUTO_PRINT`). One receipt per order by itself; "Receipt" still prints a copy.
**To change it:** set it off for the shop.

## Q-125 — The preset note buttons
**The owner's note 2.** **Built as he said:** Crispy, Extra sauce, Pesto as sauce, Pesto as
topping, On account, plus the typed note. "On account" only adds the words. They are in the
item note; an order as a whole has its own "Order note" without the buttons. **For him:**
should the list be editable in the back office, and should "On account" also be offered on
the order note?

## Q-126 — The words when one half of a split pizza is changed
**The owner's note 1.** When a topping that was on the whole pizza is taken off one half, the
builder says "Only the left half changed; Pepperoni stays on the right half." Staff-facing
words written by the lead; his to change.

## Q-127 to Q-130 — Reporting audit questions (answered 2026-11-29)
From `docs/audits/REPORTING_AUDIT_2026-11-29.md` (asked there as R-Q1 to R-Q4). The owner wrote
his answers into that file on 2026-11-29.

- **Q-127 (R-Q1), ingredient variance.** Should the POS show theoretical ounces used from the
  recipe weights? **Answer: "yes we want variance analysis in tandem with profitplus."** See
  ADR-0020: theoretical usage in the POS, actual usage brought in from ProfitPlus, variance
  between them. The import's CSV columns are a default until a ProfitPlus file is seen.
- **Q-128 (R-Q2), refunds on the sales reports.** **Answer: on the day the refund was given**,
  as the daily close does.
- **Q-129 (R-Q3), labor target.** **Answer: 26%.** It is a setting, default 26%.
- **Q-130 (R-Q4), late delivery.** **Answer: over 45 minutes** door to door (from sent to the
  kitchen to delivered). It is a setting, default 45 minutes. The promised-time figures stay on
  the Deliveries panel as a second measure.

## Q-131 to Q-137 — Reporting wave defaults (2026-11-29, decided by the lead; the owner may overturn)
Built while carrying out the reporting plan ("orchestrate agents and go"). Each default is
what is built now.

- **Q-131, an order cancelled after the sale on a later business day.** The daily close keeps
  the sale on its own day and shows the cancel as a change on the cancel day; the sales reports
  read orders as they are now, so they drop the sale from its own day. Over a range covering both
  days the totals agree. **Default:** reports unchanged (earlier figures don't move). It can only
  happen while the first day is still open (a closed day refuses the cancel). The same is true
  of any later change to an earlier day's order (for example a payment undone and a discount
  added the next day): the reports show the order at its new amounts on its own day, while the
  close keeps the day as it stood. Over a range holding both days the figures agree.
- **Q-132, one food under two ingredient keys** (bacon / pc_bacon, ham / sandwich add ham,
  pepperoni / sandwich add pepperoni) in the usage report. **Default:** listed apart, not merged.
- **Q-133, food made and then cancelled** (cancelled after the kitchen had it). **Default:** not
  in theoretical usage, so it shows up as variance against ProfitPlus; not listed as waste.
- **Q-134, costs with more than two decimals** in a ProfitPlus usage file (such as $0.215 an
  ounce). **Default:** refused with a message; give the cost per pound instead.
- **Q-135, refused time-punch edits.** The hub stores only edits a manager made; nothing records
  a refused request. **Default:** the edits report lists made edits only.
- **Q-136, meal breaks on planned shifts.** Planned shifts carry no meal deduction, so planned
  against worked runs about 30 minutes long on long shifts and projected overtime errs high.
  **Default:** as is, noted on the screen.
- **Q-137, "Above usual" for someone with few orders.** The shop's usual rate counts only
  people with 20 or more orders in the dates, but anyone can be marked above it with 3 or more
  events. **Default:** marked; the row shows their order count.

## Q-138 — Friday rush: how a ticket held by the printer-off fault is timed (R-129)
**Decided by the lead, 2026-11-29** (an engineering matter of the release gate; the owner may
overturn it). The rush's "Ticket print dispatch" row (p95 under 2 s, BLUEPRINT §15.3) counted
tickets made while its fake printer was switched off. Such a ticket waits, untried, until the
printer is back, so its time was the length of the outage, and whether the p95 passed depended
on how many orders happened to be sent during it (12 of 239 on 2026-11-29, just over 5%).
**Built:** a ticket made while the printer was off is timed from the printer coming back, on its
own row, and a check requires each to reach the printer within 65 shop seconds of that (the
spooler's longest retry wait, 60 s, plus 5 s for the queue). Every other ticket keeps the 2 s
target, including one made just after the printer is back that waits behind the retry. **To
change it:** a tighter limit after the printer is back would need the rush's print service to
read printer health as the shop's does (R-104), which it does not yet.

## Q-40 (the float), answered 2026-12-01, and Q-139 to Q-144 — SelbySoft report parity (decided by the lead; the owner may overturn)
The owner compared the Reports with his SelbySoft "Business Summary Recap" and asked for:
"the hourly reports, Menu group split by order type (Dine-in, Carry-out, Delivery), Ingredient
dollars and quantity by group and size, Menu group sizes (the size rollup inside each group),
and Opening till, closing till, difference". The last one answers the float half of **Q-40**
("Say if you want a float and a blind count per shift"): a float per **business day** (opening
till) and the cash left for the next day (closing till), typed by a manager on the daily close.
Not a count per shift, and no over/short against the cash expected (not asked for). Built as
RPT-S1 to S4 (`docs/specifications/REPORTS.md`, "SelbySoft parity"). Each default below is
what is built now.

- **Q-139, the largest till.** A till over **$5,000.00** is refused as a likely typo
  (SelbySoft's float was $200.00). **Default:** $5,000.00.
- **Q-140, when the till can change.** Either amount may be typed first and changed any time
  until the day is closed; once closed it never changes, like the close. No till does not stop
  the close. The opening is suggested from the last earlier day's closing till. Saving the till
  does not make an open review stale, so a manager can close a day whose till another manager
  changed after the review was opened (the close's audit entry records the till as it stood).
  **Default:** as described. **Owner, 2026-12-01: "No, leave as is"** (the person closing
  does not have to confirm the till).
- **Q-141, sizes inside a menu group.** A pizza is listed by its size, with "Pan" after it when
  it has the pan crust ("Large Pan", as SelbySoft); anything else by its item, with the size in
  brackets only when the item comes in more than one ("Garlic Twists (Large)", "Bread Sticks").
  Specialty Pizzas and Build Your Own Pizza stay two groups (the menu's categories), where
  SelbySoft had one PIZZA group. **Default:** as described.
- **Q-142, "Other choices" in the ingredient report.** Every choice on a line that is not a
  pizza topping: crust, sauce, cheese, soda flavour, dressing, wing style, sandwich extras and
  what a sandwich comes with. A group's default (the regular crust, a sandwich's lettuce and
  mayo) is counted and shown as "came with it". A specialty's own sauce in its recipe is not
  listed. **Default:** as described.
- **Q-143, what "Charged" means for a topping or choice.** Its price on the order line times the
  quantity, before discounts. A recipe topping is $0.00 (the specialty's price covers it), so
  these dollars do not add up to net sales. **Default:** as described.
- **Q-144, which hour an order belongs to** in the hour-by-hour report. The hour it was sent to
  the kitchen (as the sales report's hourly section and the dayparts), split into the first and
  second half hour. An order never recorded as sent is on one "Not recorded as sent" line.
  **Default:** as described.

From the research (`Pizza_POS_Reporting_Analytics_Research.md`), considered and **not built
now**: tax-exempt sales (the POS has no tax-exempt sale to report), sales tax by rate on the
Reports screen (the bookkeeper journal already has it by category, and every item is 9.75%),
over/short against a bank deposit (not asked; the till lines above are the first step), aborted
or abandoned orders (worth adding to the exceptions report later), paid-ins, paid-outs and gift
cards (excluded, Q-59), cost of goods and telephone analytics (ProfitPlus and the caller-ID
provider, as before).

## Q-145 — Which database the online ordering service uses on Replit
Added 2026-11-29 (wave 21; asked as Q-127 on its branch, renumbered when it was merged on 2026-12-02, since Q-127 had gone to the reporting audit). The ordering service at order.cassidyspizza.com keeps the menu and
each online and phone order in PostgreSQL until the shop's hub has answered it. Replit offers its
own database, but it is billed per hour while it is active, and it stays active for 5 minutes
after each use (Replit's billing pages, read 2026-11-29). The hub calls the service every few
seconds all day, so that database would never rest: about **$117 a month** at $0.16 an hour, on
top of the $15 Reserved VM. Replit's publish step also copies the development database's tables
to production and expects an app not to create its own tables; this service creates its own.
**Until you answer:** the deploy runbook recommends a PostgreSQL database outside Replit, given
to the deployment as its `ORDERING_DATABASE_URL` secret (with the provider's encryption setting
kept), and names no provider. **Your choice:** which provider. A database billed per active hour
elsewhere has the same problem (Neon, which the phone agent already uses through Vercel, is
billed that way too, an independent review noted on 2026-11-29), so compare what a small
database that is in use all day costs, and prefer a price that does not depend on use; or
accept Replit's cost. **Another way, later:** change
the service so the hub's frequent calls do not touch the database (only real orders and menu
changes would), so even Replit's database could rest most of the day. That is code on the
online ordering path: worth doing only if you want the database inside Replit.
- **Owner's answer, 2026-12-02:** Render, the Basic-256mb PostgreSQL ($6 a month plus storage at
  about $0.30 a GB, a flat price that does not depend on use), chosen over Supabase Pro (about $45 a
  month for his three projects) and Replit's own (about $117). The runbook names it, with its steps.
