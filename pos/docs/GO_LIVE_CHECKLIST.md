# Go-live checklist (M10-T10)

From "built and tested" to "the shop runs on it". Every box is ticked by a person, with the
date. Checked against the code on 2026-11-11 (after wave 4: Staff tab with rename and the
last-owner lock, Settings, loyalty, staffing suggestions, My shifts, website delivery and
orders for later, the order marker and sound, tips by employee, order texts with their
switch in Settings, off), and again after the Receipt button, split payments, the Activity tab
and the installable website.
The one-tap "Sold out" line (the **86** button) was checked against the merged code the same
day. The self-ordering kiosk is postponed (Q-66) and is not on this list.

Each step is marked:

- **ready**: the software for it is built; a person only has to do it and tick it.
- **needs the shop**: it can only be done at the shop, on the shop's own PCs and hardware.
- **waits for Q-xx**: an owner answer in docs/OPEN_QUESTIONS.md is needed first.
- **not built yet**: the software is missing; the task named is where it gets built.

**Only the owner** does these, nothing here does them by itself: live keys and real money,
the install at the shop, spending (hosting, a domain, a backup service), importing real
customer data, and deleting real customer data.

Run it top to bottom. The pilot (section 9) starts only when sections 1 to 8 are done.

## 1. Owner answers that go-live needs

Without these the POS runs on placeholders that must never reach a customer.

- [x] **Q-27** store hours (orders for later, the AI phone agent and the website use them).
      *answered 2026-11-23 and in the shop's menu file; `pnpm hub:setup menu` loads it on
      the shop's hub (hub-install runbook)*
- [ ] **Q-06** delivery fee, minimum and tax are answered (2026-11-14, 2026-11-23); the
      delivery area is not (Q-69: counter delivery and website delivery both need one on
      the menu); **Q-17** any service fee or surcharge.
      *the 2-mile circle is in the shop's menu (owner, 2026-11-23: adjust later); waits for Q-17*
- [ ] **Q-26, Q-28, Q-29, Q-51** the last menu prices and builds (heart pizza, slice, pan
      specialties, sandwich extras, beer and wine). *waits for these*
- [ ] **Q-08** the hardware list (terminals, printers with exact models, cash drawers) and
      **Q-16** which kitchen station gets what. *waits for Q-08, Q-16*
- [ ] **Q-40** whether the register gets a starting float and a counted close; **Q-10** tips.
      Until then the daily close shows the cash recorded, not a count. *waits for Q-40, Q-10*
- [ ] **Q-07** which actions need a manager's PIN (the defaults are in use). *waits for Q-07*
- [ ] **Q-19** where the nightly off-site backup goes, and its budget. *waits for Q-19*
- [ ] **Q-11** what SelbySoft can export (customers and addresses). *waits for Q-11*
- [ ] **Q-57** Echelon's online payment documents and test account (only needed for card
      payment online; pay at pickup works without it). *waits for Q-57*
- [ ] **Q-23** who reviews payment code before online card payment goes live. *waits for Q-23*
- Can wait until after go-live: Q-44 schedule details (defaults in use), Q-61 online coupon
  codes, Q-63 loyalty rules (loyalty is off).

## 2. The hub (docs/runbooks/hub-install.md)

- [ ] Hub PC set up: Windows updated, BitLocker on, the shop network set to Private.
      *needs the shop*
- [ ] Node.js (the major in `.node-version`), Git, PostgreSQL (Windows service), the database
      and its user, `.env`. The installer adds pnpm and `PG_BIN` itself.
      *needs the shop*
- [ ] `scripts\hub\install.ps1` dry run clean, then `-Apply`; the root fingerprint written
      down. *needs the shop*
- [ ] `pnpm hub:setup location`, `pnpm hub:setup owner` (the owner types their own PIN),
      `pnpm hub:setup printers --file <printers.json>`. *needs the shop; printers wait for Q-08*
