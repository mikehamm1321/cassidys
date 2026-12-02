# M6-T03: isolated Stripe sandbox readiness

> **Not in use:** card payments through the POS are switched off (ADR-0014). Kept for the
> record.

Prepared2026-11-08 after approved provider foundation d247dfd. This is a concrete
setup/integration plan, not evidence of a passing Stripe integration. Q-38 now
approves sandbox setup and T03–T05 implementation. No secret values
belong in this file, chat, committed scripts or test logs.

## Guarded sandbox smoke (M6-T03a2b5c)

First real provider mutations, 2026-11-09 04:36–04:37 UTC, all passing:

```bash
STRIPE_ACCOUNT_ID=acct_1UZgcoRoci4wCXcW STRIPE_TERMINAL_LOCATION_ID=tml_Gu3bYg5TtdVa6V STRIPE_READER_ID=tmr_Gu3bdw2C9lpuCV pnpm --filter @cassidys/app-api smoke:card-sandbox -- --confirm-sandbox
```

| Scenario | Hub states | Operations sent | Time | Reader released |
|---|---|---|---|---|
| A automatic capture, simulator default card | WAITING → CAPTURED, one payment row | CREATE, PROCESS | 3.5 s | yes |
| B staff cancel while waiting | WAITING → CANCELLED, reservation released | CREATE, PROCESS, CANCEL_READER, CANCEL_INTENT | 3.7 s | yes |
| C manual capture by the hub | WAITING → CAPTURED, one payment row | CREATE, PROCESS, CAPTURE | 4.2 s | yes |
| D (M6-T09, 2026-11-10) refund A's $12.34: $5.00 then $7.34 | each SUCCEEDED on Stripe's first answer, booked once; order REFUNDED; a third refund refused before Stripe | refunds.create ×2 (after a PaymentIntent read each) | 2.2 s | not needed |

This proves the restricted TEST key's write permissions for PaymentIntent create,
capture and cancel, reader process/cancel and the simulator's
present_payment_method, through the real gateway, journal and pinned transport.
Before running, stop any dev hub (`node scripts/dev/hub-processes.mjs --stop`): a hub with
`CARD_PAYMENTS=sandbox` would share the simulated reader. The runner refuses while a
hub answers on HOST:PORT (`--allow-running-hub` only for a hub with card payments off),
refuses without `--confirm-sandbox`, requires `TEST_DATABASE_URL` and writes only to the
isolated `cassidys_test_card_sandbox_smoke` database (reset each run; never the
DATABASE_URL database),
sends no card data (the simulator's documented default card) and writes evidence
without the key to the root `logs/card-sandbox-smoke-<ms>.json`. The account,
location and reader ids are not secret; the key stays in `.env.stripe-sandbox`.
Scenario D proves the key's Refunds write permission and the real Refund object's shape
through the hub's refund gateway. Not covered by the real sandbox: a decline (no
number-free decline selector was verified and our code holds no card numbers;
simulator-backed tests cover it), a refund Stripe leaves pending or refuses (fake-backed
tests cover them) and webhooks (T04).

## POS browser check with the simulated reader (M6-T05c)

Passed 2026-11-08 night: a cashier took a card payment for a sent pickup order in the
POS, against a dev hub with card payments on and the simulated reader.

1. Stop stale hubs: `node scripts/dev/hub-processes.mjs --stop`.
2. Start a dev hub with card payments on (the ids are sandbox identifiers, not secrets;
   the key stays in `.env.stripe-sandbox`):

   ```bash
   CARD_PAYMENTS=sandbox STRIPE_ACCOUNT_ID=acct_1UZgcoRoci4wCXcW STRIPE_TERMINAL_LOCATION_ID=tml_Gu3bYg5TtdVa6V STRIPE_READER_ID=tmr_Gu3bdw2C9lpuCV pnpm --filter @cassidys/app-api start
   ```

3. In the POS (pair with `pnpm hub:pair`, sign in as the dev cashier), send an order,
   reopen it from Open orders, press **Pay by card**. The sheet shows the hub's amount
   and "Ask the customer to tap…".
