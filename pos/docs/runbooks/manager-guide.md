# Manager guide: the back office (M11-T05)

The back office runs in a browser at `https://<hub>/admin/`. Pair the computer once (**Pair**,
with a pairing code from `pnpm hub:pair`), then **Sign in** with your PIN. Checked against the
code on 2026-11-11, after wave 5 (the "Sold out with one tap" paragraph included).

You see only the tabs your role allows. Managers see every tab except **Pay rates** (and the
labor dollars in Reports) and **Staff**, which are the owner's. Cashiers see only the menu
tabs.

The POS itself (orders, payments, refunds, drivers, dispatch, the register) is on the quick
cards: docs/training/quick-cards.md.

---

## Editor

**What it is for:** the menu: items, sizes, prices, toppings, coupons, store hours.

1. Pick a section on the left: **Menu details**, **Tax categories**, **Categories**, **Items &
   sizes**, **Recipes** (ounces on the kitchen ticket: see "Recipe amounts" below), **Modifier
   groups**, **Toppings & modifiers**, **Combos**, **Coupons**, **Pricing
   policies**, **Time-based prices**, **Store hours**, **Delivery** (the delivery area: see
   "Drawing the delivery area" below).
2. 86 an item for the day: in **Items & sizes** switch it to "Out of stock (86'd today)", then
   publish. Switch it back the same way.
3. Change a price, then go to **Changes** to publish it. A red number beside a section is a
   problem to fix before publishing.
4. **Store hours**: a row for each day, Sunday first. Switch a day to **Closed**, or set
   **Opens** and **Closes**; **Add another opening** is for a day with a break (lunch, then
   dinner). **Last order** and **Last delivery order** are the last times an order is taken
   that night. Outside the opening hours, and after the last order, the website and the phone
   agent take no orders; the counter still does, with a warning line on the order screen.
   The section points out a last order after closing, or on a closed day. Publish in
   **Changes** as for a price.
5. **Pricing policies** has "delivery fee is taxable": yes (the owner, 2026-11-23). A first
   delivery area starts with the $7.00 fee and the $25.00 order minimum.

**Drawing the delivery area.** Editor → **Delivery**. The map shows the shop and the area
in use; the 2-mile circle is a dashed line.

1. To start from the circle, press **Turn the circle into a shape**. It becomes a shape with
   a numbered handle on every corner, with the same fee and order minimum.
2. **Drag a corner** to where the shop really stops. Press a **+** on a side to add a corner
   there. To remove a corner, press **Delete** beside it in the list under the map.
3. For a second area with its own fee, press **Add a delivery shape**, then tap the map once
   for each corner, going around the area in order. The shape is saved when it has three
   corners. Set its **Name**, **Delivery fee** and **Order minimum for delivery**.
4. For a pocket or street the shop skips, press **Add a "we do not deliver here" shape** and
   tap its corners. It is cut out of every delivery shape. An address right on its edge is
   not delivered to, so draw it a little small rather than a little large.
5. Where two delivery shapes overlap, the one **higher in the list** is used. Change the
   order with **Move up** and **Move down**. This holds once the circle is off: while the
   circle is still in use beside a shape, an address inside both is refused, and the screen
   says so. Turn the radius off (lower on the page) to use only the shapes.
6. **In use / Switched off** keeps a shape without using it. **Delete shape** asks first.
7. Press **Save draft** often (a session that times out loses unsaved drawing), then
   publish the menu (**Changes**) to start using the new area. Nothing changes for the
   cashiers until then.

If the screen says "The lines of the shape would cross", the corner was put back: place the
corners in order around the area. If it says "Map not available", every shape can still be
read and changed as a list of corners (latitude and longitude); in Google Maps, right-click
a spot and click the numbers at the top to copy them. The simple circle is still there,
lower on the page; using it switches the drawn delivery shapes off without deleting them.

**Recipe amounts.** Editor → **Recipes**, or **Edit amounts** beside a pizza's specialty
recipe in **Items & sizes**. Pick the pizza (or **Build your own** for the base and the amount
of each added topping). There is one row per ingredient and one box per size the item has.

1. Type ounces in the boxes: `3`, `.75`, `10.5`. Leave a box empty for no amount. A wrong
   entry is named in red and **Save amounts** stays off until it is fixed.
2. Add an ingredient from **A topping from the menu**, or type a base one (Dough, Pizza
   Sauce, Cheese) in **Or a base ingredient by name**. **↑** and **↓** change the order it
   prints in; **Remove** takes a row out.