- [ ] PC restarted once: `https://localhost/v1/health` answers; the tasks **CassidysPOS Hub**
      and **CassidysPOS Printing** are running; `pnpm hub:monitor -- --test-alert` reaches the
      owner's phone (monitoring.md). *needs the shop*
- [ ] Spare plan: where the spare PC is, and the disaster-recovery runbook read. *needs the shop*

## 3. Backups and the restore drill (docs/runbooks/backup-restore.md)

- [ ] `pnpm db:backup-status` shows a fresh backup an hour after the install. *needs the shop*
- [ ] One restore drill passed: `pnpm db:restore-drill`, with the time it took written down.
      *needs the shop*
- [ ] The off-site copy (`pnpm db:offsite`) to the place the owner chose. *waits for Q-19*
- [ ] The ordering website's own database is backed up by its host, or the owner accepts that
      it is rebuilt from the hub (it holds only the menu and orders not yet taken, ADR-0015).
      *waits for Q-58*

## 4. Terminals, kitchen screens, printers and the register

- [ ] Each Windows terminal: `trust-hub.ps1 -Thumbprint <fingerprint> -Apply`, then
      `https://<hub>/pos/` opens with no certificate warning, then paired (`pnpm hub:pair`).
      *needs the shop*
- [ ] Kitchen screens at `https://<hub>/kds/`; driver phones at `https://<hub>/driver/`;
      the back office at `https://<hub>/admin/`. *needs the shop*
- [ ] Each printer: a test print from the **Print manager**; a real order prints on the right
      station; pull the network cable once and see the alert and the recovery.
      *waits for Q-08, needs the shop*
- [ ] The register: on the shop's exact printer model the drawer opens (Q-08). At the
      register's terminal a manager opens **Print manager** and presses **Set as this
      terminal's cash drawer** on that printer. Then **No sale** on the start screen opens it,
      and recording **Cash** or **Credit** opens it. A terminal with no drawer set shows no
      **No sale** button. *waits for Q-08, needs the shop*
- [ ] **Support tab** (support step S0, docs/runbooks/support-tab.md): an error planted on one
      terminal shows up in the back office **Support** tab within a minute, with that
      terminal's name and "Once today"; planted again, the same line counts 2. Then **Mark as
      fixed** with a note. A planted uncaught error is the simplest: the steps are in "Trying
      it on a development hub", docs/specifications/SUPPORT_AGENTS.md (the browser's developer
      console, F12). *ready; needs the shop*
- [ ] **A kitchen screen switched off without closing**: pull its power (or end its browser in
      Task Manager). Within three to four minutes (two minutes quiet, then two monitor runs in a
      row) the owner's phone gets the monitor's warning and the **Support** tab shows "A screen
      has stopped checking in" naming it; switch it back on and the phone gets the all-clear
      and the line shows **Cleared by itself**. A screen whose page is closed normally does not
      alert. *ready; needs the shop*

## 5. People and data

- [ ] The menu: every price checked by the owner against the printed menu in the back office
      (**Editor**, **Changes**, then **Publish version N**). 86 an item (in **Items & sizes**,
      switch it to "Out of stock (86'd today)"), publish, and bring it back. *waits for section 1*
- [ ] **Sold out with one tap**: signed in as a manager or the owner, press **86** on the POS
      order screen, press **Sold out** beside one item and confirm with **Mark sold out**; its
      tile is greyed with an "86" badge on that terminal and, without a reload, on the other
      terminals too; another terminal refuses it by name at **Send**, and the website stops
      offering it shortly after, also without a reload. Then **86** again and
      **Back in stock**. A cashier has no **86** button (Q-64). *waits for section 1*
- [ ] Twenty real orders from SP-1 tickets entered on the new POS: same totals, same tax,
      kitchen tickets the cooks read without asking. The owner signs off. *needs the shop*
