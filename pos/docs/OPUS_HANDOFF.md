# Opus takeover — Cassidy's Pizza POS

Prepared 2026-11-08 in `C:\Dev\cassidys-pos`. This is a takeover guide, not a second
tracker: `PROGRESS.md` remains authoritative. The owner requested completion of the
current task, a final commit, this handoff, and a stop. Do not interpret old unattended
work instructions as permission for the departing agent to keep building.

**Final code checkpoint: `7a1a24f` (T03a2b4).** Full gate passed:24 check tasks,
33 test tasks,18/18 boundary probes, formatting and secret scan. Relevant test counts:
database202, contracts53, payments111. Dev migrations through0820 are applied;
the workspace hub is stopped. The next task is T03a2b5, as recorded in PROGRESS.

## Copy this prompt into Opus

```text
You are the lead engineer taking over Cassidy's Pizza POS in C:\Dev\cassidys-pos.
Continue the owner's custom local-first POS from the exact committed checkpoint;
it is built from the owner's research/blueprint, never SelbySoft software.

Read docs/HANDOFF.md first, then CLAUDE.md, any applicable AGENTS.md,
docs/PROGRESS.md (Current task and newest session entries), docs/FABLE_PROMPT.md,
and docs/OPUS_HANDOFF.md. Review the full blueprint, all handoff/review notes and
owner decisions, the ADRs, project skill instructions and supplemental skills.
Use the reading map below to find the relevant specifications and evidence.
Understand the remaining milestones before choosing the next unblocked task.
Use the current source and tests to verify the checkpoint; do not trust a summary
over contradictory code. Log and correct discrepancies without rewriting history.

Then work autonomously: plan → test first → implement → verify → self-review →
document → commit with node scripts/ship.mjs → record the hash and next step in
PROGRESS. Continue through unblocked blueprint tasks; do not stop after a plan or
ask for routine milestone sign-off. Quality, recovery and completed functionality
come before saving tokens. Keep important decisions and progress in their proper
project files before compaction. Reuse existing tools and bounded searches.

Integer cents only; the hub is the only pricer; no card data in our software;
card-present work uses Stripe Terminal. Every order mutation needs events and
idempotency. Test everything; never weaken a failing test. Preserve original
processor/account/environment/reader and adapter version for pending operations
and historical payments. A reader acknowledgement is not payment success.

Q-38 already approves the isolated Stripe TEST sandbox and M6-T03–T05 integration.
Do not ask again for that approval or repeat the completed account/key setup.
Respect remaining human gates for live payments/shop, spending, destructive data,
real pricing policy and new scope. Record owner decisions in OPEN_QUESTIONS.
Milestone close is your own acceptance review, not an owner sign-off request.

Use agents only where bounded parallel work actually helps, following
DELEGATION_PLAYBOOK and the agent/skill protocols. Keep money implementation,
contracts, migrations and integration with the lead; independently review payment
diffs. You integrate and commit helper work. Ollama is optional for measured,
low-risk drafts, not a mandatory step or a replacement for payment review.

Before any realtime test, run the workspace stale-hub preflight in HANDOFF §4.
For visible changes run the real app in a browser against the hub. Claude's
Browser pane/Claude_Browser is suitable if available; otherwise use the existing
local Edge/Playwright approach. Do not ask the owner to restore Firefox.

Resume the exact next task in PROGRESS. The internal payment recovery workflow
is tested; actual Stripe sandbox checkout acceptance and the payment UI are still
unfinished. Finish the integration instead of repeatedly rebuilding foundations.
Leave docs/CassidysPOSDebugReview untouched until M10 hardening.
```

## Reading map

- State and workflow: `HANDOFF.md`, `PROGRESS.md`, `FABLE_PROMPT.md`, `BLUEPRINT.md`,
  `OPEN_QUESTIONS.md`, `DELEGATION_PLAYBOOK.md` (especially §6b), and repository rules.
- Payment/recovery requirements: `specifications/PAYMENTS_SPEC.md`,
  `runbooks/stripe-sandbox-setup.md`, and `decisions/ADR-0003-stripe-terminal-adapter.md`.
  Review the other ADRs for local-first storage, single pricing, order events,
  offline cards, printing and menu/pizza policy before touching those domains.
- Read project skills in `.claude/skills/`: `pci-terminal-isolation`,
  `stripe-best-practices`, `local-first-pos`, `pos-testing`, `pizza-pos-domain`
  and `escpos-printer`. Review supplemental canonical bodies in `.agents/skills/`:
  `cassidys-ui-review`, `cassidys-grill`, `cassidys-to-tickets`. Thin Claude entry
  points reference those same adaptations; don't install conflicting replacements.
  Respect each skill's trigger; interview/ticket skills do not require routine sign-off.
- Review prior acceptance/evidence in `milestones/`, especially M3/M4/M5 acceptance,
  `M5-T10-verification.md` and `M5-browser-cleanup-verification.md`.
- Efficiency notes: `runbooks/efficiency-review-2026-11-08.md`,
  `runbooks/local-model-helper.md`. Those reports describe their historical checkpoint;
  today's top PROGRESS overrides their old resume instructions.

Inventory folders with scoped `rg --files`; read notes rather than dumping generated
dependencies, logs, private environment files or all historical session text at once.
Use bounded reads after orientation and widen searches when evidence requires it.

## What is implemented

M3 is closed by self-review. M4 software and M5 operational/delivery cash work have
acceptance evidence; hardware, real external providers/imports and owner policy
questions retain their documented gates. Current milestone is **M6 payments**.

