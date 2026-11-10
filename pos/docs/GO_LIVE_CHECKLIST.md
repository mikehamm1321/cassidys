# Go-live checklist (M10-T10)

From "built and tested" to "the shop runs on it". Every box is ticked by a person, with the
date. Going live is a set of human gates: the shop (H-PROD), live card payments (H-PAY) and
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
- [ ] **Q-40** counter cash and the cash drawer; **Q-54** refunds, voids, split payments and the
      stuck-payment tools (sandbox); **Q-10 / Q-39** tips
- [ ] **Q-19** where the nightly off-site backup goes (and its budget)
- [ ] **Q-11** what SelbySoft can export (customers and addresses to bring over)
- [ ] **Q-23** who reviews payment changes before live cards
- Can wait until after go-live: Q-53 own online ordering, Q-44 shift planning, Q-24 gift cards.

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
- [ ] Card readers registered (sandbox now; live in section 5)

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

## 5. Live card payments (H-PAY: the owner's decision, separately)

Today the hub accepts only TEST keys (`CARD_PAYMENTS` is `off` or `sandbox`; config refuses any
live key). Going live therefore needs, in this order:

- [ ] The Stripe account activated by the owner (business details, bank account)
- [ ] Stripe's PCI self-assessment completed in the Dashboard with the accountant
      (docs/security/PCI_SCOPE.md, "Before live card payments")
- [ ] **A reviewed code change** that adds a live mode (`CARD_PAYMENTS=live` accepting
      `rk_live_` restricted keys only), reviewed by the person named in Q-23, merged, installed
      with `upgrade.ps1`. Not built yet on purpose.
- [ ] A live restricted key with only: PaymentIntents write, Refunds write, Terminal Readers
      write, Terminal Locations read; stored only on the hub, in a file readable by SYSTEM and
      Administrators (never in chat, email or the repository)
- [ ] The live Terminal location and readers registered; the readers on the shop network
- [ ] **The switch**: set `CARD_PAYMENTS=live` and the live ids in the hub's settings, restart
      the hub (Stop-ScheduledTask / Start-ScheduledTask "CassidysPOS Hub")
- [ ] One $1.00 card payment with the owner's own card, then refund it; both seen in the
      Stripe Dashboard and on the POS
- [ ] On the real reader, in test mode before the switch (PAYMENTS_SPEC, M6-T10b known limits):
      start a card payment, unplug the reader's network, press Cancel payment (the POS must say
      cancelled and allow cash), plug it back in and note what the reader shows and how long
      until a new card payment starts; and cancel a waiting payment's intent in the Stripe
      Dashboard and note what the reader shows. Record both results in docs/PROGRESS.md
- [ ] **Going back** if anything is wrong: `CARD_PAYMENTS=off`, restart: the POS takes cash only
      (internet-outage.md, card-payment-exceptions.md)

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