3. A note says when the pizza's specialty recipe has a topping with no amounts here (**Add
   row** adds it), or when amounts are set for a topping the recipe does not include.
   Nothing changes until you press something.
4. Press **Save amounts**. **Amounts are used on kitchen tickets as soon as you save. They are
   not part of the menu draft**: no Publish is needed, and Discard on the draft does not
   undo them. **Discard changes** puts back what was saved. Each save is on the audit log.
5. If it says "Someone else changed this recipe. Reload to see their changes.", what you
   typed is still on the screen: note it down, press **Reload**, and enter it again.

A new pizza must be published before its amounts can be saved. Loading the recipe file
again (`pnpm hub:setup recipes`) replaces every amount, including the ones changed here.

**Sold out with one tap.** On the POS order screen, a manager or the owner has an **86**
button. It opens the sheet "Sold out (86)" with every item of the menu; press **Sold out**
beside the item. The POS asks once, for example "Mark Combination sold out? It stops being
offered here, on the phone line and on the website." Press **Mark sold out**. Nothing else
from a half-finished menu edit is published. On that terminal the item's tile is greyed with
an "86" badge and cannot be added to an order. The other terminals update by themselves, with no
reload: they show the badge and refuse the item by name at **Send**. Menu changes you
publish reach every terminal the same way, and open website pages too. The website stops
offering it shortly after, while the shop's internet is up. To
bring it back: **86** again, then **Back in stock** beside the item (no question is asked).
Each change is on the audit log with your name and the time. Cashiers have no **86**
button: they tell a manager (Q-64). It does not work offline and is not saved for later:
try again when the Hub light is green. The editor's switch above does the same thing but
needs **Publish**.

**Cannot be undone:** nothing here reaches the POS until it is published.

## Changes

**What it is for:** checking what you changed against the live menu, and publishing.

1. Read the list of changes, section by section.
2. **Save draft** if you want to stop and come back.
3. Add a note (optional) and press **Publish version N**.

**Cannot be undone:** a published version stays in the history for good. To take a change
back, change it again and publish a new version.

## Versions

**What it is for:** the history of published menus.

1. See each version, when it was published and its note.
2. **View** one to read it (read only).
3. **← All versions** to go back.

**Cannot be undone:** nothing; this tab only reads.

## Reports

**What it is for:** sales by business date (the day runs to 4 AM).

1. Pick **Today**, **Yesterday**, **Last 7 days**, **This month**, or set From and To.
2. Read product mix, sales by hour, channels (Counter, Phone, AI phone, Web) and discounts;
   **Download CSV** for any of them.
3. **Download for ProfitPlus** (the items sold, for ProfitPlus) and **Download sales
   journal** (one entry per day for the bookkeeper). The owner also sees **Labor**.

**Cannot be undone:** nothing; this tab only reads.

## Daily close

**What it is for:** checking the day's money and saving the day's totals for good.

1. Pick the business date (or **Today at the shop**). Compare **Cash**, **Credit** and
   **Online** under "Payments recorded" with the cash and the card slips. Credit should match
   the Echelon terminals' batch report.
2. A completed counter payment recorded as the wrong kind: **Review recorded payments**, pick
   it, give a reason, record the right kind. This changes the record, not money.
3. **Tips by employee** (below the totals) shows, per person, the cash tips a driver
   declared, the card tips, the card tips paid out and the card tips still owed. **Download
   CSV** saves the same table. It shows only tips the POS recorded: tips added on the shop's
   card terminal are not in it. "Card tips not yet given to a driver" is tip money for orders
   not yet marked delivered.
4. Finish what "Before closing" lists, press **Close day**, tick "I reviewed the totals and
   unfinished work.", then **Confirm and close day**. If the answer is lost, **Retry this
   close**.

**Cannot be undone:** a closed day stays closed, with its totals and your name. Closing today
stops new orders, payments and **No sale** until the next business day starts. See
end-of-day.md.

## Time clock

**What it is for:** who worked when, this week and earlier, and the payroll file.

1. Pick the week (**This week** or the arrows) and open a person's **Shifts**.
2. **Fix** a punch or **Add a shift**, with a reason; add or remove breaks.
3. **Download payroll CSV** for the week.

**Cannot be undone:** every fix is kept with its reason and your name.

## Pay rates (owner only)

**What it is for:** each person's hourly rate, used for labor in Reports and payroll.

1. **New rate** beside a person.
2. Enter the rate, the start date and a reason.
3. **Save rate**. A mistake is fixed by entering the right rate for the same date: the newest
   entry wins.

**Cannot be undone:** rates are kept as a history; nothing is deleted.

