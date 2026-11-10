# Go-live checklist (M10-T10)

From "built and tested" to "the shop runs on it". Every box is ticked by a person, with the
date. Going live is a set of human gates: the shop (H-PROD), online card payments (H-PAY) and
spending (H-SPEND) are the owner's decisions; nothing here happens by itself.
Run it top to bottom; the pilot (section 6) starts only when sections 1 to 5 are done.

## 1. Owner answers that go-live needs (docs/OPEN_QUESTIONS.md)

Without these the POS runs on placeholders that must never reach a customer.

- [ ] **Q-27** store hours (orders for later, the AI phone agent and closing use them)
- [ ] **Q-06** delivery fees, zones and minimum; **Q-17** any service fee or surcharge
- [ ] **Q-26, Q-28, Q-29, Q-51** the last menu prices and builds (heart pizza, slice, pan
      specialties, sandwich sauce, beer and wine)
- [ ] **Q-08** the hardware list (terminals, printers with exact models, cash drawers, readers)
      and **Q-16** which kitchen station gets what (the printer file, hub-install.md)
- [ ] **Q-40** whether the register gets a starting float and a counted close; **Q-10** tips
- [ ] **Q-57** Echelon's online payment documents and test account; **Q-58** where the online
      ordering site runs, its address and its monthly cost
- [ ] **Q-19** where the nightly off-site backup goes (and its budget)
- [ ] **Q-11** what SelbySoft can export (customers and addresses to bring over)
- [ ] **Q-23** who reviews payment changes before online card payments go live
- Can wait until after go-live: Q-44 shift planning, Q-24 gift cards.

## 2. The hub (docs/runbooks/hub-install.md)

- [ ] Hub PC set up: Windows updated, BitLocker on, the shop network set to Private
- [ ] Node.js 22.9+, pnpm, PostgreSQL (Windows service), the database and its user, `.env`
- [ ] `scripts\hub\install.ps1` dry run clean, then `-Apply`; the root fingerprint written down
- [ ] `pnpm hub:setup location`, `owner` (the owner types their PIN), `printers --file`
- [ ] PC restarted once: `https://localhost/v1/health` answers; tasks CassidysPOS Hub and
      Printing running; the monitor's test alert reaches the owner's phone
      (`pnpm hub:monitor -- --test-alert`, monitoring.md)
- [ ] Backups: `pnpm db:backup-status` fresh an hour later; one restore drill passed
      (`pnpm db:restore-drill`); the off-site copy once Q-19 is answered
- [ ] Spare plan: where the spare PC is and that the disaster-recovery runbook was read

## 3. Terminals, kitchen screens, printers, readers

- [ ] Each Windows terminal: `trust-hub.ps1 -Thumbprint <fingerprint> -Apply`, then
      `https://<hub>/pos/` opens with no certificate warning, then paired (`pnpm hub:pair`)
- [ ] Kitchen screens at `https://<hub>/kds/`; driver phones at `/driver/` (root installed)
- [ ] Each printer: a test print from the Print manager; a real order prints on the right
      station; pull the network cable once and see the alert and the recovery
- [ ] The Echelon terminals stay where they are, on their own network connection (the POS
      does not talk to them)
- [ ] The cash drawer: on the bench, the drawer opens from the shop's exact printer model (the
      Star command is confirmed on that model, Q-08); at the register's terminal a manager set
      **Cash drawer is on this printer**; **No sale** opens it; a Cash payment opens it; a
      terminal that is not at the register shows no **No sale** button

## 4. The data

- [ ] The menu: every price checked by the owner against the printed menu (golden fixtures
      say which are owner-verified); 86 a few items and bring them back
- [ ] Twenty real orders from SP-1 tickets entered on the new POS: same totals, same tax,
      kitchen tickets the cooks read without asking (the owner signs off)
- [ ] Staff: every employee added in the app with their own PIN and role; managers' rights
      checked (Q-07)
- [ ] Customers: SelbySoft's export brought in if Q-11 allows (phones and addresses), checked
      on ten known customers
- [ ] Privacy: `PRIVACY_REGISTER_FILE` set; a test customer exported and erased (PRIVACY.md)

## 5. Payments (ADR-0014: Echelon stays)

**In the shop the POS charges no cards.** Cards go on the shop's own Echelon terminals, as
today; the POS records Cash or Credit. Nothing to switch on. (The Stripe reader integration is
in the code and stays off: `CARD_PAYMENTS=off`, the default.)

- [ ] `CARD_PAYMENTS` is `off` on the hub (the header shows no Reader light)
- [ ] Every cashier has rung one test order as **Cash** and one as **Credit**, and a manager has
      seen both totals on the daily close
- [ ] One closing where the **Credit** total on the POS was compared with the Echelon terminals'
      batch report, and any difference explained
- [ ] A driver settlement printed with cash owed and the credit card total

**Online orders** (M8) are the one place the system takes a card, through Echelon's gateway on
its own payment page (H-PAY: the owner's decision, separately). In this order:

- [ ] The hosting and the address approved and paid for by the owner (Q-58, H-SPEND)
- [ ] Echelon's online gateway account for the shop, with its test mode used for every check
      before the switch (Q-57)
- [ ] Echelon's PCI self-assessment for an online merchant done with the accountant
- [ ] The live gateway credentials stored only on the hosted service, never in chat, email or
      the repository; changes to payment code reviewed by the person named in Q-23
- [ ] One $1.00 online order with the owner's own card, then refunded; both seen in Echelon's
      portal and on the POS
- [ ] **Going back** if anything is wrong: online ordering paused from the admin; the site says
      "call us" and the shop takes phone orders

## 6. Pilot and cutover (M11)

- [ ] Shadow shifts: slow shifts entered on both SP-1 and the new POS; daily totals compared
- [ ] Speed: the same ten orders on SP-1 and the new POS, timed (owner's priority)
- [ ] Training: the quick cards and the runbooks read by every shift lead
- [ ] Pilot window agreed (for example weekday lunch, pickup only); SP-1 stays ready to take
      over within minutes (its terminal on, staff know how)
- [ ] **Rollback rule** written down before the pilot: go back to SP-1 when orders cannot be
      taken or printed for 5 minutes, totals disagree, or a payment problem has no runbook answer
- [ ] Cutover date; SP-1 data frozen and exported; daily reconciliation for four weeks

## 7. The first day

- [ ] Before opening: health light green on every terminal, a test print on every station,
      the Internet light green, backups fresh
- [ ] Someone who knows the runbooks on site the whole first shift
- [ ] After closing: end-of-day.md; totals compared with SP-1's way of counting; problems noted
      for the next morning

Owner review: ____________________ (date) — M10-T10 is done when the owner has read this list.
