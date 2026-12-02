# Cash settlement foundation — owner review

2026-11-08. **Approved by owner, Q-36; foundation may ship.**
Owner also approved continuing shared-ledger and cash-settlement implementation
and commits. Approval applies to this scope, with independent review and tests;
no repeated H-PAY question is required for each internal slice. Sections below
retain the concrete review submitted and implementation limits at that checkpoint.
Failed-delivery work is committed: fe0a209,07618f3,b559bdb. This is the next
reviewable step toward cash settlement, not a functioning cash-collection screen.

## What to approve

Recommend approving the calculation foundation described below and the shared
ledger prerequisite. The blueprint places money tables in M6 but requires driver
settlement before M6. Build that common cash/payment ledger as a prerequisite to
M5-T09b/T10, then reuse it in M6. This avoids two competing records of money.
It is the specific H-SCOPE sequencing adjustment in Q-36; it does not open unrelated
milestones or authorize a live deployment. H-PAY still applies to later financial
implementation merges; this review covers the prepared foundation only.

The recommendation uses the owner's confirmed workflow: explicit2000-cent bank
issuance, cash tips kept, card tips paid separately by a manager, and counted cash
with receipts handed to the manager. Company trucks mean no mileage deduction or
normal personal-vehicle reimbursement. These policies do not need another answer.

## Prepared behavior

- Calculates shop cash still held and card tips still unpaid from ordered recorded
  facts, using the existing checked integer-cent functions.
- $20 issued + $180 captured cash = $200 expected hand-in. $35 card tips owed is
  separate. Handing in $50 leaves $150; paying $10 of those tips leaves $25 owed.
- A $195 count against $200 shows a $5 shortage. It does not take money from wages
  or tips, create a cash receipt, or silently erase the difference.
- Tracks separate drawer changes, partial tip allocations and referenced reversals.
  Rejects repeated captures/keys, wrong driver/shift/location, unsafe money values,
  overpaid/missing tip allocations and invalid reversals. Reversing an already-paid
  tip requires first reversing its payout record; this function does not refund.
- Rebuilds reports without changing the input history. No card-entry field, Stripe
  call/key, database write, order/payment-status change or cash movement is added.

## Review files and validation

Uncommitted financial files (preserve these on resume):

- packages/payments/src/driver-settlement.ts
- packages/payments/test/driver-settlement.test.ts
- packages/payments/src/index.ts
- packages/payments/package.json
- pnpm-lock.yaml (existing domain workspace dependency only; no new external package)

Specifications: DRIVER_SETTLEMENT.md, ACCOUNTING_LEDGER_SPEC.md and PAYMENTS_SPEC.md
in docs/specifications. The ledger spec separates implemented calculations from
required future transaction, authorization and journal rules.

Red-first test evidence is saved in logs/settlement-core-red.log. Scoped payment
typecheck/lint and22 tests pass (21 new cases, one existing scaffold test), including
integer overflow, partial/prior payouts, count variance, reversal dependencies,
record integrity and deterministic reconstruction. Independent review and final
gate outcome are recorded in PROGRESS before asking for approval.

## What remains after approval

Implement durable append-only ledger/receipts and confirmed cash payments, enforce
current permissions and captured-payment links, write journal/order/outbox together,
prove concurrency/restart recovery, then build manager/driver screens and run a
real-hub synthetic settlement simulation. Card integration, payment adjustments,
refunds, real hardware and shop use remain separate work/gates. This pure projection
does not enforce those missing integration controls and cannot be used as proof
that actual money was collected or tips were paid.

Approval question in plain English: **May I commit this tested cash-settlement
foundation and build the shared money ledger before completing driver settlement?**

Why approval is required: BLUEPRINT §16.3 explicitly gates “Merging changes to
`packages/payments`” (H-PAY) and changes to “milestone order” (H-SCOPE); §14.1 also
requires human review of payment code. Your Q-18 business decisions are already
recorded. No live-money approval is requested or inferred.
