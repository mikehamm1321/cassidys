# M6-T03: isolated Stripe sandbox readiness

Prepared2026-11-08 after approved provider foundation d247dfd. This is a concrete
setup/integration plan, not evidence of a passing Stripe integration. Q-38 now
approves sandbox setup and T03–T05 implementation. No secret values
belong in this file, chat, committed scripts or test logs.

## Current local state

- PaymentProvider/FakeProvider committed;51 payment tests and full gate pass.
- Stripe CLI1.55.8 installed only in ignored .agent-drafts/stripe-tools; no global
  installation or project agent hooks. Stripe SDK23.1.0 added to payments.
- .env has neither STRIPE_RESTRICTED_KEY nor STRIPE_WEBHOOK_SECRET assignment.
  Only assignment presence was reported; no secret value was printed.
- No connected Stripe tool is available. Normal dev hub uses loc_main; live
  browser fixtures remain in isolated synthetic locations.

## Provisioning checkpoint

Claimable sandbox acct_1UZebDKDBegDFkri exists under a separate CLI profile in
.agent-drafts/stripe-sandbox/config.toml. CLI used the repository-configured identity;
no live account/settings were reused. Its private claim link and credential output
are only in that ignored folder. The owner requested help opening the saved
Claim Stripe Sandbox.url shortcut, and it was opened in the default browser.
Owner claim/sign-in is pending, not a new permission request.

The temporary restricted key uses Stripe's rkcs_test prefix. Its Terminal-location
request was rejected because unclaimed sandbox keys lack access to that endpoint;
no Terminal location or reader was created. Do not broaden permissions or claim
actual contract acceptance. whoami also requests a separate Business Network
Profile Read permission which is unnecessary just to test our Terminal integration.
After ownership is claimed, authenticate the isolated CLI profile and obtain the
appropriate restricted sandbox access; no key/password should be pasted into chat.
Reuse saved setup-intent.json keys on retry rather than duplicating setup resources.

## Approved setup sequence

Create a dedicated development sandbox and a simulated WisePOS E reader. Use an
owner-controlled sandbox if one already exists; otherwise Stripe documents CLI
provisioning of an anonymous sandbox without account registration. Record how to
claim/retain ownership before relying on it beyond development. Use a separate
CI sandbox later, not a live account or shared live settings. Stripe describes
sandboxes as isolated environments whose test payments do not reach card networks:
[sandbox documentation](https://docs.stripe.com/sandboxes).

1. Confirm the approved account/sandbox path. Inspect current CLI setup/help first;
   install a pinned local development CLI only if needed. Avoid project-wide agent
   setup/hook/skill installers: the project's existing instructions stay authoritative.
   Anonymous provisioning uses the documented `stripe sandbox create` flow;
   capture credentials directly to an ignored secret store/file, suppress command
   output containing keys, and inspect only redacted metadata. Never paste keys
   into chat or commit them. Existing account login must be performed by its owner.
2. Give the hub a restricted sandbox key with only the required Terminal,
   PaymentIntent/refund/read and sandbox test-helper capabilities. Validate the
   effective permissions against simulated calls; document each required resource.
   Do not silently broaden to a live or unrestricted production key. Bind the
   expected sandbox/account identity and reject live-mode objects.
3. Create one clearly labeled DEV Terminal location using synthetic US test
   details, then register `simulated-wpe` and retain only its IDs in an ignored
   local manifest. The official [reader creation example](https://docs.stripe.com/api/terminal/readers/create)
   shows a Terminal location prerequisite and simulated reader registration.
   No physical reader purchase or shop configuration is involved.
4. Install/pin the Stripe Node SDK in packages/payments only after verifying the
   current SDK/API pair. The reader reference checked today specifies API
   2026-10-28.endive. Verify its generated PaymentIntent types and the actual
   sandbox request before correcting the older ADR/skill parameter example:
   current collection docs use allowed_payment_method_types for card_present.
   Preserve ADR-0003's server-driven architecture; no browser Stripe keys/SDK.
5. Keep setup isolated from application checkout. Persist operation/attempt keys
   before each future network mutation, and verify all returned account/currency/
   amount identities. Real app payment recording waits for durable inbox/attempt
   integration (T04), not merely a successful sandbox API call.

## Implementation slices and acceptance

- T03a: adapter mapping and transport tests, explicit separate create/process/
  capture/cancel/refund keys, bounded retries, sanitized errors and provider-state
  lookup. Hub prices and separates base/tip; no PAN/CVC inputs or logs, including
  test fixtures. Use named test payment methods from Stripe's documentation rather
  than copying test card numbers into our code.
- T03b: guarded sandbox runner using the same contract scenarios as the fake:
  approved/declined/retry same intent, manual authorization distinct from capture,
  cancel/capture race, unavailable reader, lost replies, full/partial refund and
  reconciliation. Simulate presentation with Stripe's test-helper endpoint. The
  [Terminal testing guide](https://docs.stripe.com/terminal/references/testing.md)
  provides server-driven simulated readers and named success/failure scenarios;
  no hardware is needed for these contract checks.
- T04: durable verified inbox with webhook signature checks and authenticated
  polling recovery, dedupe by account/business source, out-of-order processing,
  unresolved capture conflicts and restart/rollback tests. Actual browser checkout
  waits for this transactional connection to the existing ledger/order events.
- T05: visible reader states, deliberate retry/cancel and lost-response recovery,
  then real-hub browser verification at terminal resolution using the simulated
  reader. No payment success inferred from UI or reader action alone.

An important adapter gap to test explicitly: Stripe's testing guide describes
refund failures that arrive asynchronously after an initially successful-looking
result. The fake's terminal refund outcomes are a simplified contract, not proof
that all real-provider transitions are modeled. Preserve original confirmed facts
and represent a later failure with explicit reconciliation/compensation; do not
erase posted history, release reservations on an uncertain response, or silently
deduct already-paid driver tips. Resolve the provider-to-domain event mapping
before implementing/refund-accounting acceptance; keep the existing fake invariant
test honest rather than weakening it to hide that design work.

## Boundaries and evidence to retain

Record sandbox/account/reader identifiers without keys, pinned versions, required
permissions, redacted results and contract test outcomes. Keep incomplete or
unsupported scenarios explicitly marked. Server-driven cards need internet and
do not support offline acceptance; preserve ADR-0009's cash-only fallback. See
[Terminal collection](https://docs.stripe.com/terminal/payments/collect-card-payment?terminal-sdk-platform=server-driven).

No live keys, real charges/refunds, hardware purchase, customer import, shop
deployment or new tip/pricing policy is included. Q-37 approved the test foundation;
Q-38 approved isolated sandbox creation/configuration and T03–T05 integration.
The remaining claim/sign-in step is an authentication dependency, not another gate.
