# What is waiting on you

Written 2026-11-28 (replaces the page of 2026-11-23). Everything that stands between today and
the shop using the POS, in the order it is worth your time. Each line: the question number (the
full text is in `docs/OPEN_QUESTIONS.md`), the question, what the system does until you answer,
and what changes if you choose otherwise. A short "yes", "no" or a number per line is enough.
Nothing here has been bought or deployed.

## A few minutes on the practice hub

| What | Where | Until you do it |
|---|---|---|
| Publish the menu draft. It holds back-office edits you made and have not published. | Back office, Changes tab | Ranch still prints under a delivery pizza, and your edits are not used. |
| Ten toppings have no build-your-own weight: Chorizo, Bell Pepper, Garlic, Anchovies, Zucchini, White Onion, Red Onion, Seasoning, Strawberries, Cream Cheese (Q-115). Type the whole-pizza weight; halves and pan follow by themselves. | Back office, Recipes ("Build your own", and "Build your own, pan crust" for pan) | The kitchen ticket prints "?" for those toppings. Another SP-1 export with them works too. |
| The price of extra meat and extra cheese on a sandwich (Q-114). | Back office, Master files, "Toppings & modifiers", search "ADD SALAMI" and "Extra cheese", then publish | They are free. |

## Decided for you on 25 November: confirm or change

You said "use your best judgement and I will review in the morning". Each is built; a "fine"
keeps it.

| Q | What is built | To change it |
|---|---|---|
| Q-113 | A topping added to a specialty half always costs its half price, even on the cheaper half (half Chicken Delight / half Hawaiian with bacon on the Hawaiian: $35.84). A build-your-own half is still covered by a dearer other half, so your eleven worked examples keep their prices. | Say which pizzas should cost what. |
| Q-116 | A cancel prints no ticket anywhere; the kitchen screen still shows it. A shop setting can bring the paper back. | Turn the setting on. |
| Q-117 | An address the hub cannot check shows amber "Could not check this address" and a "Deliver here" button any staff member may tap (recorded with who and when). | Ask for a manager's PIN on it, or turn paid address lookups on. |
| Q-118 | Driver cash-out: a $20.00 bank, "Total deliveries", "Paid by card", "Cash owed by driver"; one button records it and completes those deliveries. | Say what a line should count, or that a different amount needs a manager. |
| Q-119 | On a delivery, Finish & pay offers "Cash (driver collects)" first; counter cash on a delivery is only on the Pay sheet of the sent order. | Offer counter cash on a delivery again. |
| Q-120 | Cancelling an order before it leaves takes its counter Cash or Credit back by itself and says what to hand back ("Give back $82.04 cash."). | Make a person undo it, as before. |
| Q-121 | A cancel needs a manager's code once the kitchen has the order or money is on it; a draft or an unprinted, unpaid later order goes without one. | Say otherwise. |
| Q-122 | "On hold" lists unpaid pickup and dine-in orders; items, type, table and time change without a manager while nothing is paid. Taking off a sent item still needs one. | Say if that should need no code either. |
| Q-123 | "Complete ticket" for pickup and dine-in. (1) It takes the ticket off the kitchen screen at once (R-122). (2) An order paid when it was taken still needs that tap. | Say whether (2) should complete by itself, and whether (1) matters if the kitchen screen is used. |
| Q-124 | The customer receipt prints by itself when an order is paid in full. | Turn it off. |
| Q-125 | Note buttons: Crispy, Extra sauce, Pesto as sauce, Pesto as topping, On account. | Say if the list should be editable in the back office, and if "On account" belongs on the order note too. |
| Q-126 | Taking a whole-pizza topping off one half says "Only the left half changed; Pepperoni stays on the right half." | Other words. |

## Blocks the pilot (the counter and the kitchen, with real customers)

| Q | The question | Until you answer | If you choose differently |
|---|---|---|---|
| Q-01 | How does the accountant want tax rounded? (Nothing is untaxed, you said.) | Everything taxed at 9.75%, rounded half-up once per order. | Another rounding changes totals by cents: must be right before real sales. |
| Q-74 (5) | Does the business day end at 4:00 am? | 4:00 am. | Another hour: the daily close and "last night" move with it. |
| Q-69, Q-70 | The real delivery area. | A 2-mile circle, $7.00 fee, $25.00 minimum; outside is refused. | You redraw it in the back office; fees by distance are possible. |
| Q-26, Q-29 | Prices for pizza sauce as a side, a small salad by itself, beer and wine. | Not on the menu, so they cannot be sold. | Each appears once it has a price. |
| Q-74 (1, 2, 4) | One "$3 off XL" coupon per order or per pizza; lunch special details; do sandwiches print on the make line; do drivers take cards at the door? | One per order; specials as on your flyer; sandwiches on the appetizers printer; drivers collect cash. | Each is a small change. |
| Q-40 | A starting float and a counted close for each cash drawer? | No drawer counts; the daily close shows expected cash. | Yes: a count at open and close ($100 float suggested, a manager approves a difference over $5). |
| Q-23 | Who reads the payment and security code before go-live? | You, with a second AI review of every such change. | A hired reviewer: costs money, slower, the stronger check. |
| Q-11 | Can SelbySoft give you a file of your customers and addresses? (You said maybe.) | The POS starts with no customers; each is typed on their first order. | With a file, customers are loaded before the first night. |

## Blocks online ordering (the website and its texts)

