# Driver settlement design — Q-18

2026-11-08. Owner answers recorded in OPEN_QUESTIONS.md. Implemented (see the
implementation checkpoint below); no actual provider is enabled. Existing H-PAY review applies.

## Chosen workflow

1. Confirm a2000-cent starting bank and its funding source. Recommend shop-issued
   change money, returned with sales cash; the owner confirmed the amount but did
   not explicitly identify the current funding source. Store actual cash issued,
   not an automatic declaration that a transfer occurred. Manager audits changes.
2. Drivers retain their cash tips. Record declared cash tips separately for reporting;
   they are not restaurant sales or cash expected back from the driver. No pooling
   or automatic withholding is introduced.
3. Record captured card tips owed to the driver. Manager pays them from a specific
   register/drawer and confirms the actual payout. Link every payout to its tip
   allocations, driver, shift, drawer, approver and idempotency key so it cannot be
   paid twice. Unpaid tips remain owed; payout failure never means paid.
   Implementation recommendation: a tip captured before dispatch stays held until
   a driver successfully delivers that order. Attribute it once to that successful
   driver; failed/reassigned attempts do not earn it. This supports payment before
   driver assignment without assigning a gratuity to an unsuccessful attempt.
4. Driver counts cash and hands it to the manager with receipts. Show cash expected,
   actual counted, prior hand-ins and difference. Manager confirms receipt; print
   or retain a settlement summary that can accompany the existing receipt bundle.
5. Review discrepancies together with the driver. Record the reason and disposition;
   do not silently change sales or automatically take money from wages/tips.

Cash hand-in and tip payout are separate confirmations. A one-screen summary may
show both, but money handed in cannot silently count as a tip payout or vice versa.
Wages/payroll stay separate. Owner clarified company-owned trucks, company-paid
fuel and insurance, with employees added to insurance when becoming drivers.
Normal settlement therefore has no personal-vehicle mileage/per-delivery vehicle
reimbursement. Company fuel/insurance costs are business expenses, not deductions
from driver tips or cash sales. Future personal-vehicle exceptions require an
explicit policy; do not invent a mileage rate or treat the current arrangement as
proof that reimbursement can be omitted in a different vehicle arrangement.

## Accounting examples and required checks

Implementation checkpoint T10b2c1: internal cash commands record explicit initial
drawer count (once per physical drawer), bank issuance, actual hand-in and additional
cash-tip declarations. The operational shift's bank field is a declaration only;
it does not move funds. Command receipts, immutable movements, matching balanced
journals and ID-only notifications commit together. A financially started shift
cannot use ordinary shift close to bypass settlement. A zero-tip declaration records
the confirmation without inventing a cash movement. Cash collection now records
partial/full payment against the hub quote with an independent payment event.
Final settlement requires manager confirmation that all cash and receipts were
received, no active run or unpaid positive-total delivered work, and the current
cash version/balance. An explicit reason accepts a remaining shortage/overage as
CASH_VARIANCE; it does not change sales, drawer counts or retained cash tips.
The immutable summary retains issued bank, captured cash, actual hand-ins and the
signed difference. A settled shift cannot receive more deliveries; clock out and
open a new shift for new work. Ordinary close cannot bypass unpaid delivery work,
even when no bank was issued. Internal confirmed-card tip attribution and manager
drawer payouts now support partial/prior allocations, exact source caps, funded
drawers and immutable earned/paid settlement totals. Scoped HTTP and shared
POS/driver screens are implemented and live-verified; see
../milestones/M5-T10-verification.md. No actual provider is enabled.

With a shop-issued $20 bank and $180 customer cash payments (excluding retained
cash tips), no prior hand-ins or approved adjustments: expected hand-in is $200.
If $35 captured card tips are owed, manager records $200 received and $35 paid out
as separate drawer movements. A prior $10 card-tip payout leaves $25 to pay, not $35.
If the driver previously handed in $50 of that cash, the remaining hand-in is $150.
Counting $195 against expected $200 produces a $5 discrepancy for review, not an
automatic $5 wage or tip deduction. All values stored/operated on in integer cents.

