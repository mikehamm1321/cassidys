# M6-T01/T02 prepared foundation review

2026-11-08. Cash settlement and its shared ledger are committed through3769498;
M5 acceptance22b04a5 and efficiency review1d01b8f are complete. This separate M6
provider foundation was approved by the owner's "Approved continue" response
(Q-37). The five reviewed files may be committed; no provider is activated.
The preparation evidence below is retained; PROGRESS records the ship result.

## Proposed result

Keep the same shared money ledger. Introduce a hub-only PaymentProvider interface
and an in-memory fake to test card-payment behavior without card data, keys,
network access, a reader or an account. No application uses the fake. The existing
cash/settlement behavior is unchanged.

The port creates an intent, explicitly starts/retries a reader action, reads its
status, captures an authorization, cancels an uncaptured intent, requests refunds
and reconciles a known intent with all its refunds. Reader processing has its own
key; a declined presentation stays on the same intent. A receipt replay never
restarts a reader action. Fake-only controls supply approval/decline/unavailable
and refund success/failure; they are absent from the application-facing port.

## Exact draft files

- packages/payments/src/provider.ts — typed port and sanitized error codes.
- packages/payments/src/fake-provider.ts — isolated deterministic behavior and
  in-memory operation receipts; no database or provider imports.
- packages/payments/src/index.ts — exports the prepared port/fake.
- packages/payments/test/provider.test.ts —28 behavioral cases (51 package tests
  including23 existing settlement/scaffold tests).
- packages/payments/README.md — usage and explicit limitations.

No dependency, migration, API route, UI, provider key or real-money change is part
of this prepared code. Expanded PAYMENTS_SPEC/ACCOUNTING_LEDGER_SPEC distinguish
implemented cash from future attempts, verified inbox, refund reservations,
exceptions, processor payout reconciliation and daily-close accounting.

## Validation and review

Initial tests failed for the missing adapter before implementation. Scoped
typecheck/lint/51 tests pass. Tests preserve exact safe cents, separate authorization
and capture, forbid refund before capture, reserve pending base/tip allocations,
prevent concurrent over-refunds, replay identical operations after committed/lost
replies, reject changed-key content, and keep original captures immutable. They
exercise both cancel/capture race orders and clone returned facts to prevent
callers mutating internal state. Old refund receipts remain pending snapshots;
reconciliation reports their later confirmed outcome.

Independent static review found a maximum-account generated-reference validation
bug and a missing explicit reader-process/retry capability. Both reproduced red
before fixes. References now have a separate bounded limit sufficient for accepted
account identities; the maximum account test traverses the full lifecycle. The
new process contract has its own key and IDLE/WAITING state. Final review approved
with a test correction: cancellation now actually begins in WAITING, returns IDLE
without capture, and rejects a late presentation. Lead applied that correction and
reran scoped checks. Reviewer ran no tests or edits. Final full gate is recorded in
PROGRESS when complete; an earlier full gate preceded these last fixes and is not
used as final evidence.

## Deliberate limits

Fake receipts last only as long as the instance, without expiry. They do not prove
database restart recovery, real provider retry windows or sandbox compatibility.
No actual bank/card operation occurs. Fixed base/tip capture does not implement
on-reader tip selection, adjustments, split tender, real refund accounting,
webhooks, account setup or reader scheduling. The real adapter must verify current
SDK/API parameters, map observations securely, retain unknown outcomes in a durable
inbox and run equivalent scenarios against a sandbox simulated reader. Those
requirements are documented, not claimed complete.

Recommendation: approve this bounded test foundation, then review the separate
actual-provider setup when its account/configuration is concrete. Do not infer
live keys, spending, real-shop access or new tip policy from this review.