- [ ] Staff: every employee with their own PIN and role (Cashier, Cook, Driver, Manager,
      Owner). The owner adds them in the back office **Staff** tab: **Add a person**, name,
      role, the PIN typed twice, **Add person**. Each one signs in once on a POS with their
      PIN. A wrong name: **Rename**, **Save name**. Someone who has left: **Deactivate…**. The
      last active owner cannot be deactivated or given another role. Only an owner sees this
      tab. *ready*
- [ ] Settings tab, **Staffing suggestions**: the shop's own numbers (orders one person
      handles in an hour, fewest people while open), then **Save**. The defaults work until
      then. *ready*
- [ ] Settings tab, **Delivery route suggestions**: the shop's latitude and longitude (or
      leave blank to use the centre of the delivery circle), switch on or off, **Save**.
      Suggestions need addresses with a map position, so few show until address lookup exists.
      *ready; useful after Q-06*
- [ ] Loyalty points stay off (**Earn points** unticked in the **Loyalty** tab) until the owner
      decides what points are worth and what they buy. Points cannot be spent yet.
      *waits for Q-63*
- [ ] Activity tab (back office, owner and managers): search the log by date, action and
      person, open one entry; a manager does not see staff, PIN or role entries, the owner
      does. *ready*
- [ ] Customers from SelbySoft brought in, checked on ten known customers. Importing real
      customer data is the owner's step. *waits for Q-11; import M5-T11 not built yet*
- [ ] Privacy: `PRIVACY_REGISTER_FILE` set on the hub; a test customer found, downloaded and
      erased in the back office **Customers** tab (PRIVACY.md). Erasing a real customer is
      the owner's or a manager's decision, on request only. *ready*

## 6. Money at the counter and on the road (ADR-0014: Echelon stays)

**The POS charges no cards.** Cards are charged on the shop's own Echelon terminals, as
today. The POS records how an order was paid: **Cash** or **Credit**. It never sees a card
number. (The old Stripe reader code is in the program and switched off: `CARD_PAYMENTS=off`,
the default. Nothing to switch on.)

- [ ] `CARD_PAYMENTS` is `off` on the hub: the header shows lights for Hub, Internet and
      Printer, and no Reader light. *ready*
- [ ] Every cashier has rung one test order as **Cash** and one as **Credit**. *ready*
- [ ] A split payment taken once: an order paid part **Cash**, part **Credit** (payment
      screen → **Split**). Until the rest is paid, the order board (**Orders**) shows **Partly
      paid** beside it; after the last part it does not. *ready*
- [ ] The **Receipt** button pressed once on the payment record sheet and once on an order's
      sheet in **Orders**: the customer receipt prints on the printer this terminal's cash
      drawer is set to. A second press prints a copy marked REPRINT. *ready; needs the shop*
- [ ] Receipt auto-print decided: the hub setting `RECEIPT_AUTO_PRINT` is on by default (owner's
      note 13, 2026-11-25): the receipt prints by itself, once, when a payment settles the
      order. Set it to `off` in the hub's `.env` and restart the hub, and the cashier presses
      **Receipt** instead. The owner picks one and writes down which. *ready*
- [ ] A wrong button fixed once: order → **Payment** → **Undo this payment** → **Wrong
      button** → **Yes, undo it**, then **Pay** the right way. *ready*
- [ ] A refund recorded once on a completed order: **Orders** → **Done** → the order →
      **Payment** → **Record a refund**. The money itself goes back from the register or on
      the Echelon terminal. *ready*
- [ ] A driver shift run once: **Driver shifts** → **Clock in** with a starting bank →
      **Dispatch** → a run → **Cash collection and settlement**: the screen shows the cash to
      hand in and, apart from it, the credit card orders the driver does not owe. *ready*
      (There is no printed settlement slip yet; the totals are on screen.)

## 7. Closing the day and the card terminals' batch

- [ ] One full close in the back office **Daily close** tab: pick the business date, compare
      **Cash**, **Credit** and **Online**, look at **Tips by employee** (only tips the POS
      recorded; tips added on the card terminal are not in it), finish what "Before closing" lists, press **Close
      day**, tick "I reviewed the totals and unfinished work.", then **Confirm and close day**.
      A closed day cannot be reopened. *ready*
