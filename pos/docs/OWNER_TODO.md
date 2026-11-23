# What is waiting on you

Written 2026-11-23. Every open question that stands between today and the shop using the POS,
in three groups. Each line: the question number (the full text is in `docs/OPEN_QUESTIONS.md`),
the question, what the system does until you answer, and what changes if you choose otherwise.
A short "yes", "no" or a number per line is enough. Nothing here has been bought or deployed.

## Blocks the pilot (the counter and the kitchen, with real customers)

| Q | The question | Until you answer | If you choose differently |
|---|---|---|---|
| Q-94 | When the hub PC is down, may a cashier finish an order by typing a name and phone? | No: only an order whose customer was already on it can be finished; others wait, on paper too. **Recommended: yes.** | Yes: it gets built, and a hub outage stops being a paper night. |
| Q-88 | May a customer pay cash at the counter for a delivery already on a driver's plan? | Refused; the driver collects. **Recommended: yes, until the driver has left.** | Yes: the counter takes it and the driver's phone says "paid". It is payment code, so it needs this yes. |
| Q-89 | May a manager give money back while the driver still holds the cash? | Refused: "cash the driver out first". **Recommended: yes, off what the driver owes, with a PIN and a reason.** | Yes: a complaint at the door is settled in the books the same night. Payment code: needs this yes. |
| Q-27 | What time do you open each day? | No opening times; the website would offer pickup from 4:00 am. | Your hours: scheduled orders, the website and the phone agent all follow them. |
| Q-74 (5) | Are "weekends" Friday and Saturday (last orders 10:50 pm)? Does the business day end at 4:00 am? | Friday and Saturday; 4:00 am. | Other days or another hour: last-order warnings and the daily close move with it. |
| Q-06 | What is the real minimum for a delivery, and is the $7.00 fee taxed? (ask the accountant) | $15.00 minimum; fee not taxed. | Another minimum is a setting. Taxing the fee changes every delivery total. |
| Q-01 | Is anything on the menu not taxed, and how does the accountant want tax rounded? | Everything taxed at 9.75%, rounded half-up once per order. | Exempt items or another rounding change totals by cents: must be right before real sales. |
| Q-69, Q-70 | Where do you really deliver? | A 2-mile circle around the shop; outside is refused. | You draw the real area in the back office; fees by distance are possible. |
| Q-26, Q-29 | Prices for what is still unpriced: pizza sauce as a side, a small salad by itself, beer and wine. | Not on the menu, so they cannot be sold. | Each appears once it has a price. |
| Q-74 (1, 2, 4) | Small rules: one "$3 off XL" coupon per order or per pizza; lunch special details (16 oz or fountain soda, any sandwich, extra toppings charged); do sandwiches print on the make line; do drivers take cards at the door? | One coupon per order; specials as on your flyer; sandwiches on the appetizers printer; drivers collect cash at the door. | Each is a small change; none moves money you did not already decide. |
| Q-40 | Do you want a starting float and a counted close for each cash drawer? | No drawer counts; the daily close shows expected cash. | Yes: a count at open and close per drawer (suggested $100 float, a manager approves a difference over $5). |
| Q-23 | Who reads the payment and security code before the shop goes live? | You, with a second AI review of every such change. | A hired reviewer: costs money, slower, and the stronger check. |
| Q-92 | Eleven wording and layout changes, with pictures (`docs/audits/UI_REVIEW_2026-11.md`). The two that matter on a busy night: the printer warning as one line (D-1); "driver shift" where the board says "clocked in" (D-4). | Screens stay as they are. | Each yes is built and shown to you before and after. |
| Q-93 | Who may remove a "payment taken, not recorded" reminder? | Anyone at that terminal, after a question; the removal is not logged on the hub. **Recommended: log it.** | Stricter: a manager's PIN to remove one. |
| Q-11 | Can SelbySoft give you a file of your customers and addresses? | Assumed yes, as a spreadsheet file. Without one the POS starts with no customers; each is typed in on their first order. | With a file, customers are loaded before the first night. |

## Blocks online ordering (the website and its texts)

