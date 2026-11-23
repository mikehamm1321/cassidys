# Owner walkthrough: try everything by hand on the dev PC

Ten short scripts and four more (9a sold out, 9b split payment, 9c Receipt, 9d Activity), about an hour and a quarter in all. Do them in order: later scripts use what earlier ones
made. Each step says what to press (in **bold**, as on screen) and what you should see. If you
see something else, write down the script and step number and what you saw.

Checked against the code on 2026-11-11, after wave 5. Cards are never charged by the POS: at the shop they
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

The menu delivers within 2 miles of the shop ($7.00 fee, $25.00 minimum; owner, 2026-11-23). A practice database loaded before that date has no delivery area until the menu update is run.
This script goes as far as it can.

1. On the start screen, press **Delivery**. Add a pizza, **Next**.
2. On the ticket press **Add customer**. Type a phone number. Press **New customer**, fill in
   a name and an address (**Add address**), **Save profile**, then **Use this customer**.
3. Press **Delivery details**. On this PC you should see "Delivery is not confirmed." with a
   reason, such as "Delivery areas need configuration. Ask a manager or choose pickup." That
   is correct here. Press **Change to pickup**, then
   **Discard** the order.
4. Back on the start screen, press **Driver shifts** (F4). Press **Start driver shift: (name)**
   beside a driver, type a starting bank, press **Start driver shift**. The driver shows as on shift.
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
only)." Leave it off: website delivery is the owner's switch to turn on (the menu has the 2-mile area since 2026-11-23).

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

5. Back in **Staff**, press **Rename** beside "Test Cashier". Change the name a little, press
   **Save name**. You see "Test Cashier is now called …" and the new name in the list. Their
   PIN and role stay the same.
