# Manager guide: the back office (M11-T05)

The back office runs in a browser at `https://<hub>/admin/`. Pair the computer once (**Pair**,
with a pairing code from `pnpm hub:pair`), then **Sign in** with your PIN. Checked against the
code on 2026-11-10.

You see only the tabs your role allows. Managers see every tab except **Pay rates** (and the
labor dollars in Reports), which are the owner's. Cashiers see only the menu tabs.

The POS itself (orders, payments, refunds, drivers, dispatch, the register) is on the quick
cards: docs/training/quick-cards.md.

---

## Editor

**What it is for:** the menu: items, sizes, prices, toppings, coupons, store hours.

1. Pick a section on the left: **Menu details**, **Tax categories**, **Categories**, **Items &
   sizes**, **Modifier groups**, **Toppings & modifiers**, **Combos**, **Coupons**, **Pricing
   policies**, **Time-based prices**, **Store hours**, **Delivery zones** (shown, not editable
   yet).
2. 86 an item for the day: in **Items & sizes** switch it to "Out of stock (86'd today)", then
   publish. Switch it back the same way.
3. Change a price, then go to **Changes** to publish it. A red number beside a section is a
   problem to fix before publishing.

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
3. Finish what "Before closing" lists, press **Close day**, tick "I reviewed the totals and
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
Staff cannot yet see the schedule on the POS (coming).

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

## Loyalty (coming)

The tab is in place but empty: loyalty points are being built and stay off until the owner sets
the rules.

## Settings (coming)

The tab is in place but empty: shop settings (such as delivery route suggestions) are being
built.

---

## Not in the back office

- **Pause website orders** is on the POS start screen and under **Orders** → **Web orders**.
- **Print manager** and the cash drawer setting are on the POS start screen (F10).
- Adding staff and their PINs has no screen yet; the developer does it until one exists.

## Staff (owner only)

What it is for: who can sign in, and as what.

- **Add a person**: name, role, and a PIN typed twice. They can sign in at once.
- **New PIN** when someone forgets theirs; **Change role** when their job changes.
- **Deactivate…** someone who leaves: they can no longer sign in; their orders and hours are kept. **Reactivate…** brings them back with a new PIN.

Cannot be done: deactivate yourself, change your own role, or leave the shop without an active owner. Only an owner can add an owner or change an owner's PIN.

## Settings

What it is for: the shop's own numbers, each section saved on its own.

- **Delivery route suggestions**: the shop's position, how many stops, how far apart, how long to wait.
- **Staffing suggestions**: orders one person handles in an hour, fewest people while open, weeks of history.
- **Elsewhere** says where the other settings live (Loyalty, AI calls, the POS order board for website orders).
