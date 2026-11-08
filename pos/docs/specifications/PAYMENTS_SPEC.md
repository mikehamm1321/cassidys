# Payment boundaries for driver settlement

2026-11-08. **Q-36 approved implementation for T09b/T10; no live payments enabled.** Read together with
ACCOUNTING_LEDGER_SPEC.md and DRIVER_SETTLEMENT.md. These documents prepare the
shared prerequisite; they do not claim M6 or end-to-end settlement is complete.

## Source of truth and states

Fulfillment and payment remain independent. Failed delivery cancellation does not
refund, successful delivery does not capture, and driver return does not settle.
The hub owns the quote, outstanding amount, allocation and resulting payment state.
Clients display hub amounts and send versioned intents with idempotency keys.

Proposed payment-attempt states: CREATED → PENDING → CAPTURED, FAILED or CANCELLED.
An uncertain response stays PENDING/needs reconciliation, never a new attempt
with a new key. Authorization alone is not capture. REFUNDED/PARTIALLY_REFUNDED
derive from separately confirmed refund records. Captures and refunds emit order
events and immutable revisions in the transaction that books their ledger facts.

For cash collection, the driver confirms actual cash received for the selected
order. The hub determines due from confirmed payment allocations and current
revision. Tendered cash and change must reconcile to the captured order amount;
retained cash tips are declared separately. Cash collection needs a reachable hub
in this first release. Lost replies recover the same saved request before another
collection is allowed. No browser acknowledgement alone marks an order paid.

T10b2b internal implementation: CAPTURE_CASH requires the cash-state version and
order revision, positive collected cents, and tendered cents covering collection.
Only the shift's eligible active/successful delivery attempt may collect; a
successful returned stop can still collect before shift closure. Failed/resolved
attempts cannot. The immutable shared payments row, cash movement, balanced journal,
OrderCashCaptured event/revision, durable receipt and notifications commit together.
Partial/full status comes from confirmed payment sums versus the saved hub quote.
Cash tips remain a separate declaration. Changes to an already-captured order's
total require a future reviewed adjustment/refund flow; contact-only changes that
preserve totals remain governed by the usual fulfillment/edit permissions.

This slice does not expose cash HTTP routes or UI yet. Integration and real-hub
synthetic verification remain in PROGRESS; no payment provider has been enabled.

For cards, only Stripe Terminal/hosted payment flows handle card entry. Provider
adapter calls and keys stay on the hub; only confirmed captured provider amounts
can become payments/tip liabilities. This draft adds no Stripe SDK, API version,
reader configuration, key or network call. Current official Stripe documentation
must be checked when implementing that provider; no sandbox/live setup is assumed.

## Driver settlement integration

T10b2c2a internal implementation: accept confirmed card-capture facts only through
an internal service for a future verified provider adapter/inbox. Record them in
the shared payments table with opaque provider account/reference identity, base
order cents and separate tip cents. No public command can fabricate this fact.
Provider code must durably retain its verified fact before accounting; stale-order,
overpayment or closed-state conflicts require reconciliation, not discarding the
provider result or blindly trying a new charge. This slice uses synthetic facts
only and does not implement or activate a payment provider.

Delivery tips can be captured before a driver is assigned. Hold those cents in a
separate TIPS_HELD liability account until successful delivery, then attribute
each captured tip once to the successful driver's open cash shift. Failed/retried
attempts do not earn the tip. A capture confirmed after delivery can use that same
successful stop if its shift remains open/unsettled; a closed-state conflict must
remain visible to the future provider reconciliation workflow. Do not modify a
settled history. Every attribution transfers liability from TIPS_HELD to
DRIVER_TIPS_PAYABLE and records a source-linked immutable cash history entry.

T10b2c2b implemented internally: manager payout selects earned-tip entries and positive allocated cents, validates
remaining liability and available drawer cash under the shared location/shift
lock, and posts DRIVER_TIPS_PAYABLE against DRAWER_CASH. Partial/prior payouts
remain supported. The physical payout confirmation, allocations, receipt and
notification commit together. No fees or shortage offsets reduce the tip.
Immutable normalized allocation rows and deferred database checks prevent overpaying
an earned source, adding allocations later, or settling while tips remain owed.
Settlement summaries retain actual earned and paid totals. Existing uppercase-ID
receipts replay through canonical request comparison with the original actor/device;
changed amounts or actors still fail. HTTP/UI remain the next integration slices.

Actual bank issuance, captured customer cash, manager cash receipt and card-tip
payout are distinct audited facts. The initial bank recommendation is2000 cents,
explicitly confirmed from a chosen drawer, never silently copied from a declaration.
No per-mile/per-delivery vehicle reimbursement is part of the normal company-truck
workflow. Cash tips stay with drivers. Card tips remain owed until an actual,
manager-confirmed drawer payout allocates each cent once. Payroll export must
distinguish already-paid tips from tips still owed to prevent double payment.

## Required integration evidence before use

Tests must prove exact outstanding amount, full/partial collection, change,
repeated keys, changed-key payload rejection, conflicting managers, service restart,
capture/ledger/order/outbox rollback, stale revisions, current authorization before
replay, failed-delivery payment isolation and tip allocations that cannot overpay.
UI needs lost-reply/storage-failure recovery and real-hub synthetic cash handoff.
T10 simulation must balance cash, drawer movements and tips to the cent. Card
approval/decline/cancel/network/refund tests require the later FakeProvider and
Stripe sandbox/simulated reader. No real money/hardware is part of these checks.

Q-36 approves the reviewed foundation, the common-ledger prerequisite adjustment,
and continued cash/settlement implementation and commits without repeated approval.
H-PROD/live keys/spending remain separate gates. Q-18 workflow answers are settled.
The current implementation checkpoint and remaining verification are in PROGRESS.

## Delivery cash HTTP boundary (T10b3)

- `GET /v1/cash/mine`: the signed-in employee's current open shift, or null.
- `GET /v1/cash/shifts/:id`: own current/historical shift, or any local shift for
  CASH_MANAGE. Missing and non-owned shifts return the same404.
- `GET /v1/cash/drawers`: CASH_MANAGE only; current ledger balances.
- `POST /v1/cash/commands`: strict CashCommand and Idempotency-Key; CASH_COLLECT
  required, plus CASH_MANAGE for drawer/bank/hand-in/payout/settlement intents.
  Defaults grant both to owner/manager, CASH_COLLECT only to drivers. Custom roles
  performing manager cash commands must retain both permissions.

Cash view returns the projection, immutable settlement, active-run indicator and
hub-priced order/revision/captured/due summaries from one repeatable-read snapshot.
No customer addresses/phones or provider references appear. Only current active or
successfully delivered stops belong in the collectible set; failed/reassigned
attempts are excluded. Successful returned-run orders remain collectable until
paid/settled. No silent pagination truncates this shift's order money.

The HTTP cache scopes by location/device/employee/current manager authority; the
durable command receipt retains original actor and intent. Current authorization
precedes either replay. A lost response can retry the exact saved key and body
after hub restart, even after the HTTP cache expires. Internal confirmed-card facts
and arbitrary journals are never public commands.

The money realtime topic is location-scoped and requires signed-in CASH_COLLECT
at connection. Notifications contain IDs/version only; all monetary details come
from freshly authorized HTTP reads. Clients must refresh after reconnect and poll
as a fallback, and clear visible financial state on failed/denied reads. Permission
changes on an existing socket cannot disclose balances through its ID-only events.