- [ ] One evening's batch report from each Echelon terminal typed into the **Card
      settlement** tab (**Open** (the date), **Save batches**), and every difference it lists
      explained. Typing the totals works now. Importing the real Echelon file waits for a sample
      report (*waits for Q-63*); the file import accepts only the test format today.
- [ ] The bank deposit and the fees added once they are known (fees are never guessed).
      *waits for Q-63*

## 8. Orders that do not come from the counter

**Web orders (ADR-0015).** A hosted ordering service is the only part on the internet. The hub
calls out to it; nothing calls in. Customers order for **pickup and pay at pickup**, or, once
a manager switches it on, for **delivery and pay the driver**. They can ask for as soon as
possible or a later time. Card payment online is not built (M8-T05, waits for Q-57).

- [ ] The ordering service and the website deployed on the owner's Replit account (always-on),
      with the hub key and status secret as Replit Secrets
      (docs/runbooks/online-ordering-deploy.md). This is the owner's spending.
      *waits for Q-58*
- [ ] On the hub: `ONLINE_ORDERING_URL` (https) and `ONLINE_ORDERING_KEY` set together, hub
      restarted. *waits for Q-58*
- [ ] A test order placed on the website shows on the POS start screen as "1 web order is
      waiting to be accepted"; **Open web orders**, open it, **Send to kitchen**; the website
      then shows it accepted with its number. *ready on this PC; needs the live site*
- [ ] A web order nobody answers: after 10 minutes untouched (20 at most) the hub hands it
      back and the website tells the customer to call. Seen once in the pilot. *ready*
- [ ] **Pause website orders** (**Orders** → **Web orders**) and **Resume website orders**
      tried once. While paused the start screen says so and offers **Resume website orders**.
      *ready*
- [ ] A web order for a later time: on the website, "When do you want it?" → a time; on the
      POS the order shows "for" that time and its kitchen start time on the order board.
      *ready on this PC; needs the live site*
- [ ] The order marker: a new web or AI order shows **Web 1** or **AI 1** in the POS header
      on every screen, with a two-tone sound, again every two minutes while it waits. Each
      terminal has its own **New order sound** switch on the start screen. *ready*; **needs
      the shop**: nobody has heard the sound on a real terminal yet. Stand at each terminal
      during a test order, with the shop's usual noise, and check it can be heard.
- [ ] Website delivery: off until a manager presses **Take website delivery** (**Orders** →
      **Web orders**). The website offers delivery only while it is on and the menu has a
      delivery area. One test delivery: staff attach the customer and a saved address
      (**Add customer**) before **Send to kitchen**; a total above the website's quote shows
      "The website quoted … The total is now …: call the customer before sending."
      *the menu has the 2-mile area since 2026-11-23; needs the live site*
- [ ] The ordering website installed on a phone's home screen once (the browser's add to home
      screen choice); it opens like an app. *ready on this PC; needs the live site*
- [ ] Hub silent: stop the hub; within about a minute the website says "We cannot reach the
      shop right now, so we are not taking online orders." Start it again and the website
      takes orders. *ready*
- [ ] **Order texts** ("Text me when the shop accepts or cancels my order"): the Twilio
      connection and the **Order texts** switch in the back office **Settings** tab are built.
      The switch is off, and only the owner can switch it on. Follow
      `docs/runbooks/order-texts-setup.md`: the owner opens the Twilio account, registers the
      shop for US business texting (days to weeks; start first), buys a number, puts the
      `TWILIO_*` settings on the hub's own `.env` (never in the repository or a chat) and
      switches order texts on in **Settings**. Then one test text to the owner's own phone.
      The rule: a text goes only when a person at the shop accepts (sends) or cancels a web
      order, never for an automatic refusal, and at most 3 texts go to one number in 24
      hours. Customers' numbers go to Twilio: `docs/security/PRIVACY.md` says what.
      *waits for the owner's Twilio account and registration*