| Slice | Evidence / entry points |
|---|---|
| Reservations | `77e65cf`; immutable intent/binding, available-balance guards, events and atomic matched capture conversion |
| Durable operation journal | `9b95c59`; original keys/commands, append-only sends/responses, send leases, permanent expiry/clock blocks |
| Stripe sandbox transport | `6484cd9`; pinned SDK/API, strict provider identity/amount checks, one POST per claimed command, independent intent/reader evidence |
| Internal checkout gateway/recovery | `7a1a24f`; see `checkout-gateway.ts`, `checkout-recovery.ts`, additive0820; full gate and independent review passed |

The gateway reserves before I/O, retains persistent reader ownership, replays saved
responses before polling, books confirmed captures through the existing capture
inbox/ledger, and honors durable cancellation requests. No transaction spans network
I/O. Current permission is checked before start/cancel replay; public API authorization
must still be wired. This is not a finished `PaymentProvider` surface or checkout UI.

Key files under `packages/database/src/accounting/`: `payment-attempts.ts`,
`payment-operations.ts`, `checkout-gateway.ts`, `checkout-recovery.ts`,
`confirmed-card.ts`, `card-inbox.ts`. SDK code stays in `packages/payments/`.
Tests reuse the isolated fixture in `packages/database/test/payment-attempts.test.ts`.

## Exact continuation and important limits

1. Verify the clean checkpoint, migrations and stopped hub in PROGRESS. Review the
   internal gateway contract before adding routes, scheduled recovery and reader status.
2. Finish explicit, authorized presentation retry after a proven decline, background
   recovery scheduling and a usable status/exception response. Never auto-create a
   replacement charge or release a reservation because of timeout or empty search.
3. Add a reusable guarded sandbox smoke using the existing test sandbox/simulated
   reader, persisted reservations/commands and synthetic local data. Verify actual
   SDK requests and provider write permissions; no real payment has been attempted.
4. Wire M6-T05 checkout routes/UI, current staff/location authorization and durable
   browser intent. ConfirmedCardStore currently accepts **DELIVERY captures only**;
   explicitly extend/test counter eligibility before exposing a counter checkout.
   Unresolved tipping policy is not permission to invent a real tipping rule.
5. Verify the visible flow in a browser against the hub and simulated reader, then
   perform acceptance review and move to the next task within existing approvals.

Reader ownership has no timeout release. Terminal payment plus fresh idle reader
evidence is required, and unresolved/conflicting reader cancellation retains the
claim. Cancellation send insertion and reader release share a row lock. An unknown
PROCESS may be resolved by terminal intent and idle reader evidence; an unknown
CANCEL_READER may still clear another action if ownership is released too early.

The journal's retry cutoff is conservatively23 hours after the first possible send,
inside Stripe's documented24h limit. Observed expiry or backward-clock detection
permanently blocks new sends. Late authenticated replies remain evidence. Existing
operations resolve their saved adapter version; a missing old adapter yields
CONFIGURATION_REQUIRED, not a silent switch to the current default.

Retrieved PaymentIntent/Charge creation time is not capture time. The gateway saves
one first-verified observation time and reuses it. Recovery from a saved operation
receipt retains that receipt's original recorded_at and inbox source OPERATION;
actual polling uses POLL. Saved capture evidence cannot be discarded by a conflicting
cancellation. Public webhook ingestion/authentication is not implemented by this slice.

## Sandbox, browser and tools

The approved account/resource IDs are in `runbooks/stripe-sandbox-setup.md`.
Use **Cassidy's POS Development**, never the unrelated HeyReceipt sandbox. The owner
already completed authentication and saved a restricted TEST key in ignored
`.env.stripe-sandbox` as `STRIPE_RESTRICTED_KEY`. Read it only in the intended local
process; never print, paste, commit or pass it on a command line. Setup artifacts and
read-only verification helper remain in ignored `.agent-drafts/stripe-sandbox/`.

Read verification proved access to the known test location and simulated reader.
It did not prove PaymentIntent, refund or simulator-helper write permissions. Don't
broaden key permissions on a guess. The SDK is23.1.0/API2026-10-28.endive; API creation
uses `allowed_payment_method_types`. The simulator's documented default successful
presentment needs no card number. No documented number-free decline selector was
verified; do not invent aliases or add PAN fixtures to our code.

For browser checks, `.claude/launch.json` defines API4000, POS5173, admin5174, KDS5176.
Start the servers; Fable stopped his when finished. Pair a fresh origin with
`pnpm hub:pair`; dev owner PIN1234/cashier2345; idle lock120 seconds. Existing Edge
evidence/runners include `pnpm --filter @cassidys/test-e2e smoke:cash`. Use fresh
synthetic locations/fixtures and restore the normal location after smoke work.

Use `node scripts/dev/check-pkg.mjs <packages>` for scoped checks and
`node scripts/ship.mjs --message <file> --paths <exact paths>` for the final gate
and commit. `--skip-check` is docs-only. Preserve the required Fable co-author footer.
No `git add -A`, no push, no reset/seed over existing data. On this machine, local
PostgreSQL tests and ship's Windows Git runtime required host permission escalation;
this was a tooling restriction, not a reason to skip tests or hooks.

## Review evidence and stopping point

Independent reviewers found and the lead reproduced/fixed reservation snapshot and
identity bugs, nonpersistent retry expiry, foreign reader action acceptance, reader
release/send races, missed durable terminal receipts, and adapter-version drift.
The final review approved the bounded gateway diff. Full logs remain under ignored
`logs/`; committed specs and PROGRESS retain the findings and validation counts.
No test was removed or weakened to get green. Test isolation/temporary databases
are separate from the development database; no shop data or hardware was touched.

There are no helper code changes awaiting integration. The pre-existing untracked
`docs/CassidysPOSDebugReview` deliberately remains untouched for M10. Do not stage it.
The departing agent stops after the final handoff commit. Opus resumes only when
the owner supplies the prompt above.
