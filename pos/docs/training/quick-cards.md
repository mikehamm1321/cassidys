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

**Pay**
- **Pay by card** / **Send & pay by card**: the customer taps the reader. Follow the screen.
  If it says **do not take cash**, don't: ask a manager.
- **Declined**: another card and **Present again**, or **Cancel payment** and take cash.
- **Reader busy with another payment**: wait, or **Cancel payment** and take cash.
- The red **Internet offline: cards unavailable, cash only** banner: cash only.

**The lights at the top**
- **Hub** red: orders are kept on this terminal and sent when it is back. Keep going.
- **Printer** red or amber: tell a manager. The kitchen still sees orders on its screen.
- **Internet** red: cash only. **Reader**: the card reader's state.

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
- **Card problems**: tap the Reader light → **Card payments** lists what needs you
  (card-payment-exceptions.md). **Check with Stripe** asks the card company and records the
  answer; **Cancel payment** cancels one that is stuck; **Release reader** frees a reader that
  shows no payment but keeps new payments waiting (it may ask you to press again after a
  time it shows).
- **Refund a card**: open the order → **Refund card** → the payment, All or Part of it, the
  reason → **Refund**. Your PIN approves a cashier's refund. "Sending" or "processing" finishes
  by itself: do not give cash and do not refund again.
- **Drivers**: POS → Drivers: starting bank, cash hand-in, card tips, settlement.
- **Admin** (`https://<hub>/admin/`): menu (86 an item, prices), Reports, Time clock,
  Customers (download or erase a customer's data on request).
- **Closing**: end-of-day.md. **Hub down / restore**: hub-failure.md, disaster-recovery.md.