4. Stand in for the customer with the sandbox-only tap command. It sends no card data,
   touches no database and is never a hub route:

   ```bash
   STRIPE_ACCOUNT_ID=acct_1UZgcoRoci4wCXcW STRIPE_TERMINAL_LOCATION_ID=tml_Gu3bYg5TtdVa6V STRIPE_READER_ID=tmr_Gu3bdw2C9lpuCV pnpm --filter @cassidys/app-api sandbox:tap -- --confirm-sandbox
   ```

5. The sheet shows "Paid." within a few seconds; after Done the ticket no longer offers
   Pay by card. Result: order #8 PAID 548 cents, one CAPTURED attempt with tip 0, no hub
   warnings or errors. Stop the hub afterwards (step 1).

## Current local state

- PaymentProvider/FakeProvider committed d247dfd; Stripe boundary72520ae passed
  93 payment tests and full gate (24 checks/33 test tasks/boundaries18/18).
- Stripe CLI1.55.8 installed only in ignored .agent-drafts/stripe-tools; no global
  installation or project agent hooks. Stripe SDK23.1.0 added to payments.
- .env has neither STRIPE_RESTRICTED_KEY nor STRIPE_WEBHOOK_SECRET assignment.
  Only assignment presence was reported; no secret value was printed.
- No connected Stripe tool is available. Normal dev hub uses loc_main; live
  browser fixtures remain in isolated synthetic locations.

## Provisioning checkpoint

2026-11-08 owner created and authorized **Cassidy's POS Development**. The isolated
CLI profile `.agent-drafts/stripe-sandbox/config.toml`, project `cassidys-pos-dev`,
now selects account **acct_1UZgcoRoci4wCXcW**, verified by whoami in **test** mode.
Created Terminal location **tml_Gu3bYg5TtdVa6V** using Stripe's synthetic example
address, then reader **tmr_Gu3bdw2C9lpuCV** with registration code simulated-wpe.
Responses verified livemode=false, matching location, simulated_wisepos_e and
reader status online. No charge/refund has been attempted. This verifies resource
setup, not adapter/checkout acceptance.

Saved account-bound idempotency keys in ignored cassidys-setup-intent.json and
nonsecret identities in sandbox-manifest.json in the same private folder. Reuse
these resources; do not recreate them on resume. CLI authentication succeeded,
but its config contains no standard restricted test key for the SDK. The owner
separately saved one in ignored `.env.stripe-sandbox`; read verification is below.
Never request keys/passwords in chat or substitute unrelated account credentials.

Credential handoff (2026-11-08): owner reports completing the permission selection.
Requested starting permissions are Payment Intents Write, Refunds Write, Terminal
Readers Write and Terminal Locations Read; mutation permissions remain untested.
Prepared `.env.stripe-sandbox` at the repository root, confirmed ignored/untracked,
and opened it in Notepad for the owner to paste after `STRIPE_RESTRICTED_KEY=` and
save. Do not print or commit this file. After save, validate restricted test-key
format and read the known Cassidy location/reader before any mutation; reject a
wrong-account or live credential. Load this file explicitly for the future guarded
sandbox runner; it is not automatically enabled in the hub. Add only permissions
demonstrably required by the integration.

Owner confirmed saved on2026-11-08. The restricted test-key format passed, and
Stripe SDK23.1.0/API2026-10-28.endive successfully retrieved the exact known test
location and reader. Verified livemode=false, location linkage, simulated_wisepos_e
and online status. No credentials/raw provider payloads were printed; no payment
or mutation was attempted. Ignored verification helper/report are
`.agent-drafts/stripe-sandbox/verify-restricted-key.mjs` and
`restricted-key-verification.json`; reuse the helper for this read-only check.
The helper's initial local SDK import path failed before network I/O and was
corrected before the passing run. This proves known-resource read access only,
not PaymentIntent/refund/test-helper write access or checkout acceptance.

Historical setup: the initial anonymous sandbox acct_1UZebDKDBegDFkri had a
temporary rkcs_test key without Terminal access. Its claim was never confirmed;
no location/reader was created there. Login initially selected HeyReceipt sandbox,
which was not used for resource creation. Owner added Cassidy's through the
authorization page's Add another account, and reauthorization completed. No live
mode switch was used. Private authorization/claim outputs remain ignored.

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
Owner sign-in, sandbox selection and restricted-key handoff/read verification are
complete. Remaining operation-permission and integration tests are within Q-38.