| Q | The question | Until you answer | If you choose differently |
|---|---|---|---|
| Q-19, Q-58 | Approve where the ordering site runs and its monthly cost (about $15 to $40 on your Replit account). | Nothing is bought; the site is not online. | Your yes, and you set it up on your account with the steps given. |
| Q-57 | Echelon's papers for taking cards online (waiting for the salesman). | The site takes "pay at pickup" or "pay the driver" only. | With the papers: online card payment can be built and tested. |
| Q-61 | Which coupon codes may be used on the website? | Every active coupon works; the site never lists them. | Mark coupons "counter only", or switch coupons off online. |
| Q-74 (2f) | Lunch specials on the website and the phone agent? | Counter and staff phone orders only. | Yes: they are added there. |
| Q-70 | Should the website check the address against the delivery area? | No: the shop checks when the order comes in. | Yes: each new address is a small paid lookup (Q-68). |
| Q-68, Q-106 (c) | Mapbox: limit the key to your web address, use two keys (hub and browser), set a billing alert. | Not limited; the hub caps lookups at 60 a minute per terminal. | Five minutes on your Mapbox account. |
| Q-76 | A second order from the same phone number is refused; unanswered orders close by themselves. Right? | As described. | Each is a setting. |

## Can wait (nothing here stops the counter or the website)

| Q | The question | Until you answer |
|---|---|---|
| Q-97 | Does a delivered catering order keep the pizza's free ranch? | Yes. |
| Q-98 | Suggest existing customers by name while it is typed? | By phone only. |
| Q-99 | Counts in the recipe file (Bread, Pickle, Chips print `1.00`); "Garlic Bread w/cheese" has no menu item. | As built; you correct them under Recipes. |
| Q-100 | A second tap on a chosen specialty takes it off, on a whole pizza too. | Whole and halves. Say "halves only" if you prefer. |
| Q-103 | Typing a phone number from another country by hand. | Not possible; ten digits in the pattern. |
| Q-104 | The hub gives the full menu (coupon codes included) to any device on the shop network; a session token works from another device. | Left; terminals belong on a staff-only network. |
| Q-105 | The quote's two Epson TM-U220 kitchen printers are impact printers (R-108). | The kitchen stays on the printers already tested; one TM-U220 on the bench before trusting it. |
| Q-106 (a, b, d) | When an address cannot be located; estimated addresses well inside the area; driver and manager extras (one link per run, drive times, a lookup counter). | See Q-117 above; nothing else built. |
| Q-107 | Proposed screen touches, your taste: tinted half on a half-topping tile, larger photos, one band colour, softer banners, flatter tiles, a red-outline "Cancel item". | Not done. |
| R-117, R-118 | Customer credit after a customer is erased; "Mark kept" on a cancelled order that held credit. Both rare. | Documented; a fix would refuse the step while credit stands. |
| Q-41, Q-42, Q-46 | Phone agent: may orders skip the staff tap; a "Pause phone orders" switch; the largest order it may take. | Every order waits for a tap; no switch; $300 or 30 items. |
| Q-87 | Phone agent: extra on one half, a half topping on a Personal, Spanish size names. | The counter accepts both; the agent does not offer them. |
| Q-86 | The watch agent and a support line. | Step S0 only: faults stay in the shop. |
| Q-10 | Tips pooled; card fees out of tips? | No pooling; no fees taken out. |
| Q-52 | Do California privacy rules (CCPA) apply? (attorney or accountant) | Customer files kept until erased; caller details 90 days. |
| Q-63, Q-71, Q-77 | Defaults for reports, card settlement, the shift schedule, loyalty (off), old background jobs (kept). | Each in effect, listed under its number. |
| Q-76 | A cook stays signed in 12 hours; backups every 5 minutes for 48 hours; the back office signs out after 2 idle minutes. | As described. |
| Q-20 | Orders an hour on a Friday? | The load test assumed 60 and ran at five times that. |
| Q-13, Q-21, Q-25 | ProfitPlus and bookkeeping layouts; pay rates for the labor report. | As built; no labor cost until rates are entered. |
| Q-30, Q-51 | Free ranch counts; may the cashier change the Pizza Sandwich sauce? | As built; no sauce choice. |
| GitHub | Two automatic update requests (pull requests 3 and 4: the check's setup steps). | Left open. |

## Only the shop can settle these (no answer on paper will do)

- **The hub PC.** Install with the installer, restore a backup on it once, and run the Friday
  load test there: every timing so far is from a development machine.
- **Printers and cash drawers.** The shop's POSBANK A11 Prime printed over the network on the
  bench (23 November). Still to see on paper: the ticket layouts changed since then (half-and-half,
  pan weights, the driver receipt), USB, out-of-paper and cover-open as the printer reports them,
  and the drawer opening on Cash. An Epson TM-U220 from the quote needs the same bench test.
- **A shop terminal.** Pair the six terminals; look at every screen on one of them (checked so
  far in a browser at 1024 by 768, the size in the hardware quote).
- **The card terminals in an outage.** What the Echelon terminals do when the internet is down.
- **The network.** The hub's fixed address, a staff-only network for the terminals, and a spare
  hub ready with the same address.
- **People.** The first trained shift, a quiet night side by side with SelbySoft, then the pilot.

## Answered since 23 November (for the record)

- **Q-96:** "Do what is best": "Driver collects" on a delivery, "On hold" on pickup and dine-in.
- **Q-97:** free ranch only on the driver's receipt, under the wings or twists that earned it.
- **Q-101:** the screens are the quote's 15-inch 1024 by 768; every option fits without scrolling.
- **Q-102:** seven ingredient photos replaced; Sausage needs the shop's own photo.
- **Q-108 to Q-112:** customer credit is a way to pay, $100 usual limit (more with a manager's
  PIN), never expires, a PIN every time.
- **Q-115:** your SP-1 ingredient list is loaded on the practice hub (104 weights, pan its own);
  ten toppings remain (top of this page).
- The answers of 23 November (Q-88 to Q-95, Q-27, Q-06) are built and on `main`.