## Customers

**What it is for:** a customer who asks what the shop keeps about them, or asks to be
forgotten.

1. Type the phone number and press **Find**.
2. **Download their data** to give them a copy.
3. **Erase customer…**, say why ("The customer asked" or "Our decision"), tick "I understand
   this cannot be undone", then **Erase** (their name).

**Cannot be undone:** erasing removes their name, phones, addresses and notes for good. Their
past orders stay for the books and show "Erased customer". Erase only on a real request.

## Schedule

**What it is for:** planning who works when, and showing it to staff.

1. Pick the week (**← Previous week**, **This week**, **Next week →**). Press **+** in a
   person's day to add a shift (start, end, job and note are optional extras); press a shift to
   change it or **Delete shift**.
2. **Can't work…** beside a name records times that person cannot work (every week, or one
   date).
3. Read the warnings (overlaps, someone who cannot work), then **Publish week**. With warnings
   it asks again: **Publish anyway** or **Cancel**.

**Cannot be undone:** once a week is published, a change to a shift shows to staff at once and
is kept on the change log. Planned hours are not paid hours: pay comes from the time clock.
Staff see their published shifts on the POS with **My shifts**.

**How busy is it usually?** (below the week) opens a table per day: each hour's **Typical
orders** from the same weekday in past weeks, the people that **Suggested**, the people
**Planned** (draft and published shifts), and **Short or over**. **Why these numbers?** shows
the reasons. It is a suggestion only: it never adds, changes or publishes a shift. Its numbers
come from the **Staffing suggestions** section in Settings. If the menu has no shop hours, it
says so and counts hours that usually have orders as open.

## Card settlement

**What it is for:** each night, comparing the Echelon terminals' batch reports and the bank
deposit with the Credit recorded on the POS.

1. Pick the dates, then **Open** (the date) on a day's row.
2. Type each terminal's totals from its batch report (**Add a terminal batch** for each
   terminal), then **Save batches**. Leave fees blank if you do not know them; they are never
   guessed. Totals only: never type a card number (the screen refuses anything that looks like
   one).
3. Read the result: **Matched**, or **Differences** with each one listed. Explain every
   difference (a forgotten Credit press, a card keyed twice, a refund).

**Cannot be undone:** a saved entry is never overwritten. **Save correction** needs a reason and
keeps the earlier entries under "Earlier entries". The file import accepts only a test format
until the shop has a sample of Echelon's real report.

## AI calls

**What it is for:** the orders the AI phone agent took, and what staff changed before sending
them to the kitchen.

1. Pick the dates. The counts show **Sent as taken**, **Sent with changes**, **Rejected**,
   **Cancelled by caller**, **Not sent yet**.
2. **Details** on a row shows what changed and, if kept, the call transcript (card, phone,
   email, address and other numbers removed before it was kept).
3. **Change** the transcript setting: **Keep call transcripts** and **Days to keep them (1 to
   90)**, then **Save**.

**Cannot be undone:** every time someone reads a transcript it is logged with their name.
Only the owner can switch transcripts on or keep them longer; callers must be told first. A
manager may switch them off or shorten the time.

## Loyalty

**What it is for:** loyalty points. Customers who joined earn points on completed orders; a
refund takes them back. Points cannot be spent yet. Loyalty is **off** until the owner
decides the rules (Q-63).

1. At the top: **Earn points** (on or off) and **Points per dollar** (1 to 100), then
   **Save**. Points count on the food after discounts, before tax, fees and tips; cents do
   not count.
2. Type a customer's **Phone** and press **Find**, then tap their name. You see their points,
   whether they are a member, and the history.
3. **Join (customer said yes)** or **Leave (stop earning)**. Only join someone who said yes.
4. A correction: type the **Points (+ or −)** and a **Reason**, then **Correct**.

**Cannot be undone:** every entry stays in the history. To take a correction back, enter the
opposite correction with a reason. Changing the setting or correcting points needs a manager
or the owner.

## Settings

**What it is for:** the shop's own numbers. Each section has its own **Save**.

1. **Delivery route suggestions**: **Suggest runs on the dispatch board** (on, or
   "Suggestions off"), the shop's **Latitude** and **Longitude** (blank: the centre of the
   delivery circle on the menu), **Most stops in one run** (1 to 3), **Farthest apart (km)**,
   **Longest wait for a partner (minutes)**.
2. **Staffing suggestions** (used by "How busy is it usually?" in Schedule): **Orders one
   person handles in an hour**, **Fewest people while open**, **Weeks of history**.
