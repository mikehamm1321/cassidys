 Follow-up: when an order coupon meets a line that already has an automatic deal, does the coupon skip that line, or is it refused?  Follow-ups: swapping to a pricier topping: charge the difference, full price, or not allowed? Does EXTRA count as 1 or 2 toppings for N-topping prices?  Follow-up: with "higher half" pricing, is a topping on the cheaper half charged as an extra even if the pricier specialty already includes it? # Open Questions — Owner Decisions

> Each question has an ID referenced in `BLUEPRINT.md` as *(confirm Q-xx)*.
> Until answered, Fable builds the behavior **configurable** using the default shown, labeled `placeholder`.
> When answered: fill in **Answer**, date and source, set Status to `Answered`, then update config/fixtures and note it in `PROGRESS.md`.
> New questions get the next free number.

| ID | Topic | Question | Default until answered | Blocks | Status | Answer (date, source) |
|---|---|---|---|---|---|---|
| Q-01 | Location & tax | Store address(es), time zone, and the exact sales-tax rate on prepared food? | America/Los_Angeles; tax 0% in fixtures (placeholder) | M2-T11, M2-T17 | Open | |
| Q-02 | Pricing | Half-pizza topping price: half of the whole-pizza price, or full price? Do you sell thirds/quarters? | Half = 50% of whole, rounded half-up; WHOLE/LEFT/RIGHT only | M2-T04 | Open | |
| Q-03 | Pricing | Half-and-half specialty pizzas: charge the higher-priced half, average both, or sum the halves? | Higher half | M2-T07 | Open | |
| Q-04 | Pricing | How do "N-topping" prices count toppings? Does double/extra count as 2? Credit for removing a specialty topping? Substitution rules? | Double = 2 toppings; no removal credit; 1-for-1 swap for equal/lower tier | M2-T05, M2-T06 | Open | |
| Q-05 | Coupons | Can coupons be combined? With combo deals? List current coupons and specials | One order-level coupon + automatic line deals; no double discount on a line | M2-T09 | Open | |
| Q-06 | Delivery | Delivery fee(s), zones, minimum order, and is the delivery fee taxed? | Flat $3.00 placeholder, $15 minimum, fee not taxed | M2-T11, M5-T05 | Open | |
| Q-07 | Permissions | Discount size that needs a manager PIN? Which actions need a manager? | > 10% or > $5 needs manager; voids after send, refunds, no-sale need manager | M3-T02, M6-T10 | Open | |
| Q-08 | Hardware | Number of terminals (model/OS), kitchen printers (exact Star model, USB/LAN), cash drawers, network setup, KDS screens? | Assume 3 terminals, 2 kitchen + 1 receipt printer | M0-T05, M4 | Open | |
| Q-09 | Payments | When the internet is down: cash only, or accept the risk of offline card payments? | Cash only | ADR-0009, M6 | Open | |
| Q-10 | Tips | On-reader tip prompt at the counter? Delivery tips added later? Tip pooling? Pay tips without deducting card fees? | On-reader tips for card; delivery tip on reader at door or added by driver; no fee deduction | M6-T08 | Open | |
| Q-11 | Migration | Can SelbySoft export customers, addresses, order history, gift card balances? In what format? | Assume CSV export available | M0-T06, M5-T11 | Open | |
| Q-12 | AI phone agent | Current agent stack and repo location; how orders reach SP1 today (XML folder path/format); do phone lines run through Twilio (for caller ID)? | Claude + LiveKit + Twilio; XML drop folder | M5-T06, M7 | Open | |
| Q-13 | ProfitPlus | What is ProfitPlus technically (spreadsheet, app, database)? How should sales/usage data flow in and out? | CSV export/import | M9-T06 | Open | |
| Q-14 | Business day | What time does the business day end (for late-night orders)? | 04:00 local | M3-T04 | Open | |
| Q-15 | Order numbers | Do order numbers reset daily? Starting number? | Reset daily at business-day start, start at 1 | M3-T04 | Open | |
| Q-16 | Kitchen | Kitchen stations (make line, oven, cut/expo, wings/fryer, salads) and which items print where? Paper, KDS, or both? | One make-line printer + one expo/receipt printer | M4-T01, M4-T06 | Open | |
| Q-17 | Fees & surcharges | Any service fee, card surcharge, or cash discount program? (California fee-display rules apply) | None | M2-T11 | Open | |
| Q-18 | Drivers | How are drivers paid (hourly + per-delivery? mileage?) and how do they settle cash? Driver bank amount? | Per-delivery reimbursement configurable; $20 bank | M5-T10 | Open | |
| Q-19 | Cloud | Hosting preference and monthly budget for cloud services (online ordering, backups, reports)? | Decide in ADR-0008 before M7 | ADR-0008, M7, M8 | Open | |
| Q-20 | Volume | Typical and peak orders per hour (Friday), split by delivery/pickup/dine-in; average ticket | 60 orders/hour peak; 60% delivery | §15.3 targets, M10-T06 | Open | |
| Q-21 | Accounting | Accounting system (QuickBooks Online? accountant's preferred export)? | CSV journal export | M9-T10 | Open | |
| Q-22 | Online ordering | Website domain and current online-ordering provider (if any)? | New subdomain e.g. order.<domain> | M8 | Open | |
| Q-23 | Review | Who reviews payment/security code before it goes live (owner, hired reviewer)? | Owner + Claude code review | H-PAY gate | Open | |
| Q-24 | Gift cards | Do you sell gift cards today? Balances to carry over? | Defer gift cards to after go-live | M6-T14 | Open | |
| Q-25 | Labor | Number of employees, current time clock/payroll provider, break tracking needs | Basic time clock; payroll export CSV | M9-T08 | Open | |

## Tooling notes (engineering, not owner questions)

| ID | Note | Revisit when |
|---|---|---|
| T-01 | TypeScript pinned to 6.x (ADR-0007). TypeScript 7 (native compiler) is npm `latest` but `typescript-eslint` supports `<6.1`. | typescript-eslint publishes TS 7 support |
| T-02 | No PostgreSQL on the dev machine: M1-T04 integration tests, M1-T09, T10, T14 wait on Docker Desktop or a native Postgres 17 install (owner choice). | Resolved 2026-11-07: Docker Desktop + infra/local compose |