6. Look at your own row: there is no **Deactivate…** or **Change role** for yourself. Another
   owner does that. The hub also refuses to leave the shop without an active owner ("The
   shop needs at least one active owner"). You cannot see that message with one owner, so
   there is nothing to try here.

Keep this person for script 8. Afterwards, in **Staff**: **Deactivate…** beside them, then
**Deactivate** and their name. They move to "Deactivated" and can no longer sign in.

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

## 9a. Mark an item sold out with one tap (3 minutes)

You need an owner or manager sign-in: a cashier does not have this button (Q-64).

1. On the POS, signed in as the owner, press **Pickup** and open the order screen.
2. Press **86**. The sheet "Sold out (86)" lists every item. Press **Sold out** beside one
   item. The POS asks, for example, "Mark Combination sold out? It stops being offered here,
   on the phone line and on the website." Press **Mark sold out**, then **Close**.
3. The item's tile is greyed with an "86" badge, and tapping it adds nothing. Reload the
   website window a little later: the item is no longer offered.
4. Press **86** again and **Back in stock** beside the item (no question this time). The
   item is normal again, here and on the website.
5. Sign in as the cashier: there is no **86** button.

---

## 9b. Pay one order in two parts, and Partly paid (5 minutes)

1. On the POS, press **Pickup**, add a pizza, **Next**, then **Send & pay**. The **Payment**
   sheet opens.
2. Press **Split**, then **2 ways**. You see **Part 1 of 2** and the amount for this part.
3. Under **Cash**, press **Exact**. Then press **Next payment**. The sheet shows **Still due**
   with the rest.
4. Press **Close**. Press **Orders** (F9) and find the order: it says **Partly paid** beside
   it. Tap it: the sheet says **Partly paid** too.
5. Tap **Pay**. The screen shows only what is left. Under **Credit card**, press **Credit**.
   You see that the order is paid in full. Back on **Orders**, **Partly paid** is gone.

## 9c. The Receipt button (3 minutes)

At the shop, press it with the printer on. On this PC there may be no printer: then the
screen tells you so, which is also worth seeing.

1. Press **Orders** (F9) and tap the order from script 9b. In its sheet, press **Receipt**.
   You see "Receipt sent to the printer." and the printer's name, or "No receipt printed" and
   the reason. It uses the printer this terminal's cash drawer is set to (**Print manager**,
   **Set as this terminal's cash drawer**).
2. Press **Receipt** a second time. The copy that comes out is marked REPRINT.
3. Open the order's **Payment** sheet: the **Receipt** button is there too.
4. Ask yourself: do you want the receipt to print by itself when an order is paid in full?
   It is off. Turning it on is the hub setting `RECEIPT_AUTO_PRINT` (set to `on`, then restart
   the hub). Tell me your choice.

## 9d. Activity: who did what (3 minutes)

1. In the back office, signed in as the owner, open **Activity**. You see the newest actions
   first.
2. Pick today's date in **From** and **To**, then press **Search**. You should see the refund
   from script 2 and the 86 and 86 back from script 9a.
3. Press **Details** on a row: you see what was recorded. Press **Close** to hide it.
4. Open **What** and look for the staff changes (from script 7). Only you see them: sign in
   as a manager and they are not listed.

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
   "Money returned". Below, **Tips by employee** shows "No tips recorded for" the date, since
   no driver declared a tip here. It lists only tips the POS recorded, not tips added on the
   card terminal.
5. Finish anything "Before closing" lists (for example the open orders from scripts 4 and 6:
   mark them done or cancel them on the POS).
6. Press **Close day**, tick "I reviewed the totals and unfinished work.", then **Confirm and
   close day**. The day is closed with its totals and your name. It cannot be reopened.

Not on this PC: a real Echelon batch report and a bank deposit (Q-63), and printed tickets
(no printer here; the kitchen screen shows every order).

---

## What is built but switched off

**Order texts: built, off, provider chosen (Twilio), waiting for your account.** On the
website a customer can tick "Text me when the shop accepts or cancels my order" and get one
text about that order ("order #41 is in", or "sorry, we could not take your order"). A text
goes only when a person at the shop accepts (sends) or cancels the order, never when the
hub refuses one by itself, and at most 3 texts go to one number in 24 hours. The switch is
built: the **Order texts** section in the back office **Settings** tab, and only you, the
owner, can switch it on. It is off. The box does not show on the website until it is on and
the text account is connected. This is what is left, and only you can do it (Q-65):

1. Create a Twilio account in the shop's name and add a payment method. Cost: a local number
   is about a dollar a month and each text is under a cent, plus the one-time and monthly
   fees for business texting registration.
2. Register the shop with the phone carriers for business texting (order notices to customers
   who asked). Without it carriers block the texts. It takes days to a few weeks, so start
   first.
3. Buy one local number. Put the account id, an API key and the number on the hub in its own
   secrets file. Never in the repository, an email or a chat.

What it means for customers: their phone numbers go to Twilio. Only a customer who ticks the
box gets a text, only about their order, never marketing. The text holds the order number, the
amount and the shop's name and phone, no name or address. Numbers and texts are deleted after
30 days (docs/security/PRIVACY.md, "Order texts"). The steps are in
docs/runbooks/order-texts-setup.md. Nothing is sent until you have done them and pressed
**Switch texts on**.

**Also switched off:** loyalty points (script 9), website delivery (script 5), call
transcripts, and the Stripe card reader code (the POS never charges cards).

**Postponed:** the self-ordering kiosk (Q-66). It is not part of go-live and not being built.

---

## Questions still waiting for you

Open ones only, by number. Each has a default that is in use, so none stops the building.
Details are in docs/OPEN_QUESTIONS.md.

- **Before go-live:** the delivery area (Q-69; the hours, Q-27, and the delivery fee, minimum
  and tax, Q-06, are answered); Q-17 any service
  fee; Q-26, Q-28, Q-29 and Q-51 last menu prices and builds; Q-08 hardware list and Q-16
  kitchen stations; Q-40 register float and counted close; Q-10 tips; Q-07 which actions need
  a manager PIN; Q-19 and Q-58 where the off-site backup and the website run, and the monthly
  cost; Q-11 what SelbySoft can export; Q-57 Echelon's online payment documents (only for card
  payment online); Q-23 who reviews payment code.
- **Can wait until after go-live:** Q-41, Q-42 and Q-46 limits on AI phone orders; Q-44 and
  Q-43 (parts 2 and 3) small schedule, ticket and screen choices; Q-61 which coupon codes work
  online; Q-63 the loyalty rules, call transcripts, schedule defaults and what a real Echelon
  batch report looks like; Q-33 kitchen timing; Q-34 address lookup provider; Q-12 the phone
  agent's setup; Q-09 card payments when the internet is down; Q-20 busy-hour numbers; Q-21
  the bookkeeper's system and account names; Q-30, Q-31, Q-32 menu details; Q-05 coupon
  stacking; Q-04 substitutions; Q-13 a sample ProfitPlus file; Q-14 and Q-15 when the business
  day ends and whether order numbers reset daily (4 AM and daily are in use); Q-01 tax
  exemptions and rounding (ask the accountant); Q-25 pay rates; Q-52 how long to keep
  customer data.
- **Your steps for order texts:** the three above (Q-65).
- **Parked by you:** Q-55 how the shop handles money on SP-1 today.
