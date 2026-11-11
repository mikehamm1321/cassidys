# Owner walkthrough: try everything by hand on the dev PC

Ten short scripts, about an hour in all. Do them in order: later scripts use what earlier ones
made. Each step says what to press (in **bold**, as on screen) and what you should see. If you
see something else, write down the script and step number and what you saw.

Checked against the code on 2026-11-10. Cards are never charged by the POS: at the shop they
go on the Echelon terminals, and here you only press **Credit** as if one had been charged.

---

## 0. Before you start (5 minutes)

1. Start the database, the hub and the screens as in docs/runbooks/try-it.md, sections 1 and
   2. You should see `"status":"ok"` at http://localhost:4000/v1/health.
2. For the website scripts (4, 5 and 6), also start the ordering service as in
   docs/specifications/ONLINE_ORDERING.md, "Running it on this PC". The hub key is any long
   secret (at least 32 characters), the same in `ORDERING_HUB_KEY` and `ONLINE_ORDERING_KEY`.
   Restart the hub after setting it.
3. Open four browser windows: the POS (http://localhost:5173), the back office
   (http://localhost:5174), the kitchen screen (http://localhost:5176) and the website
   (http://localhost:4100). Make the website window narrow, like a phone.
4. The dev PINs for the owner and a cashier are in docs/runbooks/try-it.md, section 2.

A real phone cannot reach the website on this PC: the phone test waits for the hosted site
(Q-58). A narrow window shows the same pages.

---

## 1. A counter order, paid cash, and one paid by credit (8 minutes)

1. On the POS, tap the cashier's name and type the cashier PIN. You see the start screen:
   **Delivery** (F5), **Pickup** (F6), **Dine-in** (F7), **Future** (F8).
2. Press **Pickup**. The order screen opens on the pizzas.
3. Tap a size, then a topping or two, then **Next** (Enter). The pizza is on the ticket on
   the right with a price.
4. Press **Send & pay**. The **Payment** sheet opens. The kitchen window shows a new ticket.
5. Under **Cash**, press **Exact** (the amount). You see "Change due $0.00", and **Done**.
   Press **Done**. You are back on the start screen.
6. Press **Pickup** again, add one item, **Next**, then **Send to kitchen**. Nothing is paid
   yet.
7. Press **Orders** (F9) at the top. Tap the second order, then **Edit order**, then **Pay**.
8. Under **Credit card**, press **Credit**. At the shop this is the moment after the Echelon
   terminal has charged the card. The order shows as paid.

---

## 2. A refund (5 minutes)

A refund needs a manager or the owner. The POS only records it: the money goes back from
the register or on the Echelon terminal.

1. **Sign out**, then sign in with the owner PIN.
2. **Orders** (F9). Tap the cash order from script 1. Press **Ready**, then **Picked up**,
   then **Complete**. (The kitchen's **Bump** may already have made it ready.)
3. Pick **Done** at the top of the board, tap the same order, then **Payment**.
4. Press **Record a refund**. Type a small amount, such as $1.00 (the "All of it" button would
   give back the whole payment), pick a reason such as **Quality**, then **Record refund**
   (with the amount).
5. You see the refund on the order. The sale stays sold; the daily close will show the
   refund (script 10).

---

## 3. A delivery with a driver (6 minutes)

The dev menu has no delivery area (waits for Q-06), so a delivery cannot be sent on this PC.
This script goes as far as it can.

1. On the start screen, press **Delivery**. Add a pizza, **Next**.
2. On the ticket press **Add customer**. Type a phone number. Press **New customer**, fill in
   a name and an address (**Add address**), **Save profile**, then **Use this customer**.
3. Press **Delivery details**. On this PC you should see "Delivery is not confirmed." with a
   reason, such as "Delivery areas need configuration. Ask a manager or choose pickup." That
   is correct here. Press **Change to pickup**, then
   **Discard** the order.
4. Back on the start screen, press **Driver shifts** (F4). Press **Clock in** beside a driver,
   type a starting bank, press **Start driver shift**. The driver shows as on shift.
5. Press **Cash collection and settlement** for that driver. You see what they owe (nothing
   yet) and, apart from it, the credit card orders they do not owe.
6. At the shop, with a delivery area set: the delivery is sent, **Dispatch** (F3) → pick the
   orders and the driver → **Review departure** → **Confirm departure**, and the driver sees
   it under **My run** on their phone (http://localhost:5177 here).

---

## 4. A web pickup order, and accepting it (8 minutes)

1. In the website window you see the menu and "Order online · pick up at the shop · pay at
   pickup". Tap a pizza, choose a size, press **Add to order** (with the price).
2. Press **View order** (it says "1 item"). Fill in **Name for the order** and **Mobile number**
   (any 10-digit US number). Leave "When do you want it?" on **As soon as possible**.
3. Press **Place order** (it shows the total "at pickup"). You see "Sending your order to the
   shop" or "The shop has your order", and "Waiting for the shop to confirm it."
4. On the POS, within a few seconds: **Web 1** appears at the top and two tones play. The
   start screen says "1 web order is waiting to be accepted."
5. Press **Web 1** (or **Open web orders**). Tap the order, then **Open draft**. A blue card
   says "Web order · NOT PAID" with the name and phone.
6. Press **Send to kitchen**. **Web 1** goes away. On the website you see "Order #N accepted"
   and "The shop is making it. Pay $X when you pick it up."
7. Optional: press **New order sound** on the start screen. It now says Off; a new web order
   shows **Web 1** but plays no tones. Press it again to turn it back On.

Not on this PC: hearing the tones over a busy kitchen. Try that at the shop.

---

## 5. Pausing the website (3 minutes)

1. On the POS: **Orders** (F9), then **Web orders** at the top. You see "The website is
   taking orders." and **Pause website orders**.
2. Press **Pause website orders**. You see "Website orders are PAUSED. The website tells
   customers to call." The start screen says the same.
3. Reload the website window. Within a few seconds it says "The shop is not taking online
   orders right now." and you cannot place an order.
4. Press **Resume website orders** (on the start screen or under **Web orders**). Reload the
   website: it takes orders again.

While you are on **Web orders**: you also see "Delivery orders from the website: off (pickup
only)." Leave it off: website delivery waits for a delivery area (Q-06).

---

## 6. A web order for later (5 minutes)

1. On the website, add an item and press **View order**.
2. Open "When do you want it?". You see **As soon as possible** and times while the shop is
   open, such as "Today 7:30 PM" or "Tomorrow 12:00 PM". Pick one.
3. Fill in a name and phone, **Place order**. The waiting page says "It is for" that time.
4. On the POS: **Web 1**, then the order, **Open draft**, **Send to kitchen**. On the order
   board it shows "for" the time and the date, with "Kitchen start:" a little earlier.
5. The website says the order is accepted and what time it is for.

At the counter the same thing is **Future** (F8): pick a date and time, **Start future
order**, take the order, **Send to kitchen**. Later orders are under **Orders** →
**Scheduled**.

---

## 7. Add an employee and sign in as them (5 minutes)

1. In the back office, sign in with the owner PIN. Open the **Staff** tab.
2. Press **Add a person**. Name: "Test Cashier". Role: Cashier. Type a new PIN twice (not
   one of the dev PINs). Press **Add person**. You see "Test Cashier was added. They can
   sign in with their PIN now." and the name in "Active staff".
3. On the POS, **Sign out**. Reload the page if the name does not show. Tap "Test Cashier"
   and type the new PIN. The top bar shows their name.
4. As this cashier, open **Orders**, **Done**, the order from script 2, then **Payment**:
   instead of **Record a refund** you see "A manager signs in to record a refund."

Keep this person for script 8. Afterwards, in **Staff**: **Deactivate…** beside them, then
**Deactivate Test Cashier**. They move to "Deactivated" and can no longer sign in.

---

## 8. Plan a week and see My shifts (7 minutes)

1. In the back office, open **Schedule**. Press **Next week →**.
2. In Test Cashier's row, press **+** on a day. Set **Start** and **End**, press **Save**. The
   shift shows in the row as a draft.
3. Press **Publish week**. If it lists warnings, read them, then **Publish anyway**. You see
   "Published. Staff can see this week."
4. Press **How busy is it usually?** below the week. You see a table per day: **Typical
   orders**, **Suggested**, **Planned**, **Short or over**. **Why these numbers?** gives the
   reasons. With little dev history the numbers are small; that is expected.
5. On the POS, sign in as Test Cashier and press **My shifts** at the top. You see "Next week"
   with the shift you planned. Press **Back**.

---

## 9. Settings and loyalty, a look only (3 minutes)

1. In the back office, open **Settings**. You see **Delivery route suggestions**, **Staffing
   suggestions** and **Elsewhere**. "Not saved yet: these are the defaults." is normal.
2. Open **Loyalty**. **Earn points** is unticked: loyalty stays off until you decide the
   rules (Q-63). Change nothing.

---

## 10. Close the day and enter a card batch (8 minutes)

Do this last. Closing today stops new orders, payments and **No sale** on this PC until the
next business day starts at 4 AM.

1. In the back office, open **Card settlement**. Press **Open** beside today's date.
2. Under "Enter the batch report", fill in Batch 1: a terminal name, a batch number, the
   sales count and sales total (use the Credit total from script 1). Leave the fees blank.
   Never type a card number: the screen refuses anything that looks like one.
3. Press **Save batches**. You see **Matched**, or **Differences** with each one listed.
4. Open **Daily close**. Press **Today at the shop**. Under "Payments recorded" compare
   **Cash**, **Credit** and **Online** with what you did; the refund from script 2 shows under
   "Money returned".
5. Finish anything "Before closing" lists (for example the open orders from scripts 4 and 6:
   mark them done or cancel them on the POS).
6. Press **Close day**, tick "I reviewed the totals and unfinished work.", then **Confirm and
   close day**. The day is closed with its totals and your name. It cannot be reopened.

Not on this PC: a real Echelon batch report and a bank deposit (Q-63), and printed tickets
(no printer here; the kitchen screen shows every order).