3. **Order texts**: a text to a web customer when a person at the shop accepts (sends) or
   cancels their order, only if they ticked "Text me when the shop accepts or cancels my
   order" on the website. It shows "Order texts are on." or "Order texts are off.". Only the
   owner can press **Switch texts on**; a manager can press **Switch texts off**. It is off
   until the owner has set up the text account (docs/runbooks/order-texts-setup.md). No text
   goes for an automatic refusal, and at most 3 go to one number in 24 hours.
4. **Elsewhere** lists the settings kept on other screens: Loyalty (the Loyalty tab), call
   transcripts (the AI calls tab), website orders and website delivery (the POS order
   board's Web orders list).

"Not saved yet: these are the defaults." means nobody has saved that section; the defaults
are in use. You see only the sections your role may change.

**Cannot be undone:** nothing is lost: save the old numbers again to go back. Every save is
on the audit log.

## Staff (owner only)

**What it is for:** who can sign in, and as what. Only the owner sees this tab.

1. **Add a person**: their name, a role, and a PIN (4 to 6 digits) typed twice, then **Add
   person**. They can sign in at once.
2. **New PIN** when someone forgets theirs: type it twice, **Save PIN**. Their old PIN stops
   working and they are signed out everywhere.
3. **Change role** when their job changes, then **Save role**. It applies from their next
   tap.
4. **Rename** fixes a name (a spelling, a new surname): type it, then **Save name**. Their
   PIN and role stay as they are.
5. **Deactivate…** someone who leaves, then **Deactivate** (their name) to confirm, or
   **Keep** (their name). They are signed out and their PIN stops working; their orders and
   hours are kept. Under "Deactivated", **Reactivate…** brings them back with a new PIN.

**Cannot be done:** deactivate yourself or change your own role (another owner does it), or
leave the shop without an active owner (the hub says "The shop needs at least one active
owner"). Only an owner can add an owner or change an owner's PIN, role or status.

## Activity

**What it is for:** who did what, and when. It is the shop's log: refunds, voids, menu
changes, settings and more, newest first. Managers and the owner see this tab.

1. Pick **From** and **To** (business dates), and if you like **What** (a kind of action),
   **Who** (a person) and **About** (the order or other item).
2. Press **Search**. The list shows 50 at a time.
3. Press **Details** on a row to see what was recorded for that entry, such as the old and
   new values.

Staff, PIN and role entries are shown to the owner only. A manager does not see them, and
the **What** list leaves them out.

**Cannot be undone:** nothing. The tab only reads the log; it changes nothing.

## Support

**What it is for:** what went wrong on the shop's screens (a crash, a freeze, a screen gone
quiet) and what the hub's monitor found. Managers and the owner see this tab (under Shop). At
the top it says how many problems are new ("2 new"). Added with support step S0 (2026-11-16).

1. **Open** shows what still needs someone, **All** the fixed ones too. Each line says what
   happened ("The order screen crashed"), how often and where ("3 times today on Counter 1"),
   and its state: **New**, **Seen by …**, **Fixed by …** or **Cleared by itself**. With nothing
   wrong: "Nothing needs attention. The screens and the hub have reported no problems."
2. Do what [support-tab.md](support-tab.md) says for that kind of line. A crash: press
   **Reload** on that screen, the order is kept. "A screen has stopped checking in": go and
   look at it.
3. Press the line, then **Mark as seen** when you have dealt with it but it could come back,
   or **Mark as fixed** when the cause is gone. "Note (optional): what was done": a few words
   ("reloaded the terminal"), never a customer's name or number. Your name and the note are
   kept in the problem's own history.
4. **For the developer** (folded) is the technical detail: leave it for the developer.

Look at it at opening and at closing. A fixed problem that happens again comes back as **New**
by itself. Lines from the hub's monitor go to **Cleared by itself** when the problem goes
away. The tab holds no customer data.

**Cannot be undone:** nothing to undo. The tab only records and shows: it cannot restart,
reload or change anything at the shop.

---

## Not in the back office

- **Pause website orders** and **Take website delivery** are on the POS, under **Orders** →
  **Web orders**. While the website is paused, the start screen says so and offers **Resume
  website orders**. Only a manager can switch website delivery on or off.
- **Order texts** ("Text me when the shop accepts or cancels my order" on the website) have
  their own section in **Settings**: see "Order texts" there. They are off until the owner
  switches them on.
- **Print manager** and the cash drawer setting are on the POS start screen (F10).
- **New order sound** (on or off, per terminal) is on the POS start screen.
- **My shifts** is in the POS header: each person sees their own published shifts.