Before implementation ships: test partial/prior payouts, repeated commands,
lost replies/restart, concurrent manager actions, reversal/audit rather than deletion,
refund/payment status isolation, exact drawer/driver reconciliation and authorization.
Hub payment records determine money owed; driver delivery completion is not proof
of collection. A report must distinguish undelivered/unpaid work from collected cash.
This design does not resolve the T10/M6 ledger dependency by inventing paid orders;
plan the common ledger prerequisite explicitly before changing milestone order.

## Simple cash-out (owner, 2026-11-25, note 6; D-6)

Owner: "the drivers always start with the same amount $20. The system doesn't need to have a
separate amount for each driver. The manager counts out their change after the drivers do, so
it just needs to see total deliveries $-total deliveries paid card=amount cash owed by driver."

- One hub setting, `DRIVER_BANK_CENTS` (default 2000), is every driver's bank. It is written
  on each new driver shift (whatever a screen sends) and shown at cash-out as "Bank coming
  back". Nothing is issued or journaled for it, so the daily close shows no bank issued.
- Before a run a driver needs only to be clocked in. "Needs cash bank" is gone; `CASH_BANK`
  stays in the contract for older screens and is never sent.
- The driver's cash screen (hub view `cashOut`) shows, for the shift's delivered orders:
  Total deliveries, Paid by card (everything on them the driver did not collect: card on the
  shop terminal, online, customer credit, paid at the counter), Cash owed by driver, and Bank
  coming back. Given back to customers and cash already handed in show only when there is any.
- A driver's cash is still recorded as before: "Collect cash for #N" (`CAPTURE_CASH`) on the
  driver's or manager's cash screen. Marking a stop delivered records no money.
- "Record cash-out" (`CASH_OUT`, manager only) is one transaction: each delivered order with
  money still due is collected as cash by that driver (an ordinary `CAPTURE_CASH`); the cash
  handed in, plus an older shift's issued bank, goes into the shop's "Register" drawer (made
  by the hub without a count the first time); the shift settles; then every delivered order
  that is paid in full takes the lifecycle's own DELIVERED to COMPLETED step. Each part keeps
  its own receipt under a key made from the press, so the database checks each as before, and
  a repeat of the press answers with the first settlement. The hub refuses while a run is out
  (`ACTIVE_RUN`), while card tips are owed (`TIPS_OWED`), or when the owed figure the screen
  showed is no longer the hub's (`CONFLICT`).
- "Different amount" records what the driver actually handed in, with a reason; the
  difference is kept as `CASH_VARIANCE` for review, never taken from wages or tips.
- Old shifts that had a bank issued still settle: the bank is real cash in the driver's hand
  and goes back into the register with the cash-out. The drawer and bank screens remain only
  for a hub that does not send `cashOut`.

## Evidence and vehicle clarification

There is no single universal restaurant settlement method. Toast documents both
netting and separate cash collection/tip payout; the separate method suits Cassidy's
manager-assisted register payout and receipt handoff. See [Toast Shift Review](https://support.toasttab.com/en/article/Shift-Review-Overview),
consulted2026-11-08. This is public workflow research, not copying POS software.

California's [DLSE tip guidance](https://www.dir.ca.gov/dlse/FAQ_TipsandGratuities.htm)
says card tips must be paid by the next regular payday and processing fees cannot
be deducted from those tips. Preserve the full tip and avoid duplicate payroll
payouts when cash was already paid. [DLSE deduction guidance](https://www.dir.ca.gov/dlse/FAQ_Deductions.htm)
restricts deductions for cash shortages; the POS therefore records a discrepancy
without automatically deducting wages. These are engineering safeguards, not a
case-specific legal determination or a replacement for payroll/accountant review.

Employee status alone did not establish the vehicle reimbursement arrangement. The
[DLSE vehicle-expense opinion](https://www.dir.ca.gov/dlse/opinions/1998-11-05.pdf)
discusses necessary vehicle expenses separately; it is historical guidance and
does not establish a current reimbursement rate. The owner's follow-up resolved
this: shop trucks, shop fuel and insurance, with drivers added to the policy.
No personal-vehicle reimbursement rate is needed for the confirmed normal workflow.
