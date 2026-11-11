# Quick cards (M11-T05)

One card per job, to print and keep by the screen. The runbooks (docs/runbooks) cover what to do
when something goes wrong; these cover a normal shift.

---

## Cashier

**Sign in:** tap your name (or nothing), type your PIN. The POS signs you out after 2 minutes
without a tap.

**Take an order**
1. The order starts as **Pickup**. Tap **Delivery** on the ticket to change it (it asks for the
   customer and address).
2. **Pizza** (F1): tap the size (each size, then its Pan version). Then a specialty if any, then
   toppings. A topping tapped again moves to the left half, the right half, then off.
3. **Split**: Halves, Thirds or Quarters, then pick each section and its pizza. A **forced
   choice** (Pesto Chicken: Bacon or No bacon; sandwiches: side, cheese) shows alone in red until
   you answer it, also on a half.
4. **Minus** takes toppings off; **Extra** opens light / extra / on the side / a half.
5. **Next** (Enter) adds the item and starts the next one; **Cancel** (Esc) drops it.
6. Other tabs (Appetizers, Salads, Sandwiches, Beverages): tap the item, answer its choices, Next.
7. **Send to kitchen** (Ctrl+S) when the order is complete.

**Pay** (the POS never charges a card: cards go on the card terminal, as always)
- Paying now: **Send & pay** (Ctrl+S sends without paying). Paying at pickup: open the order
  from **Orders** (F9) and tap **Pay**.
- **Cash**: tap what the customer handed you (**Exact**, **$40.00**, or **Other amount**). The
  screen shows the **change due**. Then **Done** (Enter).
- **Credit**: charge the amount on the card terminal first, then tap **Credit**.
  Put the slip in the register.
- **Delivery orders** show **Credit** only: cash is collected by the driver. A card given over
  the phone is keyed into the card terminal, then **Credit**.
- "The hub did not answer … Try again": tap **Try again**. It cannot record twice.
- **Pressed the wrong one?** Open the order, tap **Payment**, **Undo this payment**, say what
  happened, **Yes, undo it** (a manager's PIN is asked). Then **Pay** again the right way.

**Web orders** (orders from the shop's website)
- The start screen says "1 web order is waiting to be accepted". Tap **Open web orders**, tap
  the order, **Open draft**. Look it over like any order.
- **Send to kitchen** accepts it: the website tells the customer, with the order number.
  **Discard** refuses it: the website tells them to call the shop.
- It is **not paid**: the customer pays at pickup. Use **Pay** then, as always.
- Nobody answers within 10 minutes: the POS hands the order back and the website tells the
  customer to call. So look at web orders soon.
- Too busy for web orders? **Orders** → **Web orders** → **Pause website orders**. The website
  then tells customers to call. **Resume** when you are ready.

**The register**
- It opens by itself when you record **Cash** or **Credit** at the register's terminal.
- **No sale** (on the start screen) opens it without a payment: making change, a till check.
  Every press is logged with your name. Cooks and drivers need a cashier's or manager's PIN.
- It did not open? Press **No sale** once more, or use the key. The POS never opens it later
  by itself. Tell a manager if the **Printer** light is red: the register opens through its
  printer.

**The lights at the top**
- **Hub** red: orders are kept on this terminal and sent when it is back. Keep going. Take
  payments as usual and record them (**Pay**) when the Hub light is green again.
- **Printer** red or amber: tell a manager. The kitchen still sees orders on its screen.
- **Internet** red: the POS keeps working.

**Find an order**: **Orders** (F9): open orders; tap one to open, edit or reprint.

---

## Kitchen

- Each new order appears as a ticket. **Start** when you begin, **Bump** when it is done.
- **Recall** brings back a bumped ticket.
- A **changed** order shows what changed (added, removed) in its own colour: make the change,
  then **Got it**.
- A cancelled order says **Stop making**.
- **All-day counts** show how many of each item are waiting.
- Paper tickets print as well when the station uses paper. A ticket marked **\*\* REPRINT \*\***
  is a copy, not a new order.
- The screen says **Hub unavailable · actions held** when it loses the hub: keep cooking from
  what you see; taps are sent when it is back.

---

## Driver

- Sign in on the driver phone with your PIN. **My run** shows your deliveries in order, each with
  **Navigate in Google Maps**. The manager sends the run out from the POS dispatch board.
- At each door: **Mark #N delivered**, then confirm.
- Can't deliver (no answer, wrong address): **Report problem with #N**, give the reason, confirm.
  The manager decides: **Retry authorized by manager** or **Cancelled by manager**.
- Back at the shop: **Return to shop**, then confirm. Cash goes to the manager at the end of the
  shift (**Ask a manager to record cash collection**).

---

## Manager

- **Approvals**: when the POS asks for a manager, type your PIN on the cashier's screen. It
  approves that one change only.
- **Printer problems**: tap the Printer light → Print manager. Uncertain ticket: look at the
  paper, then **It printed**, **Reprint with reason** or **Not needed** (printer-failure.md).
- **Card problems** are on the card terminal, not the POS: the POS only records Cash or
  Credit. A refund to a card is made on the card terminal.
- **Undo a payment** (order → **Payment** → **Undo this payment**): for the wrong button, a
  payment recorded by mistake, or money given back after a cancel. Your PIN approves a
  cashier's undo. It moves no money: it makes the POS say what happened. Not possible once
  the order is completed.
- **Refund after the order is done** (a complaint, a wrong item): give the cash from the
  register, or refund the card on the card terminal, then record it: **Orders** (F9) →
  **Done** → the order → **Payment** → **Record a refund**. Type the amount (or **All of
  it**), press what happened, **Record refund**. The sale stays sold; the daily close shows
  the refund. Only a manager's sign-in shows the button.
- **Drivers**: POS → Drivers: starting bank, cash hand-in, settlement. The screen shows the
  cash the driver owes and, beside it, the **credit card orders** (not owed).
- **Admin** (`https://<hub>/admin/`): menu (86 an item, prices), Reports, Time clock,
  Customers (download or erase a customer's data on request).
- **Closing**: end-of-day.md. **Hub down / restore**: hub-failure.md, disaster-recovery.md.