| Q | The question | Until you answer | If you choose differently |
|---|---|---|---|
| Q-19, Q-58 | Approve where the ordering site runs and its monthly cost (about $15 to $40 on your Replit account). | Nothing is bought; the site is not online. | Your yes, and you set it up on your account with the steps given. |
| Q-57 | Echelon's papers for taking cards online (waiting for the salesman). | The site takes orders to "pay at pickup" or "pay the driver" only. | With the papers: card payment online can be built and tested. |
| Q-61 | Which coupon codes may be used on the website? | Every active coupon works online; the site never lists them. | Mark coupons "counter only" in the menu editor, or switch coupons off online. |
| Q-74 (2f) | Should lunch specials be offered on the website and by the phone agent? | Counter and staff phone orders only. | Yes: they are added there. |
| Q-70 | Should the website check the address against your delivery area? | No: the shop checks when the order comes in. | Yes: each new address costs a small lookup fee (Q-68). |
| Q-68 | Mapbox: limit the key to your web address, and set a monthly spending alert? | Not limited; the hub caps lookups at 60 a minute per terminal. | Limits set on your Mapbox account; five minutes of your time. |
| Q-76 | Website defaults: a second order from the same phone number is refused; unanswered orders close by themselves. Right? | As described. | Each is a setting. |

## Can wait (nothing here stops the counter or the website)

| Q | The question | Until you answer |
|---|---|---|
| Q-90 | May one small fault in the card-retry code be fixed? (cards through the POS are off) | Left alone; one test fails on GitHub on some runs. **Recommended: yes**; no money moves. |
| Q-91 | Should a bump on a kitchen screen mark the order Ready? (you have no kitchen screens yet) | No; the counter marks Ready. **Recommended: yes, when the last station bumps.** |
| Q-41, Q-42, Q-46 | Phone agent: may its orders ever skip the staff tap; a "Pause phone orders" switch; the largest order it may take. | Every order waits for a tap; no switch; $300 or 30 items. |
| Q-87 | Phone agent and the menu: extra on one half, a half topping on a Personal, Spanish names for sizes. | Counter accepts both; the agent does not offer them; no Spanish size names. |
| Q-86 | The watch agent and a support line: who is told, the monthly cap, the rest of the plan. | Step S0 only: the hub collects its own faults; nothing leaves the shop. |
| Q-10 | Are tips pooled, and are card fees taken out of tips? | No pooling is built; no fees are taken out. |
| Q-52 | Do California privacy rules (CCPA) apply to the shop? (attorney or accountant) | Customer files kept until you erase one; caller details 90 days. |
| Q-63, Q-71, Q-77 | Defaults chosen for you in reports, card settlement, the shift schedule, loyalty (off), and deleting old background jobs (off). | Each default is in effect and listed under its number. |
| Q-76 | A cook stays signed in 12 hours on a kitchen screen; backups every 5 minutes for 48 hours; the back office signs out after 2 idle minutes. | As described. |
| Q-20 | How many orders an hour on a Friday? | The load test assumed 60 an hour and was run at five times that. |
| Q-13, Q-21, Q-25 | ProfitPlus and bookkeeping layouts; pay rates for the labor report. | Sales export and daily journal as built; no labor cost until rates are entered. |
| Q-30, Q-51 | Free ranch counts; may the cashier change the Pizza Sandwich sauce? | One ranch per order with a pizza; no sauce choice. |

## Only the shop can settle these (no answer on paper will do)

- **The hub PC.** Install with the installer, restore a backup on it once, and run the Friday
  load test there: every timing so far is from a development machine.
- **Printers and cash drawers.** Choose the exact Star models before buying (a receipt printer
  with a drawer must be a network printer). Then: tickets on real paper, out-of-paper and
  cover-open as the printer really reports them, and the drawer opening on Cash.
- **A shop terminal.** Pair the six terminals; look at every screen on one of them (the
  walk-through so far was in a browser on a development machine at 1024 by 768).
- **The card terminals in an outage.** What the Echelon terminals do when the internet is down.
- **The network.** The hub's fixed address, and a spare hub ready with the same address.
- **SelbySoft.** Whether it can export customers, and in what file.
- **People.** The first trained shift, a quiet night side by side with SelbySoft, then the pilot.