- [ ] **Card payment online** (only if the owner wants it): Echelon's hosted payment page in
      test mode first; Echelon's PCI self-assessment with the accountant; live credentials
      stored only on the hosted service, never in chat, email or the repository; payment code
      reviewed by the person named in Q-23; one $1.00 order with the owner's own card, then
      refunded. *not built yet (M8-T05); waits for Q-57, Q-23*

**AI phone orders.** The phone agent lives in its own project and sends orders to the hub.
They never go to the kitchen by themselves: staff check and send each one.

- [ ] An integration key made for the agent with `pnpm hub:key create`, stored only where the
      agent runs. *needs the shop; waits for Q-12*
- [ ] A test call: the POS shows "1 AI phone order is waiting for a check"; **Open AI orders**,
      open it, check it, **Send to kitchen**. *waits for Q-12*
- [ ] The owner decides whether call transcripts are kept. They are off by default; only the
      owner can switch them on (back office **AI calls** tab), and callers must be told first.
      *waits for Q-63*
- [ ] Q-41 (never without a staff tap, the default), Q-42 (pause phone orders), Q-46 (limits).
      *waits for Q-41, Q-42, Q-46*

**Shift planning.** The back office **Schedule** tab plans the week and publishes it.

- [ ] Next week's shifts entered and **Publish week** pressed. *ready*
- [ ] **How busy is it usually?** (in the Schedule tab) opened once and compared with what the
      managers know. It only suggests; it never adds a shift. Its numbers mean more after a
      few weeks of real orders. *ready*
- [ ] Each person presses **My shifts** in the POS header and sees their published shifts.
      *ready*

## 9. Pilot and cutover (M11)

- [ ] Shadow shifts: slow shifts entered on both SP-1 and the new POS; daily totals compared.
      *needs the shop*
- [ ] Speed: the same ten orders on SP-1 and the new POS, timed (the owner's priority).
      *needs the shop*
- [ ] The owner has followed the walkthrough (docs/runbooks/owner-walkthrough.md) on the dev
      PC once, and noted anything that did not match. *ready*
- [ ] Training: the quick cards (docs/training/quick-cards.md) read by every employee, the
      manager guide (docs/runbooks/manager-guide.md) and the runbooks by every shift lead.
      *ready*
- [ ] The cutover plan (docs/runbooks/cutover-plan.md) read by the owner and every shift lead:
      its stages, the cutover day and the way back. *ready*
- [ ] Pilot window agreed (for example weekday lunch, pickup only); SP-1 stays ready to take
      over within minutes. *needs the shop*
- [ ] **Rollback rule** written down before the pilot: go back to SP-1 when orders cannot be
      taken or printed for 5 minutes, or totals disagree. Going back for web orders: **Pause
      website orders**; the website tells customers to call. *ready*
- [ ] Cutover date; SP-1 data frozen and exported; daily comparison for four weeks.
      *needs the shop*

## 10. The first day

- [ ] Before opening: Hub light green on every terminal, a test print on every station, the
      Internet light green, `pnpm db:backup-status` fresh, the website taking orders (or
      paused on purpose). *needs the shop*
- [ ] Before opening: the back office **Support** tab says "Nothing needs attention" (problems
      from the install and the tests above marked as fixed). *needs the shop*
- [ ] Who looks at the **Support** tab, written down. Default: the manager at opening and at
      closing; the owner when the phone gets an alert. Kitchen screens' pages are closed
      before they are switched off at night, or the owner's phone gets a warning. *ready*
- [ ] Someone who knows the runbooks on site the whole first shift. *needs the shop*
- [ ] After closing: end-of-day.md, the **Daily close**, the terminals' batch typed into
      **Card settlement**; problems noted for the next morning. *needs the shop*

Owner review: ____________________ (date). M10-T10 is done when the owner has read this list.
