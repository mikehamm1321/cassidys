# @cassidys/payments

Pure driver-settlement projection, hub-only PaymentProvider port and in-memory
FakeProvider. The Stripe adapter is **not implemented or configured**.

M6-T03a1 adds an internal stripe-boundary module and pinned Stripe23.1.0 dependency:
sandbox-only restricted-key SDK construction, current request parameters, exact
hub-intent/provider response checks and sanitized errors. It performs no network
call on construction and is not wired to checkout. The full operation/durable
receipt layer and actual sandbox Terminal acceptance still follow. The owner has
authorized a dedicated Cassidy sandbox with an online simulated reader; a restricted
test key passed read-only SDK checks. See docs/runbooks/stripe-sandbox-setup.md.
The database now has provider-scoped capture identities, a shared capture
transaction entry point and a durable internal capture inbox. Attempt reservations,
provider-operation receipts and authenticated webhook/polling integration are still
required before the adapter or checkout is wired. No actual payment has been tested.

The fake supports separately keyed reader processing/retry, manual/automatic capture, decline/reader failure, explicit
cancellation, source-capped partial/full pending refunds and confirmed outcomes.
loseNextReply simulates a successful operation followed by a lost answer; repeat
the exact operation/key to recover its original response. getStatus/reconcile
return current facts. Replays can be older than current status by design.

Fake controls present/resolveRefund are test-only methods, absent from the port.
The fake never journals money, prices orders or authorizes staff. Its receipts are
in-memory and do not expire; they do not prove durable hub recovery, actual Stripe
retry-window behavior, reader compatibility or webhook ingestion. No application
instantiates it. The hub must persist/verify provider facts before using the
existing confirmed-card accounting service. See PAYMENTS_SPEC.md for that boundary.

Run `node scripts/dev/check-pkg.mjs payments` from the repository root. The provider
contract scenarios are in test/provider.test.ts; T03 must run equivalent scenarios
against a real sandbox simulated reader before actual integration is accepted.

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.
